// Turtles (named instances of profiles), their tasks, reservation and the launch queue. See dev ADR 0020.
// A turtle has its own durable workspace. A task reserves its turtle until done, failed or cancelled (even while the
// turtle is stopped). Delivering a task starts the turtle in the task's own Pi session (fresh context); without room
// it waits in the launch queue and starts when resources free up (ADR 0017).
'use strict';
const crypto = require('node:crypto');
const R = require('./repoid.js');

const ACTIVE = ['queued', 'starting', 'working', 'blocked', 'interrupted'];   // a task in these states reserves its turtle
const QUEUE_REASONS = new Set(['no_slot', 'memory']);
const DONE_GRACE_MS = 2 * 60 * 1000;   // a finished turtle stays up this long before it may give way to queued work
const NAME_MAX = 60;

module.exports = function turtles({ db, sup, P, M, q, slug, DEFAULT_MEM, WORKSPACE_GB, ev = () => {} }) {
  db.exec(`
CREATE TABLE IF NOT EXISTS turtles (id TEXT PRIMARY KEY, name TEXT NOT NULL, profile_id TEXT NOT NULL, instance_id TEXT,
  grp TEXT, created INTEGER, last_done INTEGER);
CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, turtle_id TEXT NOT NULL, title TEXT NOT NULL, message TEXT,
  state TEXT NOT NULL, created INTEGER, started INTEGER, finished INTEGER, report TEXT, vm_id TEXT, delivered INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS launch_queue (turtle_id TEXT PRIMARY KEY, task_id TEXT, rows INTEGER, cols INTEGER,
  created INTEGER, reason TEXT);`);
  // Before #8 each profile owned one hidden workspace: it becomes a turtle named after the profile
  for (const p of db.prepare('SELECT id, name, instance_id FROM profiles WHERE instance_id IS NOT NULL').all()) {
    if (!db.prepare('SELECT 1 FROM turtles WHERE instance_id = ?').get(p.instance_id)) {
      db.prepare('INSERT OR IGNORE INTO turtles (id, name, profile_id, instance_id, grp, created) VALUES (?, ?, ?, ?, ?, ?)')
        .run(p.id, p.name, p.id, p.instance_id, 'p-' + p.id.slice(0, 38), Date.now());
    }
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'queue'").get()) db.exec('DROP TABLE queue');
  // Workflow runs (#10, ADR 0022): a run's tasks share one Pi session per turtle and carry the hand-off they reported
  const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
  // wait_kind (#39, ADR 0028): 'model' while a blocked task waits because the model service failed (Continue retries);
  // 'unreported' (#65, ADR 0035) while a working task's model stopped without reporting, after Box Turtle's reminders.
  // nudges: reminders sent since the task's last report.
  for (const col of ['run_id TEXT', 'step_key TEXT', 'session TEXT', 'handoff TEXT', 'wait_kind TEXT', 'nudges INTEGER NOT NULL DEFAULT 0']) {
    if (!taskCols.includes(col.split(' ')[0])) db.exec(`ALTER TABLE tasks ADD COLUMN ${col}`);
  }
  // The turtle's own model choice (#44, ADR 0033): model_conn null = its profile's, else the default
  const turtleCols = db.prepare('PRAGMA table_info(turtles)').all().map((c) => c.name);
  for (const col of ['model_conn TEXT', 'model_id TEXT']) {
    if (!turtleCols.includes(col.split(' ')[0])) db.exec(`ALTER TABLE turtles ADD COLUMN ${col}`);
  }
  // priority (#25, ADR 0030): 0 = started by the person, 1 = for an automatic run; the person's work starts first
  if (!db.prepare('PRAGMA table_info(launch_queue)').all().some((c) => c.name === 'priority')) db.exec('ALTER TABLE launch_queue ADD COLUMN priority INTEGER DEFAULT 0');
  // The capabilities each running VM was launched with, and its step's narrowing (null: none), so a profile edit can
  // narrow a running turtle at once (ADR 0034 §6). Kept in the database so it survives a restart of central command.
  db.exec('CREATE TABLE IF NOT EXISTS vm_caps (vm TEXT PRIMARY KEY, profile_id TEXT NOT NULL, step_caps TEXT, launched TEXT NOT NULL, created INTEGER)');
  let W = null;   // workflows.js, set after both exist (runs reserve turtles, use their own workspaces and sessions)

  const t = {
    all: db.prepare(`SELECT tu.*, p.name AS profile_name, p.role AS role FROM turtles tu LEFT JOIN profiles p ON p.id = tu.profile_id
      ORDER BY tu.name COLLATE NOCASE`),
    get: db.prepare('SELECT * FROM turtles WHERE id = ?'),
    byName: db.prepare('SELECT id FROM turtles WHERE lower(name) = lower(?)'),
    capsPut: db.prepare('INSERT OR REPLACE INTO vm_caps (vm, profile_id, step_caps, launched, created) VALUES (?, ?, ?, ?, ?)'),
    capsOfProfile: db.prepare('SELECT * FROM vm_caps WHERE profile_id = ?'),
    capsSet: db.prepare('UPDATE vm_caps SET launched = ? WHERE vm = ?'),
    capsDel: db.prepare('DELETE FROM vm_caps WHERE vm = ?'),
    byInstance: db.prepare('SELECT * FROM turtles WHERE instance_id = ?'),
    ofProfile: db.prepare('SELECT * FROM turtles WHERE profile_id = ? ORDER BY created'),
    insert: db.prepare('INSERT INTO turtles (id, name, profile_id, grp, created) VALUES (?, ?, ?, ?, ?)'),
    rename: db.prepare('UPDATE turtles SET name = ? WHERE id = ?'),
    setInstance: db.prepare('UPDATE turtles SET instance_id = ? WHERE id = ?'),
    setDone: db.prepare('UPDATE turtles SET last_done = ? WHERE id = ?'),
    setModel: db.prepare('UPDATE turtles SET model_conn = ?, model_id = ? WHERE id = ?'),
    del: db.prepare('DELETE FROM turtles WHERE id = ?'),
    taskGet: db.prepare('SELECT * FROM tasks WHERE id = ?'),
    // The task a report is about: a workflow turtle's session can carry several tasks over time (steps, rework)
    activeBySession: db.prepare(`SELECT * FROM tasks WHERE (session = ? OR id = ?) AND state IN (${ACTIVE.map(() => '?').join(',')}) ORDER BY created DESC LIMIT 1`),
    active: db.prepare(`SELECT * FROM tasks WHERE turtle_id = ? AND state IN (${ACTIVE.map(() => '?').join(',')}) ORDER BY created DESC LIMIT 1`),
    history: db.prepare('SELECT * FROM tasks WHERE turtle_id = ? ORDER BY created DESC LIMIT 25'),
    taskInsert: db.prepare('INSERT INTO tasks (id, turtle_id, title, message, state, created) VALUES (?, ?, ?, ?, ?, ?)'),
    taskState: db.prepare('UPDATE tasks SET state = ?, report = coalesce(?, report), wait_kind = NULL, nudges = 0 WHERE id = ?'),
    taskStarted: db.prepare('UPDATE tasks SET state = ?, started = coalesce(started, ?), vm_id = ?, delivered = 1, wait_kind = NULL, nudges = 0 WHERE id = ?'),
    taskFinish: db.prepare('UPDATE tasks SET state = ?, report = coalesce(?, report), finished = ?, wait_kind = NULL, nudges = 0 WHERE id = ?'),
    taskModelWait: db.prepare("UPDATE tasks SET state = 'blocked', report = ?, wait_kind = 'model' WHERE id = ?"),
    taskNudged: db.prepare("UPDATE tasks SET nudges = nudges + 1, wait_kind = NULL WHERE id = ? AND state = 'working'"),
    taskUnreported: db.prepare("UPDATE tasks SET wait_kind = 'unreported' WHERE id = ? AND state = 'working'"),
    taskModelOk: db.prepare("UPDATE tasks SET state = 'working', wait_kind = NULL WHERE id = ? AND state = 'blocked' AND wait_kind = 'model'"),
    // The person answered a turtle that asked them (#104, #105): its task is working again
    taskAnswered: db.prepare("UPDATE tasks SET state = 'working', wait_kind = NULL, nudges = 0 WHERE id = ? AND state = 'blocked'"),
    blockedOfTurtle: db.prepare("SELECT * FROM tasks WHERE turtle_id = ? AND state = 'blocked'"),
    // A task waiting for the person stays "blocked" when its turtle stops; only working tasks become interrupted
    taskByVm: db.prepare("SELECT * FROM tasks WHERE vm_id = ? AND state IN ('starting', 'working')"),
    tasksOnVms: db.prepare("SELECT * FROM tasks WHERE vm_id IS NOT NULL AND state IN ('starting', 'working')"),
    tasksDel: db.prepare('DELETE FROM tasks WHERE turtle_id = ?'),
    enqueue: db.prepare(`INSERT INTO launch_queue (turtle_id, task_id, rows, cols, created, reason, priority) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (turtle_id) DO UPDATE SET reason = excluded.reason, task_id = coalesce(excluded.task_id, launch_queue.task_id),
        priority = min(excluded.priority, launch_queue.priority)`),
    queued: db.prepare('SELECT * FROM launch_queue ORDER BY priority, created'),
    personWaiting: db.prepare('SELECT 1 FROM launch_queue WHERE priority = 0 LIMIT 1'),
    queuedFor: db.prepare('SELECT * FROM launch_queue WHERE turtle_id = ?'),
    dequeue: db.prepare('DELETE FROM launch_queue WHERE turtle_id = ?'),
    runInsert: db.prepare('INSERT INTO runs (id, turtle, mode, task, status, created) VALUES (?, ?, ?, ?, ?, ?)'),
  };

  class TurtleError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

  function newId(name) {
    let id = slug(name) || 'turtle';
    if (!/^[a-z0-9]/.test(id)) id = 't-' + id;
    const base = id.slice(0, 36);
    for (let i = 2; t.get.get(id); i++) id = `${base}-${i}`;
    return id;
  }
  function checkName(name, selfId = null) {
    const n = String(name || '').trim();
    if (!n || n.length > NAME_MAX) throw new TurtleError(`Name: 1 to ${NAME_MAX} characters.`);
    const other = t.byName.get(n);
    if (other && other.id !== selfId) throw new TurtleError(`Another turtle is already called "${n}".`);
    return n;
  }
  function create(profileId, name) {
    const prof = q.profGet.get(profileId);
    if (!prof) throw new TurtleError('No such profile.', 404);
    const n = checkName(name || prof.name);
    const id = newId(n);
    t.insert.run(id, n, prof.id, 'g-' + id.slice(0, 38), Date.now());
    ev('turtle', `Created turtle ${n} from the profile ${prof.name}`, { turtle_id: id });
    return id;
  }
  // The profile's first turtle (created when a profile is started for the first time)
  function defaultTurtle(profileId) {
    const first = t.ofProfile.all(profileId)[0];
    if (first) return first.id;
    const prof = q.profGet.get(profileId);
    let name = prof.name;
    for (let i = 2; t.byName.get(name); i++) name = `${prof.name.slice(0, 54)} ${i}`;
    return create(profileId, name);
  }

  async function ensureInstance(tu, prof) {
    if (tu.instance_id) {
      const l = await sup({ op: 'instance_list' });
      if ((l.instances || []).some((i) => i.id === tu.instance_id)) return tu.instance_id;
    }
    const r = await sup({ op: 'instance_create', size_gb: prof.workspace_gb || WORKSPACE_GB, group: tu.grp || 'g-' + tu.id.slice(0, 38) });
    if (!r.ok) throw new TurtleError(r.error || 'could not create the workspace', 502);
    t.setInstance.run(r.instance.id, tu.id);
    return r.instance.id;
  }

  // ctx (workflow runs): { instance, workflow (prompt section), repos, read_only, tools, capabilities, run } narrows what
  // the profile allows; it never widens it (the profile is the ceiling the owner approved)
  async function launch(tu, rows, cols, assignment = null, ctx = null) {
    const prof = q.profGet.get(tu.profile_id);
    if (!prof) return { ok: false, error: "This turtle's profile no longer exists." };
    // GitLab (ADR 0045): turtles reach GitLab only through the host proxy, with the tokens Box Turtle made for each
    // approved project. A grant approved for an older GitLab address waits for the owner's approval.
    const wanted = P.reposOf(prof).filter((r) => !(ctx && ctx.repos && ctx.repos.length) || ctx.repos.includes(r));
    const glWanted = wanted.filter(R.isGitLab);
    if (glWanted.length) {
      if (P.gitlabSuspended(prof)) {
        return { ok: false, reason: 'access', error: `The GitLab address changed after ${prof.name}'s GitLab projects were approved. Open the profile and approve them again.` };
      }
      const g = await sup({ op: 'gitlab_status' }).catch(() => null);
      if (!g || !g.ok || !['connected', 'attention'].includes(g.state)) {
        return { ok: false, reason: 'gitlab', error: `${prof.name} uses GitLab projects, and GitLab isn't connected on this Box Turtle. Connect it on the Connections page.` };
      }
      const ready = new Set((g.projects || []).filter((p) => p.tokens && p.tokens.turtle).map((p) => p.repo));
      const missing = glWanted.filter((r) => !ready.has(r));
      if (missing.length) {
        return { ok: false, reason: 'gitlab', error: `Box Turtle has no GitLab tokens for ${missing.map((r) => R.label(r)).join(', ')} yet. See Connections → GitLab (Make tokens again).` };
      }
    }
    const instance = ctx ? ctx.instance : await ensureInstance(tu, prof);
    const files = q.filesData.all(prof.id).map((f) => ({ name: f.name, b64: Buffer.from(f.data).toString('base64') }));
    let repos = P.reposOf(prof), access = prof.github_access || 'write';
    // The model (ADR 0033): a task's session keeps the choice it started with (Resume, recovery, a run's later steps)
    const sel = M.forLaunch(tu, prof, assignment && assignment.id);
    const bad = M.problem(sel);
    if (bad) return { ok: false, reason: 'model', error: bad };
    const settings = { ...P.settingsOf(prof), ...M.settingsFor(sel) };
    delete settings.model_conn;
    if (ctx) {
      if (ctx.repos && ctx.repos.length) repos = repos.filter((r) => ctx.repos.includes(r));
      if (ctx.read_only) access = 'read';
      if (ctx.tools && ctx.tools.length) settings.tools = settings.tools.filter((x) => ctx.tools.includes(x));
    }
    // Capabilities (ADR 0034): the profile's grants, narrowed by the step; the host checks every call against them
    const stepCaps = ctx && ctx.capabilities != null ? ctx.capabilities : null;
    const caps = P.intersectCaps(P.capsOf(prof), stepCaps);
    const r = await sup({ op: 'launch', turtle: 'pi-base', mode: 'interactive', mem_mb: prof.mem_mb || DEFAULT_MEM,
      rows: rows || 40, cols: cols || 140, files, instance, assignment,
      profile: { id: prof.id, name: tu.name, append_system: P.composeSystem({ ...prof, name: tu.name }, ctx && ctx.workflow),
        agents_md: prof.agents_md || '', settings,
        github: repos.some((x) => !R.isGitLab(x)) ? { repos: repos.filter((x) => !R.isGitLab(x)), access } : null,
        gitlab: repos.some(R.isGitLab) ? { repos: repos.filter(R.isGitLab), access } : null,
        ...(caps.length ? { capabilities: caps, ...(ctx && ctx.run ? { capability_run: ctx.run } : {}) } : {}) } });
    if (r.ok && caps.length) t.capsPut.run(r.id, prof.id, stepCaps == null ? null : JSON.stringify(stepCaps), JSON.stringify(caps), Date.now());
    return r;
  }

  // A profile's capabilities changed: narrow its running turtles at once (cap_grants). A turtle keeps only what both
  // its launch and the new profile (within its step) allow; anything new or wider waits for its next launch.
  async function narrowRunning(pid) {
    const prof = q.profGet.get(pid);
    const rows = t.capsOfProfile.all(pid);
    if (!rows.length) return [];
    const l = await sup({ op: 'list' }).catch(() => ({ vms: [] }));
    const live = new Set((l.vms || []).map((v) => v.id));
    const out = [];
    for (const row of rows) {
      if (!live.has(row.vm)) { t.capsDel.run(row.vm); continue; }
      const launched = JSON.parse(row.launched);
      const want = prof ? P.intersectCaps(P.capsOf(prof), row.step_caps == null ? null : JSON.parse(row.step_caps)) : [];
      // each launched grant becomes the narrower of it and the new one; one the profile dropped, or that can't be
      // compared with the new one (neither is narrower), is revoked
      const grants = launched.flatMap((x) => {
        const c = want.find((y) => P.capKey(y) === P.capKey(x));
        if (!c) return [];
        if (P.paramsNarrower(x.params, c.params)) return [c];
        return P.paramsNarrower(c.params, x.params) ? [x] : [];
      });
      if (JSON.stringify(grants) === JSON.stringify(launched)) continue;
      const r = await sup({ op: 'cap_grants', id: row.vm, grants }).catch((e) => ({ ok: false, error: e.message }));
      if (r.ok) t.capsSet.run(JSON.stringify(grants), row.vm);
      out.push({ vm: row.vm, ok: !!r.ok, error: r.ok ? null : r.error });
    }
    return out;
  }

  // All workspaces of a turtle: its own, and one per workflow run it took part in
  const instancesOf = (tu) => [tu.instance_id, ...(W ? W.instancesOf(tu.id) : [])].filter(Boolean);
  const turtleByInstance = (iid) => (iid && (t.byInstance.get(iid) || (W && W.turtleByInstance(iid)))) || null;
  async function runningVm(tu) {
    const mine = instancesOf(tu);
    if (!mine.length) return null;
    const l = await sup({ op: 'list' });
    return (l.vms || []).find((v) => mine.includes(v.instance)) || null;
  }

  // Start a turtle by hand. A turtle whose task was interrupted resumes that task (same Pi session).
  async function start(id, rows, cols) {
    const tu = t.get.get(id);
    if (!tu) throw new TurtleError('No such turtle.', 404);
    const waiting = t.active.get(id, ...ACTIVE);
    if (waiting && waiting.state === 'blocked' && waiting.wait_kind === 'model') return continueTask(waiting.id, rows, cols);
    if (W && W.reservedBy(id)) return W.startMember(id, rows, cols);   // a workflow turtle starts in its run
    const task = t.active.get(id, ...ACTIVE);
    if (task && task.state !== 'blocked') return deliver(task, rows, cols);
    const r = await launch(tu, rows, cols, task ? assignmentOf(task, true) : null);
    if (r.ok) {
      t.dequeue.run(id); t.runInsert.run(r.id, tu.name, task ? 'task' : 'profile', task ? task.title : '', 'running', Date.now());
      ev('turtle', task ? `${tu.name} started again, still waiting for you on "${task.title}"` : `${tu.name} started`, { turtle_id: id, task_id: task && task.id });
    }
    else if (QUEUE_REASONS.has(r.reason)) { t.enqueue.run(id, null, rows || 40, cols || 140, Date.now(), r.reason, 0); return { ok: true, queued: true, reason: r.reason, message: r.error }; }
    return r;
  }

  const assignmentOf = (task, resume) => ({ id: task.id, title: task.title, message: task.message || '', resume });

  // Deliver a task: (re)start the turtle in the task's own session; queue it when there's no room
  async function deliver(task, rows, cols) {
    if (task.run_id && W) return W.deliverStep(task, rows, cols);
    const tu = t.get.get(task.turtle_id);
    const vm = await runningVm(tu);
    if (vm && vm.task === task.id) return { ok: true, id: vm.id, already_running: true };
    if (vm) {   // running without this task: restart it into the task's fresh session
      await sup({ op: 'stop', id: vm.id });
    }
    t.taskState.run('starting', null, task.id);
    const r = await launch(tu, rows, cols, assignmentOf(task, task.delivered === 1));
    if (r.ok) {
      ev('task', task.delivered ? `${tu.name} resumed "${task.title}"` : `${tu.name} started "${task.title}"`, { turtle_id: tu.id, task_id: task.id });
      t.taskStarted.run('working', Date.now(), r.id, task.id);
      t.dequeue.run(tu.id);
      t.runInsert.run(r.id, tu.name, 'task', task.title, 'running', Date.now());
      return r;
    }
    if (QUEUE_REASONS.has(r.reason)) {
      if (!t.queuedFor.get(tu.id)) ev('task', `"${task.title}" is waiting for ${r.reason === 'memory' ? 'memory' : 'a free slot'} to start on ${tu.name}`, { turtle_id: tu.id, task_id: task.id });
      t.taskState.run('queued', null, task.id);
      t.enqueue.run(tu.id, task.id, rows || 40, cols || 140, Date.now(), r.reason, 0);
      return { ok: true, queued: true, reason: r.reason, message: r.error };
    }
    t.taskState.run(task.delivered ? 'interrupted' : 'queued', `Couldn't start: ${r.error}`, task.id);
    ev('task', `${tu.name} couldn't start "${task.title}": ${r.error}`, { level: 'problem', turtle_id: tu.id, task_id: task.id });
    return r;
  }

  async function assign(id, title, message, rows, cols) {
    const tu = t.get.get(id);
    if (!tu) throw new TurtleError('No such turtle.', 404);
    const busy = t.active.get(id, ...ACTIVE);
    if (busy) throw new TurtleError(`${tu.name} is reserved for "${busy.title}" until it is done or cancelled.`, 409);
    const run = W && W.reservedBy(id);
    if (run) throw new TurtleError(`${tu.name} is reserved by the workflow run "${run.name}" until it ends or is cancelled.`, 409);
    const msg = String(message || '').trim();
    if (!msg || msg.length > 20000) throw new TurtleError('Describe the task (up to 20,000 characters).');
    const ttl = (String(title || '').trim() || msg.split('\n')[0]).slice(0, 120);
    const taskId = 't-' + crypto.randomBytes(6).toString('hex');
    t.taskInsert.run(taskId, id, ttl, msg, 'queued', Date.now());
    ev('task', `Assigned "${ttl}" to ${tu.name}`, { turtle_id: id, task_id: taskId });
    const r = await deliver(t.taskGet.get(taskId), rows, cols);
    return { ...r, task: taskId };
  }

  async function cancel(taskId) {
    const task = t.taskGet.get(taskId);
    if (!task || !ACTIVE.includes(task.state)) throw new TurtleError('That task is not active.');
    if (task.run_id && W) return W.cancel(task.run_id);   // a step can't be cancelled on its own: the run is
    t.taskFinish.run('cancelled', null, Date.now(), taskId);
    ev('task', `Cancelled "${task.title}" (${(t.get.get(task.turtle_id) || {}).name || 'turtle'})`, { turtle_id: task.turtle_id, task_id: taskId });
    const q1 = t.queuedFor.get(task.turtle_id);
    if (q1 && q1.task_id === taskId) t.dequeue.run(task.turtle_id);
    const vm = await runningVm(t.get.get(task.turtle_id));
    if (vm && vm.task === taskId) await sup({ op: 'stop', id: vm.id });   // cancelling stops the work
    return { ok: true };
  }

  async function remove(id) {
    const tu = t.get.get(id);
    if (!tu) throw new TurtleError('No such turtle.', 404);
    if (t.active.get(id, ...ACTIVE)) throw new TurtleError(`${tu.name} has an active task: cancel it first.`, 409);
    const run = W && W.reservedBy(id);
    if (run) throw new TurtleError(`${tu.name} is in the workflow run "${run.name}": cancel the run first.`, 409);
    if (W && W.usedBy(id).length) throw new TurtleError(`${tu.name} is a step in the workflow "${W.usedBy(id)[0]}": remove it from the workflow first.`, 409);
    if (await runningVm(tu)) throw new TurtleError(`Stop ${tu.name} first.`, 409);
    if (tu.instance_id) {
      const r = await sup({ op: 'instance_delete', id: tu.instance_id });
      if (!r.ok && r.reason === 'instance_busy') throw new TurtleError(`Stop ${tu.name} first.`, 409);
    }
    if (tu.grp) await sup({ op: 'artifact_delete', group: tu.grp });
    t.dequeue.run(id); t.tasksDel.run(id); t.del.run(id);
    ev('turtle', `Deleted turtle ${tu.name} and its workspace`);
    return { ok: true };
  }

  // ---------- model failures (#39, ADR 0028) ----------
  // The turtle's model-watch extension reports when the model service failed and Pi stopped retrying (after Box
  // Turtle's own retries for a transient failure), and when Pi works again. The task waits for the person; a workflow
  // run is not paused (the same as bt-task blocked). Continue tries again in the same conversation.
  // The words name the task's own model connection (#44): ChatGPT's sign-in, or a model server by name.
  const MODEL_TEXT = {
    service: (why, n, m) => `${m.svc ? `${m.svc} failed` : 'The model service failed'} (${why}). Box Turtle tried again ${n === 1 ? 'once' : `${n} times`} over ${n >= 2 ? '7' : '2'} minutes. Continue tries again.`,
    signin: (why, n, m) => (m.svc ? `${m.svc} refused the API key (${why}). Check Connections → Model servers → ${m.svc}, then Continue.`
      : `The model sign-in was refused (${why}). Check Connections → OpenAI, then Continue.`),
    limit: (why, n, m) => `${m.svc ? `${m.svc}'s` : 'The model'} usage limit was reached (${why}). Continue once it has reset.`,
    model_missing: (why, n, m) => (m.svc
      ? `${m.svc} has no model "${m.model}" (${why}). Add it on the server, then Continue; or cancel this task and choose another model (a task keeps the model it started with).`
      : `ChatGPT has no model "${m.model || 'chosen'}" (${why}). Cancel this task and choose another model in its profile or on the turtle's page.`),
    other: (why, n, m) => `${m.svc ? `The call to ${m.svc}` : 'The model call'} failed (${why}). Continue tries again.`,
  };
  function onModelReport(task, e) {
    const name = (t.get.get(task.turtle_id) || {}).name || 'A turtle';
    if (e.state === 'resumed') {
      if (t.taskModelOk.run(task.id).changes) ev('task', `${name} is working on "${task.title}" again`, { turtle_id: task.turtle_id, task_id: task.id });
      return;
    }
    if (task.state === 'blocked' && task.wait_kind !== 'model') return;   // already waiting for the person on something else
    const why = String(e.message || 'no details').slice(0, 600).replace(/[\s.]+$/, '');
    const sel = M.pinned(task.session || task.id);
    const m = { svc: sel && sel.conn !== M.BUILTIN ? M.nameOf(sel.conn) : null, model: sel ? sel.model : '' };
    const text = (MODEL_TEXT[e.kind] || MODEL_TEXT.other)(why, Number(e.retries) || 0, m);
    t.taskModelWait.run(text, task.id);
    ev('task', `${name} can't go on with "${task.title}": ${text}`, { level: 'attention', turtle_id: task.turtle_id, task_id: task.id });
  }

  // ---------- unreported tasks (#65, ADR 0035) ----------
  // Pi stopped without the model running bt-task: a working task gets a fixed reminder (at most NUDGES since its last
  // report); after that it shows "may be finished" and the person decides. Nothing guesses whether the work is done.
  const NUDGES = 2;
  const reminderText = (task, mid) => `[bt:${mid}] Box Turtle: you stopped without reporting on your task "${task.title}". `
    + 'Report it now with bt-task: '
    + `if it is finished, bt-task done "<one-line summary>"${task.run_id ? ' (with the hand-off your step asks for)' : ''}; `
    + 'if you need the person, bt-task blocked "<what you need>"; if you can\'t do it, bt-task failed "<why>"'
    + `${task.run_id ? '; if the earlier step\'s work must change, bt-task rework "<what must change>"' : ''}. `
    + 'If it isn\'t finished, carry on with it.';
  async function remindVm(vmId, task) {
    const mid = 'm-' + crypto.randomBytes(6).toString('hex');
    const put = await sup({ op: 'inbox_put', vm: vmId, items: [{ id: mid, text: reminderText(task, mid) }] });
    return !!put.ok;
  }
  async function onSettled(task, e) {
    if (task.state !== 'working' || task.wait_kind === 'unreported') return;
    const name = (t.get.get(task.turtle_id) || {}).name || 'A turtle';
    if ((task.nudges || 0) < NUDGES && await remindVm(e.vm, task)) {
      t.taskNudged.run(task.id);
      ev('task', `${name} stopped without reporting on "${task.title}"; Box Turtle reminded it to report (${(task.nudges || 0) + 1} of ${NUDGES})`,
        { turtle_id: task.turtle_id, task_id: task.id });
      return;
    }
    if (t.taskUnreported.run(task.id).changes) {
      ev('task', `${name} may be finished with "${task.title}": it stopped without reporting, even after ${NUDGES} reminders. Open the turtle to decide.`,
        { level: 'attention', turtle_id: task.turtle_id, task_id: task.id });
    }
  }
  // The person's choices on an unreported task: ask it to report again, or mark it done (plain tasks only: a workflow
  // step's hand-off can only come from its turtle)
  async function remindTask(taskId) {
    const task = t.taskGet.get(taskId);
    if (!task || task.state !== 'working') throw new TurtleError("This task isn't working.", 409);
    const tu = t.get.get(task.turtle_id);
    const vm = await runningVm(tu);
    if (!vm || vm.task !== (task.session || task.id) || vm.state === 'stopping') throw new TurtleError(`${tu.name} isn't running; Resume continues the task.`, 409);
    if (!await remindVm(vm.id, task)) throw new TurtleError(`Couldn't reach ${tu.name}. Try again in a moment.`, 503);
    t.taskNudged.run(task.id);
    ev('task', `You asked ${tu.name} to report on "${task.title}"`, { turtle_id: tu.id, task_id: task.id });
    return { ok: true };
  }
  function markDone(taskId) {
    const task = t.taskGet.get(taskId);
    if (!task || task.state !== 'working' || task.wait_kind !== 'unreported') throw new TurtleError("Only a task that stopped without reporting can be marked done.", 409);
    if (task.run_id) throw new TurtleError("A workflow step can't be marked done: its hand-off comes from its turtle. Ask it to report, or answer in its terminal.", 409);
    const tu = t.get.get(task.turtle_id);
    t.taskFinish.run('done', "Marked done by you: the turtle didn't report.", Date.now(), task.id);
    t.setDone.run(Date.now(), task.turtle_id);
    ev('task', `You marked "${task.title}" done (${tu ? tu.name : 'turtle'} hadn't reported)`, { turtle_id: task.turtle_id, task_id: task.id });
    return { ok: true };
  }

  // The person continues a task that waits on the model: a running turtle gets "try again" in its conversation; a
  // stopped one (the idle rule) is started again in the same session.
  async function continueTask(taskId, rows, cols) {
    const task = t.taskGet.get(taskId);
    if (!task || task.state !== 'blocked' || task.wait_kind !== 'model') throw new TurtleError("This task isn't waiting on the model service.", 409);
    const tu = t.get.get(task.turtle_id);
    const vm = await runningVm(tu);
    if (vm && vm.task === (task.session || task.id) && vm.state !== 'stopping') {
      const mid = 'm-' + crypto.randomBytes(6).toString('hex');
      const put = await sup({ op: 'inbox_put', vm: vm.id, items: [{ id: mid,
        text: `[bt:${mid}] Box Turtle: the person chose Continue. Try again: carry on with your task where you stopped.` }] });
      if (put.ok) {
        t.taskModelOk.run(task.id);
        ev('task', `You continued "${task.title}" on ${tu.name}`, { turtle_id: tu.id, task_id: task.id });
        return { ok: true, id: vm.id, already_running: true };
      }
    }
    t.taskModelOk.run(task.id);
    ev('task', `You continued "${task.title}" on ${tu.name}`, { turtle_id: tu.id, task_id: task.id });
    return deliver(t.taskGet.get(task.id), rows, cols);
  }

  // ---------- answering a turtle that asked you (#104, #105) ----------
  // From the dashboard: the answer goes into the turtle's running conversation, like a workflow step does
  async function answerTask(taskId, text) {
    const task = t.taskGet.get(taskId);
    const words = String(text || '').trim();
    if (!words) throw new TurtleError('Write your answer first.');
    if (words.length > 4000) throw new TurtleError('An answer is at most 4000 characters; use the terminal for more.');
    if (!task || task.state !== 'blocked') throw new TurtleError("This task isn't waiting for an answer.", 409);
    const tu = t.get.get(task.turtle_id);
    const vm = tu && await runningVm(tu);
    if (!vm || vm.state === 'stopping' || vm.task !== (task.session || task.id)) {
      throw new TurtleError(`${tu ? tu.name : 'The turtle'} isn't running now: open its terminal to start it again and answer there.`, 409);
    }
    const mid = 'm-' + crypto.randomBytes(6).toString('hex');
    const put = await sup({ op: 'inbox_put', vm: vm.id, items: [{ id: mid,
      text: `[bt:${mid}] Box Turtle: the person answered your question about "${task.title}":\n${words}\nCarry on with your task.` }] });
    if (!put.ok) throw new TurtleError(put.error || "Couldn't reach the turtle.", 502);
    t.taskAnswered.run(task.id);
    ev('task', `You answered ${tu.name} on "${task.title}": ${words.length > 200 ? words.slice(0, 200) + '…' : words}`, { turtle_id: tu.id, task_id: task.id });
    return { ok: true };
  }
  // In the terminal: the person pressed Enter in a turtle that was waiting for them. Its next turn is their answer.
  async function typedInTerminal(vmId) {
    const l = await sup({ op: 'list' });
    const vm = (l.vms || []).find((v) => v.id === vmId);
    const tu = vm && turtleByInstance(vm.instance);
    if (!tu) return;
    for (const task of t.blockedOfTurtle.all(tu.id)) {
      if (vm.task && vm.task !== (task.session || task.id)) continue;
      if (t.taskAnswered.run(task.id).changes) ev('task', `You answered ${tu.name} in its terminal; it's working on "${task.title}" again`, { turtle_id: tu.id, task_id: task.id });
    }
  }

  // ---------- background: task reports, interrupted tasks, the launch queue ----------
  async function collectReports() {
    const r = await sup({ op: 'task_events' });
    for (const e of r.events || []) {
      const task = t.activeBySession.get(e.session || e.task, e.task || e.session, ...ACTIVE) || t.taskGet.get(e.task || '');
      if (!task || !['working', 'blocked', 'starting'].includes(task.state)) continue;
      if (e.state === 'model_failed' || e.state === 'resumed') { onModelReport(task, e); continue; }
      if (e.state === 'settled') { await onSettled(task, e); continue; }
      if (task.run_id && W) { await W.onReport(task, e); continue; }
      const name = (t.get.get(task.turtle_id) || {}).name || 'A turtle';
      if (e.state === 'blocked') {
        t.taskState.run('blocked', e.message, task.id);
        ev('task', `${name} needs you on "${task.title}": ${e.message}`, { level: 'attention', turtle_id: task.turtle_id, task_id: task.id });
      } else {
        t.taskFinish.run(e.state, e.message, e.time || Date.now(), task.id);
        t.setDone.run(Date.now(), task.turtle_id);
        ev('task', e.state === 'done' ? `${name} finished "${task.title}": ${e.message}` : `${name} couldn't do "${task.title}": ${e.message}`,
          { level: e.state === 'done' ? 'info' : 'problem', turtle_id: task.turtle_id, task_id: task.id });
      }
    }
  }
  // Capability calls (ADR 0034): one Activity entry each, under Connections. The host sends no arguments or answers.
  const CAP_WORDS = { ok: 'ok', not_granted: 'refused: not granted', disabled: 'refused: the extension is turned off',
    invalid_args: 'refused: arguments not in the declared format', unavailable: "failed: the service isn't running",
    approval_denied: 'refused: not approved', failed: 'failed', error: 'failed' };
  async function collectCalls() {
    const r = await sup({ op: 'cap_events' });
    for (const e of r.events || []) {
      const tu = turtleByInstance(e.instance);
      const name = tu ? tu.name : 'A turtle';
      const what = e.action || 'an action it has no access to';
      const step = e.run && e.run.id ? ` (workflow run, step ${e.run.step})` : '';
      const ok = e.outcome === 'ok';
      ev('connection', `${name} called ${what}${step}: ${CAP_WORDS[e.outcome] || `failed (${e.outcome})`}`,
        { level: ok ? 'info' : 'problem', turtle_id: tu ? tu.id : null,
          detail: { action: e.action, extension: e.extension, outcome: e.outcome, bytes: e.bytes, ms: e.ms, run: e.run || null } });
    }
  }
  // Called when a VM's run ends: a task it was running is interrupted (resumable), not lost
  function vmEnded(vmId, note, instance) {
    if (W) W.onVmEnded(vmId);
    const task = t.taskByVm.get(vmId);
    const tu = instance ? turtleByInstance(instance) : task ? t.get.get(task.turtle_id) : null;
    if (task) {
      t.taskState.run('interrupted', note || 'The turtle stopped before the task was reported done.', task.id);
      ev('task', `${tu ? tu.name : 'A turtle'} stopped before finishing "${task.title}"${note ? ` (${note})` : ''}; Resume continues it`, { turtle_id: task.turtle_id, task_id: task.id });
      if (task.run_id && W) W.onStepInterrupted(task, note);
    } else if (tu && !(W && W.wasReleased && W.wasReleased(vmId))) {   // a run that stopped it already said why (#119)
      ev('turtle', `${tu.name} stopped${note ? `: ${note}` : ''}`, { turtle_id: tu.id });
    }
  }

  // Backstop (#13): a working task whose VM is no longer running (the supervisor restarted, or its end was missed)
  // is interrupted and recorded, never left "working" forever. runningVms: ids of runs central command still tracks.
  function reconcile(runningVms) {
    for (const task of t.tasksOnVms.all()) {
      if (!runningVms.has(task.vm_id)) vmEnded(task.vm_id, 'its turtle stopped when Box Turtle restarted');
    }
  }

  let draining = false;
  async function drain() {
    if (draining) return;
    draining = true;
    try {
      const items = t.queued.all();
      for (const item of items) {
        const task = item.task_id ? t.taskGet.get(item.task_id) : null;
        if (item.task_id && (!task || !ACTIVE.includes(task.state))) { t.dequeue.run(item.turtle_id); continue; }
        let r;
        try { r = task ? await deliver(task, item.rows, item.cols) : await start(item.turtle_id, item.rows, item.cols); }
        catch (e) { r = { ok: false, error: String(e.message || e) }; }
        if (r.ok && !r.queued) continue;
        if (r.queued) { await makeRoom(); break; }   // still no room: maybe a finished turtle can give way; keep order
        t.dequeue.run(item.turtle_id);
        console.log(`BT-MGMT: queued start of ${item.turtle_id} dropped: ${r.error}`);
      }
    } finally { draining = false; }
  }
  // Owner's rule (#8): when work waits for resources, a turtle that finished its task at least 2 minutes ago gives
  // way, unless its terminal is open in a browser. Turtles without a finished task (your own sessions) are left alone.
  async function makeRoom() {
    const l = await sup({ op: 'list' });
    const now = Date.now();
    // Only VMs still running the task that finished: a session you started yourself is never stopped by this rule
    // A workflow turtle counts once nothing is active in its session and it has been quiet for the same 2 minutes.
    const candidates = (l.vms || []).map((v) => ({ v, tu: turtleByInstance(v.instance),
      k: v.task ? (t.activeBySession.get(v.task, v.task, ...ACTIVE) || t.taskGet.get(v.task)) : null }))
      .filter(({ v, tu, k }) => tu && !v.attached && (
        (k && ['done', 'failed', 'cancelled'].includes(k.state) && now - (k.finished || now) >= DONE_GRACE_MS) ||
        (W && W.turtleByInstance(v.instance) && !(k && ACTIVE.includes(k.state)) && v.idle_s * 1000 >= DONE_GRACE_MS)))
      .sort((a, b) => ((a.k && a.k.finished) || 0) - ((b.k && b.k.finished) || 0));
    if (candidates.length) {
      const { v, tu } = candidates[0];
      console.log(`BT-MGMT: stopping ${tu.name} (finished its task) to make room for queued work`);
      ev('turtle', `Stopped ${tu.name} (its task was finished) to make room for work waiting in the queue`, { turtle_id: tu.id });
      await sup({ op: 'stop', id: v.id });
    }
  }

  // ---------- views ----------
  function view(tu, vms, queue) {
    const mine = instancesOf(tu);
    const vm = mine.length ? vms.find((v) => mine.includes(v.instance)) : null;
    const run = W ? W.reservedBy(tu.id) : null;
    const task = t.active.get(tu.id, ...ACTIVE) || t.history.all(tu.id)[0] || null;
    const qd = queue.find((x) => x.turtle_id === tu.id);
    const vmState = vm ? vm.state : qd ? 'queued' : 'stopped';
    return { id: tu.id, name: tu.name, profile_id: tu.profile_id, profile_name: tu.profile_name, role: tu.role,
      vm: vm ? { id: vm.id, state: vm.state, started: vm.started, idle_s: vm.idle_s, attached: vm.attached, mem_mb: vm.mem_mb, slot: vm.slot, model_wait: vm.model_wait ? M.nameOf(vm.model_conn) : null } : null,
      vm_state: vmState, queued: qd ? qd.reason : null, run: run ? { id: run.id, name: run.name, state: run.state } : null,
      task: task ? { id: task.id, title: task.title, state: task.state, report: task.report, wait_kind: task.wait_kind || null, created: task.created,
        started: task.started, finished: task.finished, active: ACTIVE.includes(task.state), run_id: task.run_id || null,
        model: M.describe(M.pinned(task.session || task.id)) } : null,
      model: M.describe(M.resolve(tu, q.profGet.get(tu.profile_id))),
      model_own: tu.model_conn ? { conn: tu.model_conn, model: tu.model_id || '' } : null,
      model_inherited: M.describe(M.resolve(null, q.profGet.get(tu.profile_id))) };
  }
  async function list() {
    const l = await sup({ op: 'list' });
    const queue = t.queued.all();
    return t.all.all().map((tu) => view(tu, l.vms || [], queue));
  }
  async function detail(id) {
    const tu = t.all.all().find((x) => x.id === id);
    if (!tu) throw new TurtleError('No such turtle.', 404);
    const l = await sup({ op: 'list' });
    return { ...view(tu, l.vms || [], t.queued.all()), workspace_gb: (q.profGet.get(tu.profile_id) || {}).workspace_gb,
      tasks: t.history.all(id).map((k) => ({ id: k.id, title: k.title, message: k.message, state: k.state, report: k.report, wait_kind: k.wait_kind || null,
        created: k.created, started: k.started, finished: k.finished, run_id: k.run_id || null,
        model: M.describe(M.pinned(k.session || k.id)) })) };
  }
  const nameForInstance = (instance) => { const tu = turtleByInstance(instance); return tu ? { id: tu.id, name: tu.name } : null; };

  const st2 = {
    doneSince: db.prepare("SELECT count(*) AS n FROM tasks WHERE state = 'done' AND finished >= ?"),
    activeAll: db.prepare(`SELECT k.*, tu.name AS turtle_name FROM tasks k JOIN turtles tu ON tu.id = k.turtle_id
      WHERE k.state IN (${ACTIVE.map(() => '?').join(',')}) ORDER BY k.created`),
    anyDone: db.prepare("SELECT 1 FROM tasks WHERE state = 'done' LIMIT 1"),
  };
  function overview() {
    return { done24: st2.doneSince.get(Date.now() - 24 * 3600 * 1000).n, anyDone: !!st2.anyDone.get(),
      active: st2.activeAll.all(...ACTIVE).map((k) => ({ id: k.id, title: k.title, state: k.state, report: k.report, wait_kind: k.wait_kind || null,
        turtle_id: k.turtle_id, turtle_name: k.turtle_name, started: k.started, created: k.created })) };
  }

  return { TurtleError, overview, create, defaultTurtle, start, assign, cancel, continueTask, answerTask, typedInTerminal, remindTask, markDone, remove, list, detail, collectReports, collectCalls, vmEnded, reconcile, drain,
    setWorkflows: (w) => { W = w; }, internals: { t, launch, runningVm, makeRoom, QUEUE_REASONS, DONE_GRACE_MS, newTaskId: () => 't-' + crypto.randomBytes(6).toString('hex') },
    // The turtle's own model, or null to use its profile's (and the default). Applies from its next task.
    setModel: (id, b) => {
      const tu = t.get.get(id);
      if (!tu) throw new TurtleError('No such turtle.', 404);
      const sel = M.checkSel(b, true);
      t.setModel.run(sel ? sel.conn : null, sel ? sel.model : null, id);
      ev('turtle', sel ? `${tu.name} now uses ${M.label(sel)} (from its next task)` : `${tu.name} uses its profile's model again (from its next task)`, { turtle_id: id });
      return { ok: true, model: M.describe(M.resolve(t.get.get(id), q.profGet.get(tu.profile_id))) };
    },
    rename: (id, name) => { const tu = t.get.get(id); if (!tu) throw new TurtleError('No such turtle.', 404); const n = checkName(name, id); t.rename.run(n, id); ev('turtle', `Renamed ${tu.name} to ${n}`, { turtle_id: id }); return { ok: true }; },
    ofProfile: (pid) => t.ofProfile.all(pid), dequeue: (id) => t.dequeue.run(id), queuedFor: (id) => t.queuedFor.get(id),
    nameForInstance, narrowRunning, ACTIVE };
};
