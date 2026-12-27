// Workflow triggers (#25, dev ADR 0030): a GitHub event starts a workflow run.
//
// - A trigger belongs to one workflow: a repository, a kind ("label": an issue gets a label; "issue": a new issue),
//   a goal and On/Off. Its repository must be one the workflow's turtles may already reach (it never widens access).
// - The host polls GitHub once a minute per repository (read-only token, ETags; the token never leaves the host).
// - Turning a trigger on records a baseline: nothing from before it ever starts a run. Each event counts once.
// - Only people start runs: labels added by apps (bots) are ignored; new issues count only from the owner, members
//   and collaborators of the repository.
// - A qualifying event queues an automatic run (workflows.js): one at a time, first in, first out.
// - Connected services (#81, dev ADR 0034 §7) are a second kind of source behind the same machinery: a trigger names
//   the extension (source), one of its declared trigger types and filter values. The host reads the service's outbox
//   (ext_events); central keeps the cursor per source and acknowledges what it has stored. Subscribing needs the
//   trigger's permission in one of the workflow's turtles; a trigger never grants anything. GitHub's code is unchanged.
// - Project triggers (#127, dev ADR 0043) run a backlog: a repository's milestone or label, issues in dependency order.
//   #128 is their configuration: one per repository, issue updates always on, no baseline (turning one on approves the
//   scope). #129: one that is on reads its backlog (projects.js) and says what is ready. #130: it puts its next ready
//   issue in the automatic line, one at a time; an issue whose run ended without a merge is held.
'use strict';
const crypto = require('node:crypto');
const R = require('./repoid.js');

const POLL_MS = 60 * 1000;                       // GitHub caches these lists for 60 s (spike, 2026-12-14)
const BACKOFF_MS = [60, 120, 300, 900].map((s) => s * 1000);
const AUTH_RETRY_MS = 15 * 60 * 1000;            // retried, so polling recovers once access is fixed
const KEEP_SEEN_MS = 30 * 24 * 3600 * 1000;
const MAX_PER_WORKFLOW = 5;
const MAX_TRIGGERS = 20;
const GOAL_MAX = 4000;
const KINDS = { label: 'labels', issue: 'issues' };   // trigger kind -> what the host polls
const PROJECT = 'project';                       // a backlog in dependency order (ADR 0043); not polled as events
const MILESTONE_MAX = 1000000;
const isProject = (t) => !!t && !isSvc(t) && t.kind === PROJECT;
const TRUSTED_AUTHORS = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const EXT_RE = /^[a-z][a-z0-9-]{1,30}$/;
const SVC_POLL_MS = 10 * 1000;                   // a service's outbox is on this computer: shorter than the 15 s tick, so every tick reads it
const SVC_PAGES = 10;                            // pages of events read per tick at most; the rest next tick
const EXT_CACHE_MS = 10 * 1000;
const isSvc = (t) => !!t && (t.source || 'github') !== 'github';
// #158: a GitLab project's trigger asks the host's gitlab_ operations (same requests and answers as the github_ ones)
const opFor = (name, repo) => `${R.isGitLab(repo) ? 'gitlab' : 'github'}_${name}`;
const prov = (repo) => (R.isGitLab(repo) ? 'GitLab' : 'GitHub');
// #168: a GitLab member below Developer is named by role, not called a non-member
const memberWords = (repo, role) => (R.isGitLab(repo)
  ? (role ? `is a ${role} on ${R.label(repo)}; only Developer or above start runs`
    : `isn't a member of ${R.label(repo)} with at least the Developer role`)
  : `isn't the owner, a member or a collaborator of ${repo}`);

module.exports = function triggers({ db, sup, P, q, T, W, ev = () => {} }) {
  db.exec(`
CREATE TABLE IF NOT EXISTS wf_triggers (id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, repo TEXT NOT NULL, kind TEXT NOT NULL,
  label TEXT, goal TEXT NOT NULL, enabled INTEGER DEFAULT 0, baseline INTEGER, enabled_at INTEGER, missed_at INTEGER,
  off_reason TEXT, created INTEGER, updated INTEGER);
CREATE TABLE IF NOT EXISTS wf_trigger_seen (trigger_id TEXT NOT NULL, key INTEGER NOT NULL, seen INTEGER NOT NULL,
  PRIMARY KEY (trigger_id, key));
CREATE TABLE IF NOT EXISTS wf_trigger_polls (repo TEXT NOT NULL, what TEXT NOT NULL, etag TEXT, since_id INTEGER,
  since_time INTEGER, next_poll INTEGER DEFAULT 0, failures INTEGER DEFAULT 0, status TEXT, note TEXT, last_ok INTEGER,
  PRIMARY KEY (repo, what));`);
  // #81 (ADR 0034 §7): connected-service triggers. For one, repo holds the extension id, kind is 'event' and label the
  // trigger's title; its poll row is (extension id, 'events') and since_id the cursor in the service's outbox.
  const trigCols = db.prepare('PRAGMA table_info(wf_triggers)').all().map((c) => c.name);
  // #113: issue_updates (keep the issue that started a run up to date); #102: label_missing (last check: no such label)
  for (const col of ["source TEXT DEFAULT 'github'", 'type TEXT', 'version INTEGER', 'filters TEXT', 'replay INTEGER DEFAULT 0',
    'issue_updates INTEGER DEFAULT 1', 'label_missing INTEGER DEFAULT 0', 'label_checked INTEGER',
    'milestone INTEGER', 'milestone_title TEXT']) {   // ADR 0043: a project trigger's scope is a milestone or a label
    if (!trigCols.includes(col.split(' ')[0])) db.exec(`ALTER TABLE wf_triggers ADD COLUMN ${col}`);
  }
  if (!db.prepare('PRAGMA table_info(wf_trigger_polls)').all().some((c) => c.name === 'source')) {
    db.exec("ALTER TABLE wf_trigger_polls ADD COLUMN source TEXT DEFAULT 'github'");
  }
  const s = {
    all: db.prepare('SELECT * FROM wf_triggers ORDER BY created'),
    ofWf: db.prepare('SELECT * FROM wf_triggers WHERE workflow_id = ? ORDER BY created'),
    get: db.prepare('SELECT * FROM wf_triggers WHERE id = ?'),
    enabled: db.prepare('SELECT * FROM wf_triggers WHERE enabled = 1 ORDER BY created'),
    insert: db.prepare(`INSERT INTO wf_triggers (id, workflow_id, repo, kind, label, goal, enabled, created, updated)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`),
    update: db.prepare('UPDATE wf_triggers SET repo = ?, kind = ?, label = ?, goal = ?, updated = ? WHERE id = ?'),
    setUpdates: db.prepare('UPDATE wf_triggers SET issue_updates = ? WHERE id = ?'),
    setMilestone: db.prepare('UPDATE wf_triggers SET milestone = ?, milestone_title = ? WHERE id = ?'),
    projectOf: db.prepare("SELECT * FROM wf_triggers WHERE kind = 'project' AND (source IS NULL OR source = 'github') AND lower(repo) = lower(?)"),
    labelsOn: db.prepare("SELECT * FROM wf_triggers WHERE kind IN ('label', 'project') AND (source IS NULL OR source = 'github') AND lower(repo) = lower(?) AND label IS NOT NULL"),
    setLabelMissing: db.prepare('UPDATE wf_triggers SET label_missing = ?, label_checked = ? WHERE id = ?'),
    on: db.prepare('UPDATE wf_triggers SET enabled = 1, baseline = ?, enabled_at = ?, missed_at = NULL, off_reason = NULL WHERE id = ?'),
    off: db.prepare('UPDATE wf_triggers SET enabled = 0, off_reason = ? WHERE id = ?'),
    missed: db.prepare('UPDATE wf_triggers SET missed_at = ? WHERE id = ?'),
    del: db.prepare('DELETE FROM wf_triggers WHERE id = ?'),
    insertSvc: db.prepare(`INSERT INTO wf_triggers (id, workflow_id, repo, kind, label, goal, enabled, created, updated, source, type, version, filters, replay)
      VALUES (?, ?, ?, 'event', ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`),
    updateSvc: db.prepare('UPDATE wf_triggers SET label = ?, goal = ?, type = ?, version = ?, filters = ?, replay = ?, updated = ? WHERE id = ?'),
    ofSource: db.prepare('SELECT * FROM wf_triggers WHERE source = ? ORDER BY created'),
    seenGet: db.prepare('SELECT 1 FROM wf_trigger_seen WHERE trigger_id = ? AND key = ?'),
    seenAdd: db.prepare('INSERT OR IGNORE INTO wf_trigger_seen (trigger_id, key, seen) VALUES (?, ?, ?)'),
    seenDelTrigger: db.prepare('DELETE FROM wf_trigger_seen WHERE trigger_id = ?'),
    seenPrune: db.prepare('DELETE FROM wf_trigger_seen WHERE seen < ?'),
    pollGet: db.prepare('SELECT * FROM wf_trigger_polls WHERE repo = ? AND what = ?'),
    pollAll: db.prepare('SELECT * FROM wf_trigger_polls'),
    pollInsert: db.prepare(`INSERT INTO wf_trigger_polls (repo, what, since_id, since_time, next_poll, status, last_ok)
      VALUES (?, ?, ?, ?, ?, 'ok', ?) ON CONFLICT (repo, what) DO NOTHING`),
    pollOk: db.prepare(`UPDATE wf_trigger_polls SET etag = ?, since_id = ?, since_time = ?, next_poll = ?, failures = 0,
      status = 'ok', note = NULL, last_ok = ? WHERE repo = ? AND what = ?`),
    pollFail: db.prepare('UPDATE wf_trigger_polls SET next_poll = ?, failures = ?, status = ?, note = ? WHERE repo = ? AND what = ?'),
    pollDel: db.prepare('DELETE FROM wf_trigger_polls WHERE repo = ? AND what = ?'),
    pollInsertSvc: db.prepare(`INSERT INTO wf_trigger_polls (repo, what, since_id, next_poll, status, last_ok, source)
      VALUES (?, 'events', ?, ?, 'ok', ?, ?) ON CONFLICT (repo, what) DO NOTHING`),
  };

  // #130: a project's runs. Held: an issue whose last project run ended (not skipped before it began) stays out until a
  // person retries it (#131); a merged one is closed on GitHub, so it is done anyway.
  const runQ = {
    ofTrigger: db.prepare("SELECT id, name, state, note, event_key, finished, gate, created FROM wf_runs WHERE trigger_id = ? ORDER BY created"),
  };
  const ACTIVE_RUN = ['queued', 'waiting', 'running', 'paused', 'approval'];
  const numOf = (key) => Number(String(key || '').split('#').pop());
  const STALE_SKIP = 'Skipped: not ready any more: ';
  // #131: a person's Retry (PJ.retry) frees the issue from runs that ended before it. The reason says what to do.
  function held(t) {
    const last = new Map();
    for (const r of runQ.ofTrigger.all(t.id)) {
      if ((r.state === 'done' || r.state === 'cancelled') && !/^Skipped: /.test(r.note || '')) last.set(numOf(r.event_key), r);
    }
    const retried = PJ.retries(t.id);
    const out = [];
    for (const [n, r] of last) {
      if ((retried.get(n) || 0) >= (r.finished || 0)) continue;
      out.push({ number: n, run: r.id, why: heldWhy(r, PJ.lastOk(t.id), t.repo) });
    }
    return out;
  }
  const MERGE_SETTLE_MS = 3 * 60000;
  function heldWhy(r, lastRead = 0, repo = '') {
    const tail = ': retry it to run it again';
    if (r.state === 'done' && W.runMerged(r)) {
      // #133: right after the merge the reads can still have the issue open (GitHub's milestone list lags a little), so for a
      // few minutes it is "merged just now", not a close that failed
      const gl = R.isGitLab(repo), what = gl ? 'a merge request' : 'a pull request', where = gl ? 'GitLab' : 'GitHub';
      if (lastRead <= (r.finished || 0) + MERGE_SETTLE_MS) return `its run ${r.id} merged ${what} just now: Box Turtle reads ${where} again in a moment to see the issue closed`;
      return `its run ${r.id} merged ${what}, but the issue is still open: close it on ${where}${gl ? '' : ' as completed'}, or retry it to run it again`;
    }
    if (r.state === 'cancelled') return `${r.note === 'removed from the line by you' ? `you removed its run ${r.id} from the line` : `its run ${r.id} was cancelled${r.note ? ` (${r.note})` : ''}`}${tail}`;
    return `its run ${r.id} ended without a merge${r.note ? ` (${r.note})` : ''}${tail}`;
  }
  const PJ = require('./projects.js')({ db, sup, ev, held: (t) => held(t) });   // #129: a project's backlog and what is ready
  class TriggerError extends T.TurtleError {}
  const rid = () => 'g-' + crypto.randomBytes(4).toString('hex');
  // Installed extensions as the host reports them, kept a few seconds (the host asks systemd about each worker)
  let extCache = null, extAt = 0;
  async function exts(fresh = false) {
    if (!fresh && extCache && Date.now() - extAt < EXT_CACHE_MS) return extCache;
    const r = await sup({ op: 'ext_list' }, 30000);
    if (!r.ok) throw new TriggerError(`Couldn't ask the host about its extensions: ${r.error || 'no answer'}`, 502);
    extCache = r.extensions || []; extAt = Date.now();
    return extCache;
  }
  const extTitle = (eid) => ((extCache || []).find((e) => e.id === eid) || {}).title || eid;
  const pollKey = (t) => (isSvc(t) ? `${t.repo} events` : `${t.repo} ${KINDS[t.kind]}`);
  const scopeText = (t) => (t.milestone ? `milestone ${t.milestone_title ? `"${t.milestone_title}"` : `#${t.milestone}`}` : `label "${t.label}"`);
  const label = (t) => (isSvc(t) ? `"${t.label || t.type}" from ${extTitle(t.source || t.repo)}`
    : t.kind === PROJECT ? `project: ${scopeText(t)} on ${t.repo}`
      : t.kind === 'label' ? `label "${t.label}" on ${t.repo}` : `new issue on ${t.repo}`);
  const projectOf = (t) => `${scopeText(t)} on ${t.repo}`;   // a project trigger's issues, for sentences about one of them
  const filtersOf = (t) => { try { return JSON.parse(t.filters || '{}') || {}; } catch { return {}; } };
  const wfName = (id) => { try { return W.get(id).name; } catch { return 'a deleted workflow'; } };

  // The repositories a workflow's turtles may reach: what each step allows (a step's own list narrows its profile's)
  function allowedRepos(workflowId) {
    const w = W.get(workflowId);
    const out = new Set();
    for (const st of w.steps) {
      if (st.kind === 'approval') continue;
      const tu = T.internals.t.get.get(st.turtle_id);
      const prof = tu && q.profGet.get(tu.profile_id);
      if (!prof) continue;
      for (const r of (st.repos && st.repos.length ? st.repos : P.reposOf(prof))) out.add(r);
    }
    const meta = (k) => (q.metaGet.get(k) || {}).value;
    for (const r of [...out]) if (R.isBackupRepo(meta, r)) out.delete(r);
    return [...out].sort();
  }

  // The turtle steps of a workflow that can't read a repository (#117): a run from that repository's issue would stop at
  // them to ask for access. Numbered as the dashboard numbers steps.
  function stepsWithout(workflowId, repo) {
    let w; try { w = W.get(workflowId); } catch { return []; }
    const lc = String(repo || '').toLowerCase(), out = [];
    w.steps.forEach((st, i) => {
      if (st.kind === 'approval') return;
      const tu = T.internals.t.get.get(st.turtle_id);
      const prof = tu && q.profGet.get(tu.profile_id);
      const repos = !prof ? [] : (st.repos && st.repos.length ? st.repos : P.reposOf(prof));
      if (!repos.some((r) => r.toLowerCase() === lc)) out.push({ n: i + 1, title: st.title, turtle: tu ? tu.name : 'a deleted turtle', profile: prof ? prof.name : null });
    });
    return out;
  }

  // The extension permissions a workflow's turtles have (each profile's grants, narrowed by its step)
  function workflowCaps(workflowId) {
    const w = W.get(workflowId);
    const out = [];
    for (const st of w.steps) {
      if (st.kind === 'approval') continue;
      const tu = T.internals.t.get.get(st.turtle_id);
      const prof = tu && q.profGet.get(tu.profile_id);
      if (prof) out.push(...P.intersectCaps(P.capsOf(prof), st.capabilities == null ? null : st.capabilities));
    }
    return out;
  }
  const svcReachable = (workflowId, eid, perm) => {
    try { return workflowCaps(workflowId).some((c) => c.extension === eid && c.permission === perm); } catch { return false; }
  };
  // The services whose triggers this workflow may subscribe to: enabled, with a trigger whose permission a turtle has
  async function sources(workflowId) {
    let list;
    try { list = await exts(true); } catch { return []; }
    const caps = workflowCaps(workflowId);
    return list.filter((e) => e.kind === 'service' && e.enabled && (e.triggers || []).length).map((e) => ({
      id: e.id, title: e.title,
      triggers: e.triggers.map((t) => ({ ...t, reachable: caps.some((c) => c.extension === e.id && c.permission === t.permission),
        permission_text: ((e.permissions || []).find((p) => p.id === t.permission) || {}).text || t.permission })),
    }));
  }

  // A filter value against the filter's declared schema (text, a number, true/false or an enum)
  function filterValue(name, v, sch) {
    const bad = (why) => new TriggerError(`${name}: ${why}.`);
    if (Array.isArray(sch.enum)) { if (!sch.enum.some((x) => x === v)) throw bad(`one of ${sch.enum.map((x) => JSON.stringify(x)).join(', ')}`); return v; }
    if (sch.type === 'boolean') { if (typeof v !== 'boolean') throw bad('true or false'); return v; }
    if (sch.type === 'integer' || sch.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v) || (sch.type === 'integer' && !Number.isInteger(v))) throw bad(sch.type === 'integer' ? 'a whole number' : 'a number');
      if (sch.minimum != null && v < sch.minimum) throw bad(`${sch.minimum} or more`);
      if (sch.maximum != null && v > sch.maximum) throw bad(`${sch.maximum} or less`);
      return v;
    }
    if (typeof v !== 'string') throw bad('text');
    const t = v.trim();
    if (sch.minLength != null && t.length < sch.minLength) throw bad(`at least ${sch.minLength} characters`);
    if (t.length > (sch.maxLength || 200)) throw bad(`at most ${sch.maxLength || 200} characters`);
    if (/[\x00-\x1f\x7f]/.test(t)) throw bad('no control characters');
    return t;
  }
  function checkGoal(b) {
    const goal = String(b.goal || '').trim();
    if (!goal || goal.length > GOAL_MAX) throw new TriggerError(`Goal: 1 to ${GOAL_MAX.toLocaleString('en')} characters. The event is added to it.`);
    return goal;
  }
  // A connected-service trigger: the extension is installed and on, the type is declared, a turtle of the workflow
  // has its permission, and each filter is declared and valid. shapeOnly: a restored trigger (it comes back off and is
  // checked fully when it is turned on).
  async function checkSvc(b, workflowId, shapeOnly = false) {
    W.get(workflowId);
    const eid = String(b.source || '');
    if (!EXT_RE.test(eid)) throw new TriggerError('Choose where the event comes from.');
    const type = String(b.type || ''), version = Number(b.version);
    if (!type.startsWith(eid + '.') || !Number.isInteger(version) || version < 1) throw new TriggerError('Choose what starts the run.');
    const raw = b.filters == null ? {} : typeof b.filters === 'string' ? JSON.parse(b.filters) : b.filters;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TriggerError('Filters: an object of name → value.');
    const goal = checkGoal(b);
    const replay = b.replay === true || b.replay === 1;
    if (shapeOnly) return { source: eid, type, version, filters: raw, goal, replay: false, label: String(b.label || type).slice(0, 80) };
    const e = (await exts(true)).find((x) => x.id === eid);
    if (!e || e.kind !== 'service') throw new TriggerError(`${eid} isn't installed on this computer as a connected service.`);
    if (!e.enabled) throw new TriggerError(`${e.title} is turned off. Turn it on in Connections first.`);
    const tr = (e.triggers || []).find((t) => t.type === type && t.version === version);
    if (!tr) throw new TriggerError(`${e.title} has no trigger ${type} (version ${version}).`);
    if (!svcReachable(workflowId, eid, tr.permission)) {
      const pt = ((e.permissions || []).find((p) => p.id === tr.permission) || {}).text || tr.permission;
      throw new TriggerError(`None of this workflow's turtles has the ${e.title} permission "${pt}". A trigger can't widen access: grant it in a turtle's profile first.`);
    }
    const filters = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v === '' || v == null) continue;
      const sch = (tr.filters || {})[k];
      if (!sch) throw new TriggerError(`${tr.title || type} has no filter "${String(k).slice(0, 40)}".`);
      filters[k] = filterValue(k, v, sch);
    }
    return { source: eid, type, version, filters, goal, replay, label: tr.title || type };
  }

  function check(b, workflowId) {
    W.get(workflowId);   // 404 if it's gone
    const repo = String(b.repo || '').trim();
    if (!R.valid(repo)) throw new TriggerError('Choose a repository.');
    const allowed = allowedRepos(workflowId);
    if (!allowed.includes(repo)) {
      throw new TriggerError(allowed.length
        ? `${repo} isn't a repository this workflow's turtles can reach (${allowed.join(', ')}). A trigger can't widen access.`
        : "This workflow's turtles can't reach any GitHub repository. Give a turtle's profile a repository first.");
    }
    const kind = String(b.kind || '');
    if (!KINDS[kind] && kind !== PROJECT) throw new TriggerError('Choose what starts the run: a label added to an issue, a new issue, or a project.');
    let lab = null, milestone = null;
    const labelOf = () => {
      const l = String(b.label || '').trim();
      if (!l || l.length > 50 || /[\r\n,]/.test(l)) throw new TriggerError('Label: 1 to 50 characters, no commas.');
      return l;
    };
    if (kind === 'label') lab = labelOf();
    if (kind === PROJECT) {
      // The scope: exactly one of a milestone (its number, as in the milestone's address on GitHub) or a label
      const hasM = b.milestone != null && b.milestone !== '', hasL = b.label != null && String(b.label).trim() !== '';
      if (hasM === hasL) throw new TriggerError('Project: choose its issues by a milestone or by a label (one of them).');
      if (hasM) {
        milestone = Number(b.milestone);
        if (!Number.isInteger(milestone) || milestone < 1 || milestone > MILESTONE_MAX) throw new TriggerError('Milestone: its title (such as v1.1) or its number.');
      } else lab = labelOf();
      // ADR 0043: the closing note is how dependents learn an issue is done
      if (b.issue_updates === false || b.issue_updates === 0) throw new TriggerError("A project trigger keeps its issues up to date: closing an issue when its merge is done is how the issues that wait for it can start. It can't be turned off.");
    }
    const goal = String(b.goal || '').trim();
    if (!goal || goal.length > GOAL_MAX) throw new TriggerError(`Goal: 1 to ${GOAL_MAX.toLocaleString('en')} characters. The issue is added to it.`);
    const updates = kind === PROJECT ? true : b.issue_updates === undefined || b.issue_updates === null ? true : b.issue_updates === true || b.issue_updates === 1;
    return { repo, kind, label: lab, milestone, goal, updates };
  }
  // ADR 0043: one project per repository, and a label means one thing on a repository (a project's or a label trigger's)
  function conflicts(c, selfId = null) {
    if (c.kind === PROJECT) {
      const other = s.projectOf.all(c.repo).find((x) => x.id !== selfId);
      if (other) throw new TriggerError(`${c.repo} already has a project trigger, on ${wfName(other.workflow_id)}. A repository has one project, so no issue is claimed twice.`, 409);
    }
    if (c.label && (c.kind === PROJECT || c.kind === 'label')) {
      const other = s.labelsOn.all(c.repo).find((x) => x.id !== selfId && x.kind !== c.kind && x.label.toLowerCase() === c.label.toLowerCase());
      if (other) {
        throw new TriggerError(c.kind === PROJECT
          ? `The label "${c.label}" already starts ${wfName(other.workflow_id)} on ${c.repo}. Choose another label for the project, so one label means one thing.`
          : `The label "${c.label}" marks the issues of a project on ${c.repo} (${wfName(other.workflow_id)}). Choose another label.`, 409);
      }
    }
  }
  // #102: a label trigger on a label the repository doesn't have would wait forever. Checked when it is saved, turned
  // on, and every 5 minutes while it is missing; when the host can't say, the last answer stands.
  const LABEL_RECHECK_MS = 5 * 60 * 1000;
  async function labelCheck(id) {
    const t = s.get.get(id);
    if (!t || isSvc(t) || (t.kind !== 'label' && t.kind !== PROJECT) || !t.label) { if (t && t.label_missing) s.setLabelMissing.run(0, Date.now(), id); return; }
    let r;
    try { r = await sup({ op: opFor('label', t.repo), repo: t.repo, label: t.label }, 30000); } catch { return; }
    if (!r || !r.ok || r.status !== 'ok') return;
    s.setLabelMissing.run(r.exists ? 0 : 1, Date.now(), id);
    if (!r.exists && !t.label_missing) {
      ev('workflow', `The trigger ${label(t)} for ${wfName(t.workflow_id)} ${t.kind === PROJECT ? 'finds its issues by' : 'waits for'} the label "${t.label}", which ${t.repo} doesn't have yet: create it on ${prov(t.repo)}`,
        { level: 'attention', ref: `trigger:${id}`, url: labelsUrl(t.repo) });
    }
  }
  const wantsSvc = (b) => b && b.source != null && b.source !== 'github';
  const glBase = () => String((q.metaGet.get('gitlab_url') || {}).value || '').replace(/\/+$/, '');
  const labelsUrl = (repo) => (R.isGitLab(repo) ? (glBase() ? `${glBase()}/${repo.slice(7)}/-/labels` : null) : `https://github.com/${repo}/labels`);

  // GitHub's is checked at once (as before); a service's asks the host, so it returns a promise
  // A project trigger's milestone as people know it (#175): its title ("v1.1", or GitLab's "%v1.1") is looked up on
  // GitHub or GitLab and saved as its number; a number ("3" or "#3") is kept as it is
  // null: nothing to look up (no milestone, or a number: "3", "#3"); else the title to look up
  const milestoneTitle = (b) => {
    if (String(b.kind || '') !== PROJECT || b.milestone == null || b.milestone === '' || typeof b.milestone === 'number') return null;
    const raw = String(b.milestone).trim();
    return /^#?\d+$/.test(raw) ? null : raw;
  };
  const milestoneNumber = (b) => (typeof b.milestone === 'string' && /^#?\d+$/.test(b.milestone.trim()) ? { ...b, milestone: Number(b.milestone.trim().replace(/^#/, '')) } : b);
  async function milestoneOf(b) {
    const raw = milestoneTitle(b);
    if (raw == null) return { b: milestoneNumber(b), title: null };
    const title = raw.replace(/^%/, '').replace(/^"(.*)"$/, '$1').trim();
    const repo = String(b.repo || '').trim();
    if (!title || title.length > 255) throw new TriggerError('Milestone: its title (such as v1.1) or its number.');
    if (!R.valid(repo)) return { b, title: null };   // check() names the problem with the repository
    let r;
    try { r = await sup({ op: opFor('milestone_find', repo), repo, title }, 30000); } catch (e) { r = { ok: false, error: e.message }; }
    if (!r.ok || r.status !== 'ok') throw new TriggerError(`Couldn't look up the milestone "${title}" on ${R.label(repo)}: ${r.error || 'no answer'}. Try again, or give its number.`);
    if (!r.milestone || !r.milestone.exists) throw new TriggerError(`${R.label(repo)} has no milestone called "${title}". Check its title on ${R.isGitLab(repo) ? 'GitLab (Issues → Milestones; a group milestone can\'t be used)' : 'GitHub (Issues → Milestones)'}.`);
    return { b: { ...b, milestone: r.milestone.number }, title: r.milestone.title };
  }

  // Synchronous unless a milestone title has to be looked up (then a promise)
  function create(workflowId, b0) {
    if (wantsSvc(b0)) return createSvc(workflowId, b0);
    if (milestoneTitle(b0) != null) return milestoneOf(b0).then(({ b, title }) => createNow(workflowId, b, title));
    return createNow(workflowId, milestoneNumber(b0), null);
  }
  function createNow(workflowId, b, title) {
    const c = check(b, workflowId);
    conflicts(c);
    room(workflowId);
    const id = rid(), now = Date.now();
    s.insert.run(id, workflowId, c.repo, c.kind, c.label, c.goal, now, now);
    s.setUpdates.run(c.updates ? 1 : 0, id);
    if (c.milestone) s.setMilestone.run(c.milestone, title, id);
    ev('workflow', `Added a trigger to ${wfName(workflowId)}: ${label(c)} (off until you turn it on)`);
    labelCheck(id).catch(() => {});   // in the background: saving never waits for GitHub
    return id;
  }
  function room(workflowId) {
    if (s.ofWf.all(workflowId).length >= MAX_PER_WORKFLOW) throw new TriggerError(`A workflow has at most ${MAX_PER_WORKFLOW} triggers.`);
    if (s.all.all().length >= MAX_TRIGGERS) throw new TriggerError(`Box Turtle has at most ${MAX_TRIGGERS} triggers.`);
  }
  async function createSvc(workflowId, b) {
    const c = await checkSvc(b, workflowId);
    room(workflowId);
    const id = rid(), now = Date.now();
    s.insertSvc.run(id, workflowId, c.source, c.label, c.goal, now, now, c.source, c.type, c.version, JSON.stringify(c.filters), c.replay ? 1 : 0);
    ev('workflow', `Added a trigger to ${wfName(workflowId)}: ${label({ ...c, repo: c.source })} (off until you turn it on)`);
    return id;
  }

  async function update(id, b) {
    const t = s.get.get(id);
    if (!t) throw new TriggerError('No such trigger.', 404);
    if (isSvc(t)) {
      const c = await checkSvc({ ...b, source: t.source }, t.workflow_id);
      const watchChanged = c.type !== t.type || c.version !== t.version || JSON.stringify(c.filters) !== JSON.stringify(filtersOf(t));
      s.updateSvc.run(c.label, c.goal, c.type, c.version, JSON.stringify(c.filters), c.replay ? 1 : 0, Date.now(), id);
      ev('workflow', `Changed a trigger of ${wfName(t.workflow_id)}: ${label({ ...t, ...c })}`);
      if (t.enabled && watchChanged) {
        s.off.run(null, id);
        try { await enable(id, true); } catch (e) { s.off.run(`couldn't start watching again: ${e.message}`, id); throw e; }
      }
      return { ok: true };
    }
    const { b: b1, title } = await milestoneOf({ ...b, repo: b.repo || t.repo, kind: b.kind || t.kind });
    const c = check(b1, t.workflow_id);
    conflicts(c, id);
    const watchChanged = c.repo !== t.repo || c.kind !== t.kind || c.label !== t.label || (c.milestone || null) !== (t.milestone || null);
    s.update.run(c.repo, c.kind, c.label, c.goal, Date.now(), id);
    s.setUpdates.run(c.updates ? 1 : 0, id);
    if ((c.milestone || null) !== (t.milestone || null)) s.setMilestone.run(c.milestone, title, id);
    if (watchChanged) s.setLabelMissing.run(0, null, id);
    await labelCheck(id);
    ev('workflow', `Changed a trigger of ${wfName(t.workflow_id)}: ${label(c)}`);
    // What it watches changed: start again from now (nothing before the change starts a run)
    if (t.enabled && watchChanged) {
      s.off.run(null, id);
      try { await enable(id, true); } catch (e) { s.off.run(`couldn't start watching again: ${e.message}`, id); throw e; }
    }
    return { ok: true };
  }

  // Turning on records the baseline: the newest event (label) or issue number (new issue) now. Nothing older counts.
  async function enable(id, quiet = false) {
    const t = s.get.get(id);
    if (!t) throw new TriggerError('No such trigger.', 404);
    if (t.enabled) return { ok: true };
    if (isSvc(t)) {
      await checkSvc({ ...t, filters: filtersOf(t) }, t.workflow_id);   // still installed, on and reachable?
      const r = await sup({ op: 'ext_events', id: t.source }, 60000);
      if (!r.ok) throw new TriggerError(`Couldn't read ${extTitle(t.source)}'s events: ${r.error || 'no answer'}. Try again in a minute.`, 502);
      const now = Date.now(), base = t.replay ? 0 : (r.top || 0);
      s.seenDelTrigger.run(id);
      s.on.run(base, now, id);
      s.pollInsertSvc.run(t.source, base, now, now, t.source);
      if (!quiet) {
        ev('workflow', `Turned on the trigger ${label(t)} for ${wfName(t.workflow_id)}. ${t.replay
          ? 'Events the service still holds count too (replay is on).' : 'Only what happens from now on starts a run.'}`);
      }
      return { ok: true };
    }
    if (isProject(t)) return enableProject(t, quiet);
    check(t, t.workflow_id);   // still allowed?
    const what = KINDS[t.kind];
    const r = await sup({ op: opFor('poll', t.repo), repo: t.repo, what, ...(R.isGitLab(t.repo) && t.kind === 'label' ? { labels: [t.label] } : {}) }, 60000);
    if (!r.ok || r.status !== 'ok') {
      throw new TriggerError(`Couldn't read ${t.repo} on ${prov(t.repo)}: ${r.error || r.status}${r.status === 'auth' ? '' : '. Try again in a minute.'}`, 502);
    }
    const now = Date.now();
    s.seenDelTrigger.run(id);
    s.on.run(r.top || 0, now, id);
    s.pollInsert.run(t.repo, what, r.top || 0, r.top_time || Math.floor(now / 1000), now + POLL_MS, now);
    if (!quiet) ev('workflow', `Turned on the trigger ${label(t)} for ${wfName(t.workflow_id)}. Only what happens from now on starts a run.`);
    await labelCheck(id);
    return { ok: true };
  }

  // ADR 0043: no baseline (turning it on approves the scope, issues already in it count). Checks the repository can be
  // read, the scope exists, and Box Turtle can update the issues; each failure says what to fix.
  async function enableProject(t, quiet) {
    const c = check(t, t.workflow_id);
    conflicts(c, t.id);
    let r;
    try { r = await sup({ op: opFor('project_check', t.repo), repo: t.repo, ...(t.milestone ? { milestone: t.milestone } : { label: t.label }) }, 60000); }
    catch (e) { r = { ok: false, error: String(e.message || e) }; }
    if (!r.ok || r.status !== 'ok') {
      throw new TriggerError(`Couldn't read ${t.repo} on ${prov(t.repo)}: ${r.error || r.status}${r.status === 'auth' ? '' : '. Try again in a minute.'}`, 502);
    }
    const P_ = prov(t.repo);
    if (t.milestone) {
      const m = r.milestone || {};
      if (!m.exists) throw new TriggerError(`${t.repo} has no milestone #${t.milestone}. Check its number in the milestone's address on ${P_}${R.isGitLab(t.repo) ? ' (…/-/milestones/3; a group milestone can\'t be used)' : ''}.`);
      if (m.state !== 'open') throw new TriggerError(`The milestone "${m.title}" on ${t.repo} is closed. Reopen it on ${P_}, or choose an open one.`);
      s.setMilestone.run(t.milestone, m.title, t.id);
    } else if (!r.label_exists) {
      s.setLabelMissing.run(1, Date.now(), t.id);
      throw new TriggerError(`${t.repo} has no label "${t.label}". Create it on ${P_}, then turn the project on.`);
    } else s.setLabelMissing.run(0, Date.now(), t.id);
    if (!r.can_update_issues) {
      throw new TriggerError(`Box Turtle can't update issues on ${t.repo} (${String(r.update_error || 'refused').replace(/[.?!]+$/, '')}). A project needs it: closing an issue is how the issues that wait for it can start. ${R.isGitLab(t.repo)
        ? 'Check Connections → GitLab: approve a profile that uses the project so Box Turtle makes its tokens, then try again.'
        : "Accept the GitHub App's issue permission on GitHub, then try again."}`);
    }
    s.seenDelTrigger.run(t.id);
    s.on.run(0, Date.now(), t.id);
    PJ.reset(t.id);
    PJ.read(s.get.get(t.id), true).catch(() => {});   // the first read at once, in the background
    if (!quiet) {
      ev('workflow', `Turned on the project trigger ${label(s.get.get(t.id))} for ${wfName(t.workflow_id)}. Issues already in it count; tracking issues and issues opened by apps never run.${R.isGitLab(t.repo) ? ' Their order comes from each issue\'s "Blocked by:" line.' : ''}`);
    }
    return { ok: true };
  }

  // ---------- admission (#130) ----------
  // The facts readiness() reads, from the host's view of one issue (github_issue with blockers)
  const factsOf = (i) => ({ number: i.number, title: i.title, url: i.url, state: i.state, state_reason: i.state_reason || null,
    author: i.author, author_type: i.author_type, author_association: i.author_association,
    author_role: i.author_role || null, is_pr: !!i.is_pr,
    sub_issues: i.sub_issues || 0, blocked_by_total: i.blocked_by_total || 0, blocked_by: i.blocked_by === undefined ? [] : i.blocked_by,
    ...(i.blocked_by_error ? { blocked_by_error: i.blocked_by_error } : {}) });
  // Is this issue, as GitHub has it now, still in the project and ready? null when it is, or why not. The issue's own
  // run (queued, at the front) doesn't hold it.
  function verify(t, issue) {
    if (t.milestone ? issue.milestone !== t.milestone : !(issue.labels || []).some((l) => String(l).toLowerCase() === String(t.label).toLowerCase())) {
      return `issue #${issue.number} is no longer in the project (${t.milestone ? 'its milestone changed' : `the label "${t.label}" was removed`})`;
    }
    const it = PJ.readiness(t.repo, [factsOf(issue)], { held: held(t) }).items[0];
    if (!it) return `issue #${issue.number} is a pull request`;
    if (it.state === 'ready') return null;
    return `issue #${issue.number} is ${it.state === 'done' ? 'done' : it.state === 'closed' ? 'closed' : it.state.replace('_', ' ')}${it.reasons.length ? ` (${it.reasons.join('; ')})` : ''}`;
  }
  W.setProjectCheck((run, issue) => {
    const t = s.get.get(run.trigger_id);
    if (!t || !isProject(t)) return 'its project trigger was removed';
    if (!t.enabled) return 'its project trigger was turned off';
    const why = verify(t, issue);
    if (why) setTimeout(() => PJ.read(t, true).catch(() => {}), 0);   // the last read was wrong about it: read again now
    return why;
  });
  // Issues GitHub said weren't ready after all, not tried again until the project has been read again
  const notNow = new Map();   // trigger id -> Map(number -> last_ok of the read it was chosen from)
  const waitSaid = new Map();   // trigger id -> the last "can't queue" reason said in Activity
  // One project's turn: when none of its issues is in line or going, the lowest-numbered ready issue goes in line.
  async function admit(t) {
    const st = PJ.status(t);
    if (!st || !st.read || st.complete === false || !st.ready.length) return { none: true };
    const runs = runQ.ofTrigger.all(t.id);
    if (runs.some((r) => ACTIVE_RUN.includes(r.state))) return { busy: true };
    // A run skipped at the front because it wasn't ready: wait for a read newer than that skip
    const skippedAt = new Map();
    for (const r of runs) if ((r.note || '').startsWith(STALE_SKIP)) skippedAt.set(numOf(r.event_key), r.finished || 0);
    const nn = notNow.get(t.id) || new Map();
    for (const n of st.ready) {
      if ((skippedAt.get(n) || 0) >= (st.last_ok || 0)) continue;
      if (nn.has(n) && nn.get(n) >= (st.last_ok || 0)) continue;
      const out = await W.enqueueProject(t, n, (issue) => verify(t, issue));
      if (out.ok) { nn.delete(n); notNow.set(t.id, nn); waitSaid.delete(t.id); return { queued: n, run: out.run }; }
      if (out.busy) continue;   // another run has it: the next ready issue
      if (out.stale) { nn.set(n, st.last_ok || 0); notNow.set(t.id, nn); PJ.read(t, true).catch(() => {}); continue; }
      const why = out.full ? `${out.limit} automatic runs are already waiting in line` : out.wait;
      if (waitSaid.get(t.id) !== why) {
        waitSaid.set(t.id, why);
        ev('workflow', `The trigger ${label(t)} can't put issue #${n} in line yet: ${why}. It tries again in a moment.`, { level: out.full ? 'info' : 'attention', ref: `trigger:${t.id}` });
      }
      return { waiting: why };
    }
    return { none: true };
  }
  // The project's issue in line or going now, for the trigger's view
  function current(t) {
    const r = runQ.ofTrigger.all(t.id).filter((x) => ACTIVE_RUN.includes(x.state)).pop();
    return r ? { number: numOf(r.event_key), run: r.id, state: r.state } : null;
  }

  // #131: a person retries a held issue. It runs again when it is ready and the project's turn comes.
  function retry(id, number) {
    const t = s.get.get(id);
    if (!isProject(t)) throw new TriggerError('No such project trigger.', 404);
    const n = Number(number);
    if (!Number.isInteger(n) || n < 1) throw new TriggerError('Say which issue to retry: its number.');
    if (!held(t).some((h) => h.number === n)) throw new TriggerError(`Issue #${n} isn't held in this project, so there is nothing to retry.`, 409);
    PJ.retry(t.id, n);
    const nn = notNow.get(t.id); if (nn) nn.delete(n);
    waitSaid.delete(t.id);
    ev('workflow', `Retried issue #${n} of ${projectOf(t)}: it runs again when it is ready and nothing else of the project is in line.`, { ref: `trigger:${t.id}` });
    if (t.enabled) PJ.read(t, true).catch(() => {});
    return { ok: true };
  }
  // #131: a project's run ended (not skipped before it began). Say what happens to its issue; a merge reads the project
  // again soon, so its dependents start without waiting for the next full read.
  function projectRunEnded(run, state, merged) {
    const t = s.get.get(run.trigger_id);
    if (!isProject(t)) return;
    const n = numOf(run.event_key);
    if (merged) {
      ev('workflow', `Issue #${n} of ${projectOf(t)} is merged: Box Turtle closes it as completed, and issues waiting for it can start.`, { ref: `trigger:${t.id}` });
      if (t.enabled) setTimeout(() => { const f = s.get.get(t.id); if (f && f.enabled) PJ.read(f, true).catch(() => {}); }, 15000);
      return;
    }
    const h = held(t).find((x) => x.number === n);
    ev('workflow', `Issue #${n} of ${projectOf(t)} is held: ${h ? h.why : `its run ended (${state})`}. Nothing waiting for it starts until it is done.`,
      { level: 'attention', ref: `trigger:${t.id}` });
  }
  W.setProjectEnded(projectRunEnded);

  function disable(id, reason = null) {
    const t = s.get.get(id);
    if (!t) throw new TriggerError('No such trigger.', 404);
    if (!t.enabled) return { ok: true };
    s.off.run(reason, id);
    ev('workflow', reason ? `The trigger ${label(t)} for ${wfName(t.workflow_id)} turned itself off: ${reason}`
      : `Turned off the trigger ${label(t)} for ${wfName(t.workflow_id)}. Runs it already queued stay in line.`,
    { level: reason ? 'attention' : 'info', ref: `trigger:${id}` });
    dropUnusedPolls();
    return { ok: true };
  }

  function remove(id) {
    const t = s.get.get(id);
    if (!t) throw new TriggerError('No such trigger.', 404);
    s.del.run(id);
    s.seenDelTrigger.run(id);
    PJ.forget(id);
    dropUnusedPolls();
    ev('workflow', `Removed the trigger ${label(t)} from ${wfName(t.workflow_id)}`);
    return { ok: true };
  }
  function removeOfWorkflow(workflowId) {
    for (const t of s.ofWf.all(workflowId)) { s.del.run(t.id); s.seenDelTrigger.run(t.id); PJ.forget(t.id); }
    dropUnusedPolls();
  }
  function dismissMissed(id) {
    const t = s.get.get(id);
    if (!t) throw new TriggerError('No such trigger.', 404);
    s.missed.run(null, id);
    return { ok: true };
  }
  function dropUnusedPolls() {
    const used = new Set(s.enabled.all().map(pollKey));
    for (const p of s.pollAll.all()) if (!used.has(`${p.repo} ${p.what}`)) s.pollDel.run(p.repo, p.what);
  }

  // ---------- polling ----------
  // Why an item doesn't start a run for this trigger (null: it qualifies). Items at or before the baseline never count.
  function reject(t, x) {
    const i = x.issue || {};
    if (i.is_pr) return 'pull request';
    if (t.kind === 'label') {
      if (String(x.label || '').toLowerCase() !== t.label.toLowerCase()) return 'other label';
      if (x.actor_type !== 'User') return `the label was added by an app (${x.actor || 'unknown'}), not a person`;
      // #158: on GitLab Reporters and Guests can add labels; the person who added it must be a Developer or above
      if (R.isGitLab(t.repo) && x.actor_association !== 'MEMBER') return `the label was added by ${x.actor || 'someone'}, who ${memberWords(t.repo, x.actor_role)}`;
      return null;
    }
    if (i.author_type !== 'User') return `it was opened by an app (${i.author || 'unknown'}), not a person`;
    if (!TRUSTED_AUTHORS.includes(i.author_association)) return `${i.author || 'its author'} ${memberWords(t.repo, i.author_role)}`;
    return null;
  }
  const QUIET = new Set(['pull request', 'other label']);
  // A service's event: the trigger's type and version, and every filter it sets (text compared without case)
  function rejectSvc(t, x) {
    if (x.type !== t.type || x.version !== t.version) return 'other type';
    const meta = x.meta || {};
    for (const [k, v] of Object.entries(filtersOf(t))) {
      const m = meta[k];
      if (typeof v === 'string' ? String(m ?? '').toLowerCase() !== v.toLowerCase() : m !== v) return 'filter';
    }
    return null;
  }

  // Stop every trigger of a service (it was turned off or removed). Runs already queued are skipped when they reach
  // the front of the line.
  function stopSource(eid, why = 'off') {
    const reason = why === 'removed' ? `${extTitle(eid)} was removed from this computer` : `${extTitle(eid)} was turned off`;
    for (const t of s.ofSource.all(eid)) if (t.enabled) disable(t.id, reason);
  }

  let polling = false;
  async function tick() {
    if (polling) return;
    polling = true;
    try {
      s.seenPrune.run(Date.now() - KEEP_SEEN_MS);
      for (const t of s.all.all()) if (t.label_missing && Date.now() - (t.label_checked || 0) > LABEL_RECHECK_MS) await labelCheck(t.id);
      const on = s.enabled.all();
      const groups = new Map();
      let ext = null;
      if (on.some(isSvc)) { try { ext = await exts(true); } catch { ext = null; } }   // once a tick, only when a service trigger is on
      for (const t of on) {
        if (isSvc(t)) {
          if (ext) {   // when the host can't say, nothing turns off; the read below fails and retries
            const e = ext.find((x) => x.id === t.source);
            if (!e) { disable(t.id, `${t.source} was removed from this computer`); continue; }
            if (!e.enabled) { disable(t.id, `${e.title} was turned off`); continue; }
            const tr = (e.triggers || []).find((x) => x.type === t.type && x.version === t.version);
            if (!tr) { disable(t.id, `${e.title} no longer has this trigger (${t.type} version ${t.version})`); continue; }
            if (!svcReachable(t.workflow_id, t.source, tr.permission)) { disable(t.id, `none of the workflow's turtles has the permission it needs any more`); continue; }
          }
          const k = pollKey(t);
          if (!groups.has(k)) groups.set(k, []);
          groups.get(k).push(t);
          continue;
        }
        // The workflow changed so its turtles can't reach this repository any more: the trigger turns itself off
        let ok = false;
        try { ok = allowedRepos(t.workflow_id).includes(t.repo); } catch { ok = false; }
        if (!ok) { disable(t.id, `the workflow's turtles can no longer reach ${t.repo}`); continue; }
        if (isProject(t)) {   // its backlog, when a read is due (projects.js), then its next ready issue in line; never events
          await PJ.read(t);
          const fresh = s.get.get(t.id);
          if (fresh && fresh.enabled) { try { await admit(fresh); } catch (e) { console.log(`BT-MGMT: project ${t.id}: ${e.message}`); } }
          continue;
        }
        const k = `${t.repo} ${KINDS[t.kind]}`;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(t);
      }
      for (const [k, list] of groups) {
        const [repo, what] = k.split(' ');
        const p = s.pollGet.get(repo, what);
        if (!p || Date.now() < p.next_poll) continue;
        if (isSvc(list[0])) await pollSvc(p, list); else await pollOne(p, list);
      }
    } finally { polling = false; }
  }

  async function pollOne(p, list) {
    let r;
    const labels = R.isGitLab(p.repo) && p.what === 'labels' ? [...new Set(list.map((t) => t.label).filter(Boolean))] : null;
    try { r = await sup({ op: opFor('poll', p.repo), repo: p.repo, what: p.what, etag: p.etag, since_id: p.since_id, since_time: p.since_time, ...(labels ? { labels } : {}) }, 120000); }
    catch (e) { r = { ok: false, status: 'error', error: String(e.message || e) }; }
    const now = Date.now();
    const recovered = () => {
      if (p.status && p.status !== 'ok' && !s.pollAll.all().some((o) => o.repo === p.repo && o.what !== p.what && o.status === 'ok' && o.last_ok > now - 5000)) {
        ev('connection', `Triggers on ${p.repo} can read ${prov(p.repo)} again`);
      }
    };
    if (r.ok && r.status === 'unchanged') { s.pollOk.run(p.etag, p.since_id, p.since_time, now + POLL_MS, now, p.repo, p.what); recovered(); return; }
    if (!r.ok || r.status !== 'ok') {
      const status = r.status || 'error', n = (p.failures || 0) + 1;
      const wait = status === 'rate' && r.reset_at ? Math.max(r.reset_at * 1000 - now + 5000, POLL_MS)
        : status === 'auth' ? AUTH_RETRY_MS : BACKOFF_MS[Math.min(n - 1, BACKOFF_MS.length - 1)];
      s.pollFail.run(now + wait, n, status, String(r.error || status).slice(0, 300), p.repo, p.what);
      // One message per repository (it's polled for labels and for new issues), only when its state changes
      const sibling = s.pollAll.all().some((o) => o.repo === p.repo && o.what !== p.what && o.status === status);
      if (p.status !== status && !sibling) {
        const why = String(r.error || status).replace(/[.?!]+$/, '');
        const words = status === 'auth' ? `Box Turtle can't read ${p.repo} on ${prov(p.repo)}: ${why}. Triggers on it wait until that's fixed (checked every 15 minutes).`
          : status === 'rate' ? `${prov(p.repo)}'s rate limit was reached; triggers on ${p.repo} wait until ${new Date(r.reset_at * 1000).toISOString().slice(11, 16)} UTC.`
          : `Couldn't check ${p.repo} on ${prov(p.repo)} (${why}); trying again in ${Math.round(wait / 60000)} min.`;
        ev('connection', words, { level: status === 'auth' ? 'attention' : 'info' });
      }
      return;
    }
    recovered();
    // Oldest first, so the line keeps GitHub's order
    for (const x of [...(r.items || [])].reverse()) {
      for (const t of list) {
        const fresh = s.get.get(t.id);
        if (!fresh || !fresh.enabled || x.key <= (fresh.baseline || 0) || s.seenGet.get(t.id, x.key)) continue;
        s.seenAdd.run(t.id, x.key, now);
        const why = reject(fresh, x);
        if (why) {
          if (!QUIET.has(why)) ev('workflow', `${wfName(fresh.workflow_id)} didn't start for issue #${x.issue.number} on ${fresh.repo}: ${why}`);
          continue;
        }
        const out = W.enqueueAuto(fresh, x);
        if (out.full) disable(fresh.id, `${out.limit} automatic runs are already waiting in line`);
      }
    }
    if (!r.complete) {
      for (const t of list) s.missed.run(now, t.id);
      ev('workflow', `Triggers on ${p.repo} may have missed ${prov(p.repo)} events: more happened since the last check than Box Turtle reads at once. Check the repository's recent issues.`, { level: 'attention', ref: list[0] ? `trigger:${list[0].id}` : null });
    }
    s.pollOk.run(r.etag || null, Math.max(r.top || 0, p.since_id || 0), r.top_time || p.since_time, now + POLL_MS, now, p.repo, p.what);
  }

  // A service's events since the cursor, a page at a time. Each call acknowledges what was stored before it, so a
  // restart on either side resumes from the cursor; the seen set keeps an event from counting twice.
  async function pollSvc(p, list) {
    const eid = p.repo, title = extTitle(eid);
    let cursor = p.since_id || 0, missed = false;
    for (let page = 0; page < SVC_PAGES; page++) {
      let r;
      try { r = await sup({ op: 'ext_events', id: eid, after: cursor, ack: cursor }, 60000); }
      catch (e) { r = { ok: false, status: 'error', error: String(e.message || e) }; }
      const now = Date.now();
      if (!r.ok) {
        if (r.status === 'disabled') { stopSource(eid, 'off'); return; }
        const n = (p.failures || 0) + 1, wait = BACKOFF_MS[Math.min(n - 1, BACKOFF_MS.length - 1)];
        s.pollFail.run(now + wait, n, 'error', String(r.error || 'error').slice(0, 300), p.repo, p.what);
        if (p.status !== 'error') ev('connection', `Couldn't read ${title}'s events (${String(r.error || 'no answer').replace(/[.?!]+$/, '')}); trying again in ${Math.round(wait / 60000)} min.`);
        return;
      }
      if (p.status && p.status !== 'ok' && page === 0) ev('connection', `Triggers can read ${title}'s events again`);
      if (r.missed) missed = true;
      for (const x of r.events || []) {
        for (const t of list) {
          const fresh = s.get.get(t.id);
          if (!fresh || !fresh.enabled || x.event_id <= (fresh.baseline || 0) || s.seenGet.get(t.id, x.event_id)) continue;
          s.seenAdd.run(t.id, x.event_id, now);
          if (rejectSvc(fresh, x)) continue;
          const out = W.enqueueAuto(fresh, { event: x, title: fresh.label || x.type, source_title: title });
          if (out.full) disable(fresh.id, `${out.limit} automatic runs are already waiting in line`);
        }
      }
      cursor = Math.max(cursor, r.last || 0);
      s.pollOk.run(null, cursor, null, now + SVC_POLL_MS, now, p.repo, p.what);
      p = { ...p, status: 'ok', failures: 0 };
      if (!r.more) break;
    }
    if (missed) {
      const now = Date.now();
      for (const t of list) s.missed.run(now, t.id);
      ev('workflow', `Triggers on ${title} may have missed events: it dropped some before Box Turtle read them.`, { level: 'attention', ref: list[0] ? `trigger:${list[0].id}` : null });
    }
  }

  // ---------- backup (ADR 0025, 0030): settings only; a restored trigger comes back turned off ----------
  // A service trigger keeps its source, type, version, filters and goal; never its cursor, events or the replay choice
  const docOf = (workflowId) => s.ofWf.all(workflowId).map((t) => (isSvc(t)
    ? { id: t.id, source: t.source, type: t.type, version: t.version, filters: filtersOf(t), label: t.label, goal: t.goal }
    : { id: t.id, repo: t.repo, kind: t.kind, label: t.label, goal: t.goal, ...(t.milestone ? { milestone: t.milestone } : {}) }));
  // The shape of a backup's trigger list, checked before anything is applied (null: an older backup without triggers)
  function parseDoc(list, where) {
    if (list === undefined) return null;
    if (!Array.isArray(list) || list.length > MAX_PER_WORKFLOW) throw new TriggerError(`${where}: triggers must be a list of at most ${MAX_PER_WORKFLOW}.`);
    return list.map((x, i) => {
      if (x && typeof x === 'object' && x.source != null && x.source !== 'github') {
        if (!/^g-[0-9a-f]{8}$/.test(String(x.id || '')) || !EXT_RE.test(String(x.source)) || typeof x.type !== 'string' || !String(x.type).startsWith(x.source + '.')
          || !Number.isInteger(x.version) || x.version < 1 || typeof x.goal !== 'string' || (x.label != null && typeof x.label !== 'string')
          || !x.filters || typeof x.filters !== 'object' || Array.isArray(x.filters)) throw new TriggerError(`${where}: trigger ${i + 1} is invalid.`);
        return { id: x.id, source: x.source, type: x.type, version: x.version, filters: x.filters, label: x.label == null ? null : x.label, goal: x.goal };
      }
      if (!x || typeof x !== 'object' || !/^g-[0-9a-f]{8}$/.test(String(x.id || '')) || !(KINDS[x.kind] || x.kind === PROJECT) || !R.valid(String(x.repo || ''))
        || typeof x.goal !== 'string' || (x.label != null && typeof x.label !== 'string')
        || (x.milestone != null && (!Number.isInteger(x.milestone) || x.milestone < 1 || x.milestone > MILESTONE_MAX))) throw new TriggerError(`${where}: trigger ${i + 1} is invalid.`);
      return { id: x.id, repo: x.repo, kind: x.kind, label: x.label == null ? null : x.label, goal: x.goal, ...(x.milestone != null ? { milestone: x.milestone } : {}) };
    });
  }
  // Replace a workflow's triggers with a backup's (the caller holds the transaction). Same as here: left as it is.
  function restoreFor(workflowId, list) {
    const out = { added: 0, changed: 0, removed: 0 };
    const keep = new Set();
    for (const x of list) {
      if (x.source != null && x.source !== 'github') {   // checked fully when it is turned on again
        if (!x.goal.trim() || x.goal.length > GOAL_MAX) throw new TriggerError(`Goal: 1 to ${GOAL_MAX.toLocaleString('en')} characters.`);
        let id = x.id, local = s.get.get(id);
        if (local && local.workflow_id !== workflowId) { id = rid(); local = null; }
        keep.add(id);
        const f = JSON.stringify(x.filters), lab = String(x.label || x.type).slice(0, 80);
        if (local && isSvc(local) && local.source === x.source && local.type === x.type && local.version === x.version && local.filters === f && local.goal === x.goal) continue;
        if (local) { s.del.run(id); s.seenDelTrigger.run(id); out.changed++; } else out.added++;
        s.insertSvc.run(id, workflowId, x.source, lab, x.goal.trim(), Date.now(), Date.now(), x.source, x.type, x.version, f, 0);
        continue;
      }
      const c = check(x, workflowId);
      let id = x.id, local = s.get.get(id);
      if (local && local.workflow_id !== workflowId) { id = rid(); local = null; }   // that id belongs to another workflow here
      keep.add(id);
      if (local && local.repo === c.repo && local.kind === c.kind && (local.label || null) === c.label && (local.milestone || null) === (c.milestone || null) && local.goal === c.goal) continue;
      conflicts(c, local ? id : null);   // ADR 0043: one project per repository, one meaning per label
      if (local) { s.update.run(c.repo, c.kind, c.label, c.goal, Date.now(), id); s.off.run(null, id); s.seenDelTrigger.run(id); out.changed++; }
      else { s.insert.run(id, workflowId, c.repo, c.kind, c.label, c.goal, Date.now(), Date.now()); out.added++; }
      s.setMilestone.run(c.milestone, null, id);
      if (c.kind === PROJECT) s.setUpdates.run(1, id);
    }
    for (const t of s.ofWf.all(workflowId)) if (!keep.has(t.id)) { s.del.run(t.id); s.seenDelTrigger.run(t.id); out.removed++; }
    if (s.all.all().length > MAX_TRIGGERS) throw new TriggerError(`Box Turtle has at most ${MAX_TRIGGERS} triggers.`);
    dropUnusedPolls();
    return out;
  }

  // ---------- views ----------
  function view(t) {
    const p = t.enabled && !isProject(t) ? s.pollGet.get(t.repo, isSvc(t) ? 'events' : KINDS[t.kind]) : null;
    const pj = t.enabled && isProject(t) ? PJ.status(t) || { status: 'starting', read: false, counts: null, ready: [] } : null;
    const svc = isSvc(t) ? { source: t.source, source_title: extTitle(t.source), type: t.type, version: t.version, filters: filtersOf(t), replay: !!t.replay }
      : { source: 'github' };
    return { ...svc, id: t.id, workflow_id: t.workflow_id, repo: t.repo, kind: t.kind, label: t.label, goal: t.goal, enabled: !!t.enabled,
      enabled_at: t.enabled_at, missed_at: t.missed_at, off_reason: t.off_reason,
      issue_updates: isSvc(t) ? false : t.issue_updates !== 0, label_missing: !isSvc(t) && (t.kind === 'label' || t.kind === PROJECT) && !!t.label_missing,
      ...(isProject(t) ? { milestone: t.milestone || null, milestone_title: t.milestone_title || null } : {}),
      steps_without_repo: isSvc(t) ? [] : stepsWithout(t.workflow_id, t.repo),
      health: !t.enabled ? 'off' : pj ? (pj.status === 'ok' && pj.complete === false ? 'incomplete' : pj.status || 'starting') : !p ? 'starting' : p.status || 'ok',
      health_note: pj ? pj.note : p ? p.note : null,
      last_ok: pj ? pj.last_ok : p ? p.last_ok : null, next_poll: pj ? pj.next_read : p ? p.next_poll : null,
      ...(pj ? { project: { counts: pj.counts, ready: pj.ready, read: pj.read, current: current(t) } } : {}) };
  }
  const ofWorkflow = (workflowId) => s.ofWf.all(workflowId).map(view);
  const all = () => s.all.all().map((t) => ({ ...view(t), workflow_name: wfName(t.workflow_id) }));
  const get = (id) => s.get.get(id);
  // A project's issues and what is ready (#129), from the last good read. Read only: nothing is queued here.
  function project(id) {
    const t = s.get.get(id);
    if (!isProject(t)) throw new TriggerError('No such project trigger.', 404);
    return { id, workflow_id: t.workflow_id, repo: t.repo, enabled: !!t.enabled, current: current(t),
      ...(PJ.status(t) || { status: t.enabled ? 'starting' : 'off', read: false, items: [], ready: [], counts: null }) };
  }

  return { TriggerError, create, update, enable, disable, remove, removeOfWorkflow, dismissMissed, allowedRepos, stepsWithout, ofWorkflow, all, get, tick,
    sources, stopSource, svcReachable,
    docOf, parseDoc, restoreFor, project, PJ, admit, held, retry,
    reject, KINDS, PROJECT, POLL_MS };
};
