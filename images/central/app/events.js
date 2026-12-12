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
  // key = value / key: value (skips values already removed above)
  [/\b(authorization|password|passwd|secret|token|api[_-]?key|access[_-]?key)(["'\s]*[:=]\s*["']?)(?!\[|Bearer\b)([^\s"',;]{6,})/gi, '$1$2[removed]'],
];
function redact(text) {
  let s = String(text ?? '');
  for (const [re, rep] of SECRET_PATTERNS) s = s.replace(re, rep);
  return s;
}

module.exports = function events(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, kind TEXT NOT NULL,
    level TEXT NOT NULL, text TEXT NOT NULL, turtle_id TEXT, task_id TEXT, detail TEXT);
  CREATE INDEX IF NOT EXISTS events_time ON events (time);`);
  // A pull request the event is about, opened from Activity in a new tab (only GitHub pull request addresses)
  if (!db.prepare('PRAGMA table_info(events)').all().some((c) => c.name === 'url')) db.exec('ALTER TABLE events ADD COLUMN url TEXT');
  const st = {
    insert: db.prepare('INSERT INTO events (time, kind, level, text, turtle_id, task_id, detail, url) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    prune: db.prepare('DELETE FROM events WHERE time < ?'),
    all: db.prepare('SELECT * FROM events WHERE time >= ? ORDER BY id DESC'),
  };
  const listeners = [];

  // Muted while an import is previewed or applied (#12): the import records one event of its own instead, and a
  // preview, which is rolled back, must not notify anyone of things that never happened.
  let muted = 0;
  function quietly(fn) { muted++; try { return fn(); } finally { muted--; } }
  function ev(kind, text, o = {}) {
    if (muted) return null;
    const k = KINDS.includes(kind) ? kind : 'system', l = LEVELS.includes(o.level) ? o.level : 'info';
    const url = PR_URL.test(o.url || '') ? o.url : null;
    const r = st.insert.run(Date.now(), k, l, redact(text).slice(0, 2000), o.turtle_id || null, o.task_id || null,
      o.detail ? redact(JSON.stringify(o.detail)).slice(0, 8000) : null, url);
    const row = { id: Number(r.lastInsertRowid), time: Date.now(), kind: k, level: l, text: redact(text), turtle_id: o.turtle_id || null, task_id: o.task_id || null, url };
    for (const fn of listeners) { try { fn(row); } catch { /* a listener never breaks recording */ } }
    return row;
  }
  function list({ kind = '', level = '', before = 0, limit = 50 } = {}) {
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 500);
    const where = ['time >= ?'], args = [Date.now() - KEEP_MS];
    if (KINDS.includes(kind)) { where.push('kind = ?'); args.push(kind); }
    if (LEVELS.includes(level)) { where.push('level = ?'); args.push(level); }
    if (Number(before) > 0) { where.push('id < ?'); args.push(Number(before)); }
    return db.prepare(`SELECT id, time, kind, level, text, turtle_id, task_id, url FROM events WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${lim}`).all(...args);
  }
  const prune = () => st.prune.run(Date.now() - KEEP_MS);
  prune();
  setInterval(prune, 3600 * 1000);
  return { ev, quietly, list, prune, all: () => st.all.all(Date.now() - KEEP_MS), onEvent: (fn) => listeners.push(fn), redact, KINDS, LEVELS, KEEP_MS };
};
module.exports.redact = redact;
