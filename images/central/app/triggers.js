// Workflow triggers (#25, dev ADR 0030): a GitHub event starts a workflow run.
//
// - A trigger belongs to one workflow: a repository, a kind ("label": an issue gets a label; "issue": a new issue),
//   a goal and On/Off. Its repository must be one the workflow's turtles may already reach (it never widens access).
// - The host polls GitHub once a minute per repository (read-only token, ETags; the token never leaves the host).
// - Turning a trigger on records a baseline: nothing from before it ever starts a run. Each event counts once.
// - Only people start runs: labels added by apps (bots) are ignored; new issues count only from the owner, members
//   and collaborators of the repository.
// - A qualifying event queues an automatic run (workflows.js): one at a time, first in, first out.
'use strict';
const crypto = require('node:crypto');

const POLL_MS = 60 * 1000;                       // GitHub caches these lists for 60 s (spike, 2026-12-14)
const BACKOFF_MS = [60, 120, 300, 900].map((s) => s * 1000);
const AUTH_RETRY_MS = 15 * 60 * 1000;            // retried, so polling recovers once access is fixed
const KEEP_SEEN_MS = 30 * 24 * 3600 * 1000;
const MAX_PER_WORKFLOW = 5;
const MAX_TRIGGERS = 20;
const GOAL_MAX = 4000;
const KINDS = { label: 'labels', issue: 'issues' };   // trigger kind -> what the host polls
const TRUSTED_AUTHORS = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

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
  const s = {
    all: db.prepare('SELECT * FROM wf_triggers ORDER BY created'),
    ofWf: db.prepare('SELECT * FROM wf_triggers WHERE workflow_id = ? ORDER BY created'),
    get: db.prepare('SELECT * FROM wf_triggers WHERE id = ?'),
    enabled: db.prepare('SELECT * FROM wf_triggers WHERE enabled = 1 ORDER BY created'),
    insert: db.prepare(`INSERT INTO wf_triggers (id, workflow_id, repo, kind, label, goal, enabled, created, updated)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`),
    update: db.prepare('UPDATE wf_triggers SET repo = ?, kind = ?, label = ?, goal = ?, updated = ? WHERE id = ?'),
    on: db.prepare('UPDATE wf_triggers SET enabled = 1, baseline = ?, enabled_at = ?, missed_at = NULL, off_reason = NULL WHERE id = ?'),
    off: db.prepare('UPDATE wf_triggers SET enabled = 0, off_reason = ? WHERE id = ?'),
    missed: db.prepare('UPDATE wf_triggers SET missed_at = ? WHERE id = ?'),
    del: db.prepare('DELETE FROM wf_triggers WHERE id = ?'),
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
  };

  class TriggerError extends T.TurtleError {}
  const rid = () => 'g-' + crypto.randomBytes(4).toString('hex');
  const label = (t) => (t.kind === 'label' ? `label "${t.label}" on ${t.repo}` : `new issue on ${t.repo}`);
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
    const b = (q.metaGet.get('backup_repo') || {}).value;
    if (b) for (const r of [...out]) if (r.toLowerCase() === b.toLowerCase()) out.delete(r);
    return [...out].sort();
  }

  function check(b, workflowId) {
    W.get(workflowId);   // 404 if it's gone
    const repo = String(b.repo || '').trim();
    if (!REPO_RE.test(repo)) throw new TriggerError('Choose a repository.');
    const allowed = allowedRepos(workflowId);
    if (!allowed.includes(repo)) {
      throw new TriggerError(allowed.length
        ? `${repo} isn't a repository this workflow's turtles can reach (${allowed.join(', ')}). A trigger can't widen access.`
        : "This workflow's turtles can't reach any GitHub repository. Give a turtle's profile a repository first.");
    }
    const kind = String(b.kind || '');
    if (!KINDS[kind]) throw new TriggerError('Choose what starts the run: a label added to an issue, or a new issue.');
    let lab = null;
    if (kind === 'label') {
      lab = String(b.label || '').trim();
      if (!lab || lab.length > 50 || /[\r\n,]/.test(lab)) throw new TriggerError('Label: 1 to 50 characters, no commas.');
    }
    const goal = String(b.goal || '').trim();
    if (!goal || goal.length > GOAL_MAX) throw new TriggerError(`Goal: 1 to ${GOAL_MAX.toLocaleString('en')} characters. The issue is added to it.`);
    return { repo, kind, label: lab, goal };
  }

  function create(workflowId, b) {
    const c = check(b, workflowId);
    if (s.ofWf.all(workflowId).length >= MAX_PER_WORKFLOW) throw new TriggerError(`A workflow has at most ${MAX_PER_WORKFLOW} triggers.`);
    if (s.all.all().length >= MAX_TRIGGERS) throw new TriggerError(`Box Turtle has at most ${MAX_TRIGGERS} triggers.`);
    const id = rid(), now = Date.now();
    s.insert.run(id, workflowId, c.repo, c.kind, c.label, c.goal, now, now);
    ev('workflow', `Added a trigger to ${wfName(workflowId)}: ${label(c)} (off until you turn it on)`);
    return id;
  }

  async function update(id, b) {
    const t = s.get.get(id);
    if (!t) throw new TriggerError('No such trigger.', 404);
    const c = check(b, t.workflow_id);
    const watchChanged = c.repo !== t.repo || c.kind !== t.kind || c.label !== t.label;
    s.update.run(c.repo, c.kind, c.label, c.goal, Date.now(), id);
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
    check(t, t.workflow_id);   // still allowed?
    const what = KINDS[t.kind];
    const r = await sup({ op: 'github_poll', repo: t.repo, what }, 60000);
    if (!r.ok || r.status !== 'ok') {
      throw new TriggerError(`Couldn't read ${t.repo} on GitHub: ${r.error || r.status}${r.status === 'auth' ? '' : '. Try again in a minute.'}`, 502);
    }
    const now = Date.now();
    s.seenDelTrigger.run(id);
    s.on.run(r.top || 0, now, id);
    s.pollInsert.run(t.repo, what, r.top || 0, r.top_time || Math.floor(now / 1000), now + POLL_MS, now);
    if (!quiet) ev('workflow', `Turned on the trigger ${label(t)} for ${wfName(t.workflow_id)}. Only what happens from now on starts a run.`);
    return { ok: true };
  }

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
    dropUnusedPolls();
    ev('workflow', `Removed the trigger ${label(t)} from ${wfName(t.workflow_id)}`);
    return { ok: true };
  }
  function removeOfWorkflow(workflowId) {
    for (const t of s.ofWf.all(workflowId)) { s.del.run(t.id); s.seenDelTrigger.run(t.id); }
    dropUnusedPolls();
  }
  function dismissMissed(id) {
    const t = s.get.get(id);
    if (!t) throw new TriggerError('No such trigger.', 404);
    s.missed.run(null, id);
    return { ok: true };
  }
  function dropUnusedPolls() {
    const used = new Set(s.enabled.all().map((t) => `${t.repo} ${KINDS[t.kind]}`));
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
      return null;
    }
    if (i.author_type !== 'User') return `it was opened by an app (${i.author || 'unknown'}), not a person`;
    if (!TRUSTED_AUTHORS.includes(i.author_association)) return `${i.author || 'its author'} isn't the owner, a member or a collaborator of ${t.repo}`;
    return null;
  }
  const QUIET = new Set(['pull request', 'other label']);

  let polling = false;
  async function tick() {
    if (polling) return;
    polling = true;
    try {
      s.seenPrune.run(Date.now() - KEEP_SEEN_MS);
      const on = s.enabled.all();
      const groups = new Map();
      for (const t of on) {
        // The workflow changed so its turtles can't reach this repository any more: the trigger turns itself off
        let ok = false;
        try { ok = allowedRepos(t.workflow_id).includes(t.repo); } catch { ok = false; }
        if (!ok) { disable(t.id, `the workflow's turtles can no longer reach ${t.repo}`); continue; }
        const k = `${t.repo} ${KINDS[t.kind]}`;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(t);
      }
      for (const [k, list] of groups) {
        const [repo, what] = k.split(' ');
        const p = s.pollGet.get(repo, what);
        if (!p || Date.now() < p.next_poll) continue;
        await pollOne(p, list);
      }
    } finally { polling = false; }
  }

  async function pollOne(p, list) {
    let r;
    try { r = await sup({ op: 'github_poll', repo: p.repo, what: p.what, etag: p.etag, since_id: p.since_id, since_time: p.since_time }, 120000); }
    catch (e) { r = { ok: false, status: 'error', error: String(e.message || e) }; }
    const now = Date.now();
    const recovered = () => {
      if (p.status && p.status !== 'ok' && !s.pollAll.all().some((o) => o.repo === p.repo && o.what !== p.what && o.status === 'ok' && o.last_ok > now - 5000)) {
        ev('connection', `Triggers on ${p.repo} can read GitHub again`);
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
        const words = status === 'auth' ? `Box Turtle can't read ${p.repo} on GitHub: ${why}. Triggers on it wait until that's fixed (checked every 15 minutes).`
          : status === 'rate' ? `GitHub's rate limit was reached; triggers on ${p.repo} wait until ${new Date(r.reset_at * 1000).toISOString().slice(11, 16)} UTC.`
          : `Couldn't check ${p.repo} on GitHub (${why}); trying again in ${Math.round(wait / 60000)} min.`;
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
      ev('workflow', `Triggers on ${p.repo} may have missed GitHub events: more happened since the last check than Box Turtle reads at once. Check the repository's recent issues.`, { level: 'attention', ref: list[0] ? `trigger:${list[0].id}` : null });
    }
    s.pollOk.run(r.etag || null, Math.max(r.top || 0, p.since_id || 0), r.top_time || p.since_time, now + POLL_MS, now, p.repo, p.what);
  }

  // ---------- backup (ADR 0025, 0030): settings only; a restored trigger comes back turned off ----------
  const docOf = (workflowId) => s.ofWf.all(workflowId).map((t) => ({ id: t.id, repo: t.repo, kind: t.kind, label: t.label, goal: t.goal }));
  // The shape of a backup's trigger list, checked before anything is applied (null: an older backup without triggers)
  function parseDoc(list, where) {
    if (list === undefined) return null;
    if (!Array.isArray(list) || list.length > MAX_PER_WORKFLOW) throw new TriggerError(`${where}: triggers must be a list of at most ${MAX_PER_WORKFLOW}.`);
    return list.map((x, i) => {
      if (!x || typeof x !== 'object' || !/^g-[0-9a-f]{8}$/.test(String(x.id || '')) || !KINDS[x.kind] || !REPO_RE.test(String(x.repo || ''))
        || typeof x.goal !== 'string' || (x.label != null && typeof x.label !== 'string')) throw new TriggerError(`${where}: trigger ${i + 1} is invalid.`);
      return { id: x.id, repo: x.repo, kind: x.kind, label: x.label == null ? null : x.label, goal: x.goal };
    });
  }
  // Replace a workflow's triggers with a backup's (the caller holds the transaction). Same as here: left as it is.
  function restoreFor(workflowId, list) {
    const out = { added: 0, changed: 0, removed: 0 };
    const keep = new Set();
    for (const x of list) {
      const c = check(x, workflowId);
      let id = x.id, local = s.get.get(id);
      if (local && local.workflow_id !== workflowId) { id = rid(); local = null; }   // that id belongs to another workflow here
      keep.add(id);
      if (local && local.repo === c.repo && local.kind === c.kind && (local.label || null) === c.label && local.goal === c.goal) continue;
      if (local) { s.update.run(c.repo, c.kind, c.label, c.goal, Date.now(), id); s.off.run(null, id); s.seenDelTrigger.run(id); out.changed++; }
      else { s.insert.run(id, workflowId, c.repo, c.kind, c.label, c.goal, Date.now(), Date.now()); out.added++; }
    }
    for (const t of s.ofWf.all(workflowId)) if (!keep.has(t.id)) { s.del.run(t.id); s.seenDelTrigger.run(t.id); out.removed++; }
    if (s.all.all().length > MAX_TRIGGERS) throw new TriggerError(`Box Turtle has at most ${MAX_TRIGGERS} triggers.`);
    dropUnusedPolls();
    return out;
  }

  // ---------- views ----------
  function view(t) {
    const p = t.enabled ? s.pollGet.get(t.repo, KINDS[t.kind]) : null;
    return { id: t.id, workflow_id: t.workflow_id, repo: t.repo, kind: t.kind, label: t.label, goal: t.goal, enabled: !!t.enabled,
      enabled_at: t.enabled_at, missed_at: t.missed_at, off_reason: t.off_reason,
      health: !t.enabled ? 'off' : !p ? 'starting' : p.status || 'ok', health_note: p ? p.note : null,
      last_ok: p ? p.last_ok : null, next_poll: p ? p.next_poll : null };
  }
  const ofWorkflow = (workflowId) => s.ofWf.all(workflowId).map(view);
  const all = () => s.all.all().map((t) => ({ ...view(t), workflow_name: wfName(t.workflow_id) }));
  const get = (id) => s.get.get(id);

  return { TriggerError, create, update, enable, disable, remove, removeOfWorkflow, dismissMissed, allowedRepos, ofWorkflow, all, get, tick,
    docOf, parseDoc, restoreFor,
    reject, KINDS, POLL_MS };
};
