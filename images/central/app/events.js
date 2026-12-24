// Activity history (D12): plain-language events about turtles, tasks, connections and the system, kept 30 days
// (owner, 2026-12-10). Secrets are removed before anything is stored or exported. See dev ADR 0021.
'use strict';

const KEEP_MS = 30 * 24 * 3600 * 1000;
const KINDS = ['turtle', 'task', 'workflow', 'connection', 'profile', 'system'];
const LEVELS = ['info', 'attention', 'problem'];
const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[0-9]{1,9}$/;

// Anything shaped like a credential is replaced before storing or exporting
const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[private key removed]'],
  [/\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi, 'Bearer [removed]'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[token removed]'],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[key removed]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[token removed]'],
  [/\brt_[A-Za-z0-9._-]{16,}\b/g, '[token removed]'],
  // GitLab token formats (ADR 0045): personal, project and group (glpat-), deploy, CI job, runner, trigger, feed, ...
  [/\bgl(?:pat|dt|cbt|rtr|rt|ptt|ft|imt|agent|oas|soat|ffct|wt)-[A-Za-z0-9_.-]{16,}/g, '[token removed]'],
  // key = value / key: value (skips values already removed above)
  [/\b(authorization|password|passwd|secret|token|api[_-]?key|access[_-]?key)(["'\s]*[:=]\s*["']?)(?!\[|Bearer\b)([^\s"',;]{6,})/gi, '$1$2[removed]'],
];
// A GitLab instance can set its own token prefix instead of glpat- (read when GitLab is connected)
let instancePrefix = null;
function useTokenPrefix(p) {
  const v = String(p || '');
  instancePrefix = v && v !== 'glpat-' && /^[A-Za-z0-9_.-]{2,20}$/.test(v)
    ? new RegExp(`${v.replace(/[.]/g, '\\.')}[A-Za-z0-9_.-]{16,}`, 'g') : null;
}
function redact(text) {
  let s = String(text ?? '');
  for (const [re, rep] of SECRET_PATTERNS) s = s.replace(re, rep);
  if (instancePrefix) s = s.replace(instancePrefix, '[token removed]');
  return s;
}

module.exports = function events(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, kind TEXT NOT NULL,
    level TEXT NOT NULL, text TEXT NOT NULL, turtle_id TEXT, task_id TEXT, detail TEXT);
  CREATE INDEX IF NOT EXISTS events_time ON events (time);`);
  // A pull request the event is about, opened from Activity in a new tab (only GitHub pull request addresses)
  if (!db.prepare('PRAGMA table_info(events)').all().some((c) => c.name === 'url')) db.exec('ALTER TABLE events ADD COLUMN url TEXT');
  // What a "needs you" event is about ("run:r-…", "trigger:g-…", "conn", "backup"), so Activity can lead there and stop
  // saying "Needs you" once it is dealt with. A task's events use task_id.
  if (!db.prepare('PRAGMA table_info(events)').all().some((c) => c.name === 'ref')) db.exec('ALTER TABLE events ADD COLUMN ref TEXT');
  const st = {
    insert: db.prepare('INSERT INTO events (time, kind, level, text, turtle_id, task_id, detail, url, ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    // The newest "needs you" event about each thing: only that one can still need you
    newest: db.prepare(`SELECT COALESCE(ref, CASE WHEN task_id IS NOT NULL THEN 'task:' || task_id WHEN kind = 'connection' THEN 'conn' END) AS k, MAX(id) AS id FROM events WHERE level = 'attention' GROUP BY k`),
    prune: db.prepare('DELETE FROM events WHERE time < ?'),
    all: db.prepare('SELECT * FROM events WHERE time >= ? ORDER BY id DESC'),
  };
  const listeners = [];
  const REF = /^(run:r-[0-9a-f]{8}|trigger:g-[0-9a-f]{8}|conn|backup)$/;
  // Whether something still needs the person, and where they deal with it. Set by the server, which knows the state.
  let needOf = () => null;
  function withNeeds(rows) {
    if (!rows.some((e) => e.level === 'attention')) return rows.map(({ ref, ...e }) => e);
    const newest = new Map(st.newest.all().map((x) => [x.k, x.id]));
    return rows.map(({ ref, ...e }) => {
      if (e.level !== 'attention') return e;
      const key = ref || (e.task_id ? `task:${e.task_id}` : e.kind === 'connection' ? 'conn' : null);
      let needs = null;
      if (key && newest.get(key) === e.id) { try { needs = needOf(key) || null; } catch { needs = null; } }
      return { ...e, needs };
    });
  }

  // Muted while an import is previewed or applied (#12): the import records one event of its own instead, and a
  // preview, which is rolled back, must not notify anyone of things that never happened.
  let muted = 0;
  function quietly(fn) { muted++; try { return fn(); } finally { muted--; } }
  function ev(kind, text, o = {}) {
    if (muted) return null;
    const k = KINDS.includes(kind) ? kind : 'system', l = LEVELS.includes(o.level) ? o.level : 'info';
    const url = PR_URL.test(o.url || '') ? o.url : null;
    const r = st.insert.run(Date.now(), k, l, redact(text).slice(0, 2000), o.turtle_id || null, o.task_id || null,
      o.detail ? redact(JSON.stringify(o.detail)).slice(0, 8000) : null, url, REF.test(o.ref || '') ? o.ref : null);
    const row = { id: Number(r.lastInsertRowid), time: Date.now(), kind: k, level: l, text: redact(text), turtle_id: o.turtle_id || null, task_id: o.task_id || null, url };
    for (const fn of listeners) { try { fn(row); } catch { /* a listener never breaks recording */ } }
    return row;
  }
  // level "attention" lists only what still needs the person (what was dealt with stays in the full history)
  function list({ kind = '', level = '', before = 0, limit = 50 } = {}) {
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 500);
    const where = ['time >= ?'], args = [Date.now() - KEEP_MS];
    if (KINDS.includes(kind)) { where.push('kind = ?'); args.push(kind); }
    if (LEVELS.includes(level)) { where.push('level = ?'); args.push(level); }
    if (Number(before) > 0) { where.push('id < ?'); args.push(Number(before)); }
    const rows = withNeeds(db.prepare(`SELECT id, time, kind, level, text, turtle_id, task_id, url, ref FROM events WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${level === 'attention' ? 500 : lim}`).all(...args));
    return level === 'attention' ? rows.filter((e) => e.needs).slice(0, lim) : rows;
  }
  const prune = () => st.prune.run(Date.now() - KEEP_MS);
  prune();
  setInterval(prune, 3600 * 1000);
  return { ev, quietly, list, prune, all: () => st.all.all(Date.now() - KEEP_MS), onEvent: (fn) => listeners.push(fn), needs: (fn) => { needOf = fn; }, redact, useTokenPrefix, KINDS, LEVELS, KEEP_MS };
};
module.exports.redact = redact;
module.exports.useTokenPrefix = useTokenPrefix;
