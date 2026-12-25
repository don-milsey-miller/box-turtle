// Project triggers' backlog (#127, dev ADR 0043; this part #129): read a project's issues and what blocks them from
// GitHub, and say which are ready, with reasons. It never queues anything: admission (#130) reads readiness().
//
// - The host reads the scope's issues and each open issue's blockers (op github_project_read, read only, the token
//   stays on the host). Here only facts are kept: the last complete read, per project trigger.
// - Ready: open, opened by a person who is the owner, a member or a collaborator, not a tracking issue (no sub-issues),
//   not held, and every blocker closed as completed. A blocker that is open, closed as not planned, in another
//   repository, unreadable, itself, or in a cycle blocks it, with a reason. GitHub's own count of open blockers is
//   never used (it treats a blocker closed as not planned as done).
// - A read that fails never empties the backlog: the last read stands and the trigger shows the failure. A read that
//   couldn't see the whole scope (over 1,000 issues) makes nothing ready.
// - Read every minute with ETags (an unchanged backlog costs free 304s), and in full every 15 minutes, because a
//   blocker outside the scope can change without changing the scope's list.
'use strict';

const READ_MS = 60 * 1000;
const FULL_MS = 15 * 60 * 1000;
const BACKOFF_MS = [60, 120, 300, 900].map((s) => s * 1000);
const AUTH_RETRY_MS = 15 * 60 * 1000;
const TRUSTED_AUTHORS = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const R = require('./repoid.js');
const prov = (repo) => (R.isGitLab(repo) ? 'GitLab' : 'GitHub');
// How a closed issue ended (#158: GitLab has no close reason, so closed counts as completed unless it was moved or
// marked a duplicate)
const closedHow = (reason) => (reason === 'moved' ? 'moved to another project' : reason === 'duplicate' ? 'marked a duplicate'
  : `closed as ${String(reason || 'not planned').replace(/_/g, ' ')}`);
const STATES = ['ready', 'blocked', 'unknown', 'held', 'tracking', 'not_eligible', 'done', 'closed'];

// What each issue of a read is, and the ready ones in order (lowest number first). Pure: the same read gives the same
// answer. held: issues a person must retry, as numbers or { number, why, run } (#131). complete false: nothing is ready.
function readiness(repo, issues, { held = [], complete = true } = {}) {
  const lc = String(repo).toLowerCase();
  const heldMap = new Map((held || []).map((h) => (typeof h === 'number' ? [h, {}] : [h.number, h])));
  const list = (issues || []).filter((i) => i && Number.isInteger(i.number) && !i.is_pr).sort((a, b) => a.number - b.number);
  const byNum = new Map(list.map((i) => [i.number, i]));
  const sameRepo = (b) => !!b.repo && b.repo.toLowerCase() === lc;
  // Cycles among open issues of this repository (GitHub refuses them, but a read is checked, not trusted)
  const edges = (n) => {
    const i = byNum.get(n);
    return i && i.state === 'open' && Array.isArray(i.blocked_by) ? i.blocked_by.filter((b) => sameRepo(b) && b.state === 'open' && byNum.has(b.number)).map((b) => b.number) : [];
  };
  const inCycle = new Set();
  const color = new Map();
  const stack = [];
  const visit = (n) => {
    color.set(n, 1); stack.push(n);
    for (const m of edges(n)) {
      if (color.get(m) === 1) { for (let k = stack.lastIndexOf(m); k < stack.length; k++) inCycle.add(stack[k]); }
      else if (!color.get(m)) visit(m);
    }
    stack.pop(); color.set(n, 2);
  };
  for (const i of list) if (!color.get(i.number)) visit(i.number);

  const items = list.map((i) => {
    const it = { repo, number: i.number, title: i.title || '', url: i.url || null, state: 'ready', reasons: [], blockers: [] };
    const set = (state, reason) => { it.state = state; if (reason) it.reasons.push(reason); return it; };
    if (i.state !== 'open') return set(i.state_reason === 'completed' ? 'done' : 'closed', i.state_reason === 'completed' ? null : closedHow(i.state_reason));
    if (i.author_type !== 'User') return set('not_eligible', `opened by an app (${i.author || 'unknown'}), not a person`);
    if (!TRUSTED_AUTHORS.includes(i.author_association)) {
      return set('not_eligible', `${i.author || 'its author'} ${R.isGitLab(repo) ? (i.author_role ? `is a ${i.author_role} on ${R.label(repo)}; only Developer or above start runs` : `isn't a member of ${R.label(repo)} with at least the Developer role`) : `isn't the owner, a member or a collaborator of ${repo}`}`);
    }
    if (i.sub_issues > 0) return set('tracking', `a tracking issue (${i.sub_issues} sub-issue${i.sub_issues === 1 ? '' : 's'})`);
    if (heldMap.has(i.number)) {
      const h = heldMap.get(i.number);
      if (h.run) it.run = h.run;
      return set('held', h.why || 'its last run ended without a merge: retry it to run it again');
    }
    if (!Array.isArray(i.blocked_by)) return set('unknown', `couldn't read what blocks it (${i.blocked_by_error || 'no answer'})`);
    for (const b of i.blocked_by) {
      const ref = sameRepo(b) ? `#${b.number}` : `${b.repo || 'another repository'}#${b.number}`;
      const bl = { repo: b.repo || null, number: b.number, state: b.state, state_reason: b.state_reason || null, done: false };
      it.blockers.push(bl);
      if (!sameRepo(b)) it.reasons.push(`blocked by ${ref}, outside this project's repository (Box Turtle only reads ${repo})`);
      else if (b.number === i.number) it.reasons.push('marked as blocked by itself');
      else if (b.state === 'missing') it.reasons.push(`${ref} doesn't exist`);   // #158: a Blocked by line names no such issue
      else if (b.state === 'open') it.reasons.push(`waiting for ${ref}`);
      else if (b.state_reason !== 'completed') it.reasons.push(`${ref} was ${closedHow(b.state_reason)}, not completed`);
      else bl.done = true;
    }
    const hidden = (i.blocked_by_total || 0) - i.blocked_by.length;
    if (hidden > 0) it.reasons.push(`${hidden} blocker${hidden === 1 ? '' : 's'} Box Turtle can't read`);
    if (inCycle.has(i.number)) it.reasons.push('part of a dependency cycle');
    if (it.reasons.length) return set('blocked');
    if (!complete) return set('unknown', "the project has more issues than one read covers (1,000), so nothing in it starts");
    return it;
  });
  const counts = Object.fromEntries(STATES.map((s) => [s, items.filter((x) => x.state === s).length]));
  return { items, ready: items.filter((x) => x.state === 'ready').map((x) => x.number), counts };
}

module.exports = function projects({ db, sup, ev = () => {}, held = () => [] }) {
  db.exec(`CREATE TABLE IF NOT EXISTS wf_project_reads (trigger_id TEXT PRIMARY KEY, etags TEXT, issues TEXT, complete INTEGER,
    status TEXT, note TEXT, failures INTEGER DEFAULT 0, next_read INTEGER DEFAULT 0, last_full INTEGER DEFAULT 0, last_ok INTEGER,
    last_change INTEGER, reset_at INTEGER)`);
  // #131: when a person retried a held issue. A run that ended before this doesn't hold the issue any more.
  db.exec('CREATE TABLE IF NOT EXISTS wf_project_retries (trigger_id TEXT, number INTEGER, at INTEGER, PRIMARY KEY (trigger_id, number))');
  const s = {
    get: db.prepare('SELECT * FROM wf_project_reads WHERE trigger_id = ?'),
    start: db.prepare("INSERT INTO wf_project_reads (trigger_id, status, next_read) VALUES (?, 'starting', 0) ON CONFLICT (trigger_id) DO NOTHING"),
    ok: db.prepare(`UPDATE wf_project_reads SET etags = ?, issues = ?, complete = ?, status = 'ok', note = NULL, failures = 0, next_read = ?,
      last_full = ?, last_ok = ?, last_change = ?, reset_at = NULL WHERE trigger_id = ?`),
    same: db.prepare("UPDATE wf_project_reads SET etags = ?, status = 'ok', note = NULL, failures = 0, next_read = ?, last_ok = ?, reset_at = NULL WHERE trigger_id = ?"),
    fail: db.prepare('UPDATE wf_project_reads SET status = ?, note = ?, failures = ?, next_read = ?, reset_at = ? WHERE trigger_id = ?'),
    del: db.prepare('DELETE FROM wf_project_reads WHERE trigger_id = ?'),
    retries: db.prepare('SELECT number, at FROM wf_project_retries WHERE trigger_id = ?'),
    retry: db.prepare('INSERT INTO wf_project_retries (trigger_id, number, at) VALUES (?, ?, ?) ON CONFLICT (trigger_id, number) DO UPDATE SET at = excluded.at'),
    delRetries: db.prepare('DELETE FROM wf_project_retries WHERE trigger_id = ?'),
  };
  const json = (x, d) => { try { return JSON.parse(x) ?? d; } catch { return d; } };
  const name = (t) => (t.milestone ? `milestone ${t.milestone_title ? `"${t.milestone_title}"` : `#${t.milestone}`}` : `label "${t.label}"`) + ` on ${t.repo}`;

  // Turning a project on (or changing its scope) starts from nothing: the first read is a full one
  function reset(id) { s.del.run(id); s.start.run(id); }
  function forget(id) { s.del.run(id); s.delRetries.run(id); }
  const retries = (id) => new Map(s.retries.all(id).map((x) => [x.number, x.at]));
  function retry(id, number) { const at = Date.now(); s.retry.run(id, number, at); return at; }

  // One read of a project, when it is due (or now, with force). Never throws; the outcome is stored.
  const reading = new Set();   // one read of a project at a time (turning it on reads at once, beside the tick)
  async function read(t, force = false) {
    if (reading.has(t.id)) return { skipped: true };
    reading.add(t.id);
    try { return await readNow(t, force); } finally { reading.delete(t.id); }
  }
  async function readNow(t, force) {
    s.start.run(t.id);
    const st = s.get.get(t.id);
    const now = Date.now();
    if (!force && now < (st.next_read || 0)) return { skipped: true };
    const full = force || !st.issues || now - (st.last_full || 0) >= FULL_MS;
    let r;
    try {
      r = await sup({ op: `${R.isGitLab(t.repo) ? 'gitlab' : 'github'}_project_read`, repo: t.repo, ...(t.milestone ? { milestone: t.milestone } : { label: t.label }),
        etags: full ? [] : json(st.etags, []), full }, 300000);
    } catch (e) { r = { ok: false, status: 'error', error: String(e.message || e) }; }
    const after = Date.now();
    if (r.ok && r.status === 'unchanged') {
      s.same.run(JSON.stringify(r.etags || []), after + READ_MS, after, t.id);
      if (st.status && !['ok', 'starting'].includes(st.status)) ev('connection', `The project ${name(t)} can be read again`);
      return { unchanged: true };
    }
    if (!r.ok || r.status !== 'ok') {
      const status = r.status || 'error', n = (st.failures || 0) + 1;
      const wait = status === 'rate' && r.reset_at ? Math.max(r.reset_at * 1000 - after + 5000, READ_MS)
        : status === 'auth' ? AUTH_RETRY_MS : BACKOFF_MS[Math.min(n - 1, BACKOFF_MS.length - 1)];
      s.fail.run(status, String(r.error || status).slice(0, 300), n, after + wait, r.reset_at || null, t.id);
      if (st.status !== status) {
        const why = String(r.error || status).replace(/[.?!]+$/, '');
        ev('connection', status === 'auth' ? `Box Turtle can't read the project ${name(t)}: ${why}. It keeps what it read last and checks again every 15 minutes.`
          : status === 'rate' ? `${prov(t.repo)}'s rate limit was reached; the project ${name(t)} is read again after ${new Date(r.reset_at * 1000).toISOString().slice(11, 16)} UTC.`
            : `Couldn't read the project ${name(t)} (${why}); trying again in ${Math.round(wait / 60000)} min. What it read last stands.`,
        { level: status === 'auth' ? 'attention' : 'info', ref: `trigger:${t.id}` });
      }
      return { failed: status };
    }
    const issues = JSON.stringify(r.issues || []), changed = issues !== st.issues || (r.complete ? 1 : 0) !== st.complete;
    s.ok.run(JSON.stringify(r.etags || []), issues, r.complete ? 1 : 0, after + READ_MS, full ? after : st.last_full || after, after,
      changed ? after : st.last_change, t.id);
    if (st.status && !['ok', 'starting'].includes(st.status)) ev('connection', `The project ${name(t)} can be read again`);
    if (!r.complete && st.complete !== 0) {
      ev('workflow', `The project ${name(t)} has more than 1,000 issues, more than one read covers, so none of them starts. Narrow it to a smaller milestone or label.`,
        { level: 'attention', ref: `trigger:${t.id}` });
    }
    return { changed };
  }

  // What the project is now, from the last good read. null before the first one.
  function status(t) {
    const st = s.get.get(t.id);
    if (!st) return null;
    const r = st.issues ? readiness(t.repo, json(st.issues, []), { held: held(t), complete: st.complete !== 0 }) : null;
    return { status: st.status, note: st.note, last_ok: st.last_ok, last_change: st.last_change, next_read: st.next_read,
      complete: st.issues ? st.complete !== 0 : null, read: !!st.issues, ...(r || { items: [], ready: [], counts: null }) };
  }

  const lastOk = (id) => (s.get.get(id) || {}).last_ok || 0;   // when the project was last read (#133: a merge newer than it)
  return { readiness, reset, forget, retries, retry, read, status, lastOk, READ_MS, FULL_MS };
};
module.exports.readiness = readiness;
