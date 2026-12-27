// Box Turtle management web app. Runs inside the management microVM.
// Browser <-> (host supervisor relay, vsock 8080, socat) <-> this server on 127.0.0.1:8080
// This server -> 127.0.0.1:9000 (socat -> vsock CID 2 port 1024) -> host supervisor control API (JSON lines)
'use strict';
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { WebSocketServer } = require('ws');
const P = require('./profiles.js');

const PORT = 8080;
const SUP = { host: '127.0.0.1', port: 9000 };
const DATA = process.env.BT_DATA || '/data';
const TOKEN = process.env.BT_APP_TOKEN || '';
const MAX_BODY = 15 * 1024 * 1024;          // requests with input files (10 MB as base64)
const MAX_PROFILE_FILES = 10 * 1024 * 1024; // per profile
const MAX_PROMPT = 100000;
const MAX_STORED_TAR = 20 * 1024 * 1024;    // per job
const DEFAULT_MEM = 512;                    // MB per turtle (measured 2026-12-10, see dev ADR 0016)
const WORKSPACE_GB = 10;                    // durable workspace per profile instance (owner, ADR 0016)
const PUBLIC = path.join(__dirname, 'public');
// What the page files are right now: an open tab compares this with what it loaded and reloads after an update,
// so nobody keeps using an old page against a new central command.
const BUILD = (() => {
  const h = crypto.createHash('sha256');
  try { for (const f of fs.readdirSync(PUBLIC).sort()) { const p = path.join(PUBLIC, f); if (fs.statSync(p).isFile()) h.update(f).update(fs.readFileSync(p)); } } catch { h.update(String(Date.now())); }
  return h.digest('hex').slice(0, 16);
})();

if (TOKEN.length < 32) { console.error('BT-MGMT: no app token on the kernel command line; refusing to start'); process.exit(1); }

// ---------- storage ----------
const db = new DatabaseSync(path.join(DATA, 'boxturtle.db'));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, turtle TEXT, mode TEXT, task TEXT, status TEXT,
  created INTEGER, finished INTEGER, exit_code INTEGER, answer TEXT, console TEXT,
  files_tar BLOB, files_list TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, append_system TEXT, agents_md TEXT,
  mem_mb INTEGER DEFAULT 256, created INTEGER, updated INTEGER);
CREATE TABLE IF NOT EXISTS profile_files (
  profile_id TEXT NOT NULL, name TEXT NOT NULL, data BLOB NOT NULL, size INTEGER NOT NULL,
  PRIMARY KEY (profile_id, name));`);

// Upgrade older databases: GitHub settings (ADR 0012), workspace instance (ADR 0016)
for (const col of ['github_repos TEXT', 'github_access TEXT', 'instance_id TEXT']) {
  const name = col.split(' ')[0];
  if (!db.prepare('PRAGMA table_info(profiles)').all().some((c) => c.name === name)) db.exec(`ALTER TABLE profiles ADD COLUMN ${col}`);
}
P.migrate(db);
const E = require('./events.js')(db);
const q = {
  insert: db.prepare('INSERT INTO runs (id, turtle, mode, task, status, created) VALUES (?, ?, ?, ?, ?, ?)'),
  running: db.prepare("SELECT id FROM runs WHERE status = 'running'"),
  finish: db.prepare(`UPDATE runs SET status = ?, finished = ?, exit_code = ?, answer = ?, console = ?,
                      files_tar = ?, files_list = ?, note = ? WHERE id = ?`),
  list: db.prepare(`SELECT id, turtle, mode, substr(task, 1, 200) AS task, status, created, finished, exit_code,
                    substr(answer, 1, 300) AS answer FROM runs ORDER BY created DESC LIMIT 200`),
  get: db.prepare('SELECT id, turtle, mode, task, status, created, finished, exit_code, answer, console, files_list, note FROM runs WHERE id = ?'),
  tar: db.prepare('SELECT files_tar FROM runs WHERE id = ?'),
  profList: db.prepare(`SELECT p.id, p.name, p.description, p.role, p.kind, p.example_id, p.github_repos, p.github_access, p.mem_mb, p.updated, p.tools, p.capabilities, p.model, p.model_conn, p.gitlab_instance,
      (SELECT count(*) FROM profile_files f WHERE f.profile_id = p.id) AS file_count
    FROM profiles p ORDER BY p.name COLLATE NOCASE`),
  profGet: db.prepare('SELECT * FROM profiles WHERE id = ?'),
  profCaps: db.prepare('UPDATE profiles SET capabilities = ?, updated = ? WHERE id = ?'),
  profInsert: db.prepare(`INSERT INTO profiles (id, name, description, role, responsibilities, instructions, info_sources,
    agents_md, mem_mb, workspace_gb, model, thinking, tools, github_repos, github_access, kind, example_id, created, updated, model_conn, model_wanted, capabilities)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  profUpdate: db.prepare(`UPDATE profiles SET name = ?, description = ?, role = ?, responsibilities = ?, instructions = ?,
    info_sources = ?, agents_md = ?, mem_mb = ?, workspace_gb = ?, model = ?, thinking = ?, tools = ?, github_repos = ?,
    github_access = ?, updated = ?, model_conn = ?, model_wanted = ?, capabilities = ? WHERE id = ?`),
  profByName: db.prepare('SELECT id FROM profiles WHERE lower(name) = lower(?)'),
  profByExample: db.prepare('SELECT id FROM profiles WHERE example_id = ?'),
  metaGet: db.prepare('SELECT value FROM meta WHERE key = ?'),
  metaSet: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'),
  profDelete: db.prepare('DELETE FROM profiles WHERE id = ?'),
  filesOf: db.prepare('SELECT name, size FROM profile_files WHERE profile_id = ? ORDER BY name'),
  filesData: db.prepare('SELECT name, data FROM profile_files WHERE profile_id = ? ORDER BY name'),
  filesSize: db.prepare('SELECT coalesce(sum(size), 0) AS total FROM profile_files WHERE profile_id = ? AND name <> ?'),
  fileUpsert: db.prepare('INSERT INTO profile_files (profile_id, name, data, size) VALUES (?, ?, ?, ?) ON CONFLICT (profile_id, name) DO UPDATE SET data = excluded.data, size = excluded.size'),
  fileDelete: db.prepare('DELETE FROM profile_files WHERE profile_id = ? AND name = ?'),
  filesDeleteAll: db.prepare('DELETE FROM profile_files WHERE profile_id = ?'),
};
const FILE_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const slug = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
// ---------- profiles (see profiles.js) ----------
function newProfileId(name) {
  let id = slug(name) || 'profile';
  if (!/^[a-z0-9]/.test(id)) id = 'p-' + id;
  const base = id.slice(0, 36);
  for (let i = 2; q.profGet.get(id); i++) id = `${base}-${i}`;
  return id;
}
function uniqueName(name) {
  let n = name.slice(0, 60);
  for (let i = 2; q.profByName.get(n); i++) n = `${name.slice(0, 54)} (${i})`;
  return n;
}
function insertProfile(p, kind = 'custom', exampleId = null) {
  const id = newProfileId(p.name), now = Date.now();
  q.profInsert.run(id, p.name, p.role, p.role, p.responsibilities, p.instructions, p.info_sources, p.agents_md, p.mem,
    p.workspace_gb, p.model, p.thinking, JSON.stringify(p.tools), p.github_repos.join('\n'), p.github_access, kind, exampleId, now, now, p.model_conn, p.model_wanted,
    capsJson(p));
  P.stampGitlab(db, id);   // callers checked the approval first (ADR 0045)
  return id;
}
const capsJson = (p) => (p.capabilities && p.capabilities.length ? JSON.stringify(p.capabilities) : null);
// What a profile change gave turtles, for Activity: "you approved …", or nothing
const approvedText = (e, access) => (e.any ? `you approved: ${P.describeExpansion(e, access).replace(/^This gives turtles from this profile /, '')}` : '');
function insertFiles(id, files) { for (const f of files) q.fileUpsert.run(id, f.name, f.data, f.data.length); }
// The backup repository or project is never given to a turtle (ADR 0025, #159; bt-github and bt-gitlab refuse its
// tokens too). Every backup destination used counts, on both providers.
const metaVal = (k) => (q.metaGet.get(k) || {}).value;
function refuseBackupRepo(p) {
  const b = p.github_repos.find((r) => R.isBackupRepo(metaVal, r));
  if (b) throw new P.InputError(`${R.label(b)} is your Box Turtle backup ${R.isGitLab(b) ? 'project' : 'repository'}; turtles can't be given access to it.`);
}
function approvalNeeded(oldRow, p, approved) {
  const e = P.expansion(oldRow, p);
  if (!e.any || approved === true) return null;
  return { ok: false, needs_approval: true, error: P.describeExpansion(e, p.github_access), expansion: e };
}
// Built-in examples are added once (skipping a name already in use); "Add example profiles" adds missing ones later.
function addExamples() {
  const added = [];
  for (const ex of P.loadExamples()) {
    if (q.profByExample.get(ex.id) || q.profByName.get(ex.fields.name)) continue;
    const id = insertProfile(ex.fields, 'example', ex.id);
    insertFiles(id, ex.files);
    added.push(ex.fields.name);
  }
  return added;
}
if (!q.metaGet.get('examples_seeded')) { addExamples(); q.metaSet.run('examples_seeded', String(Date.now())); }

// ---------- supervisor client ----------
// One request per connection: send a JSON line, read a JSON line back.
function sup(req, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const s = net.connect(SUP);
    let buf = '';
    const done = (fn, v) => { s.destroy(); clearTimeout(t); fn(v); };
    const t = setTimeout(() => done(reject, new Error('supervisor timeout')), timeoutMs);
    s.on('connect', () => s.write(JSON.stringify(req) + '\n'));
    s.on('data', (d) => {
      buf += d.toString('utf8');
      const i = buf.indexOf('\n', buf.length - d.length);   // replies can be large (backups): search only the new part
      if (i >= 0) {
        try { done(resolve, JSON.parse(buf.slice(0, i))); } catch (e) { done(reject, e); }
      }
    });
    s.on('error', (e) => done(reject, e));
    s.on('close', () => done(reject, new Error('supervisor closed the connection')));
  });
}

// Collect results of finished runs from the supervisor (it keeps them until fetched).
async function collect() {
  for (const { id } of q.running.all()) {
    let r;
    try { r = await sup({ op: 'result', id }); } catch { return; }
    if (!r.ok) {   // the supervisor no longer knows this VM (it restarted): its task is interrupted, not left working
      T.vmEnded(id, 'its turtle stopped when Box Turtle restarted', null);
      q.finish.run('lost', Date.now(), null, null, null, null, null, r.error || 'unknown', id);
      continue;
    }
    if (!r.done) continue;
    let tar = r.tar_b64 ? Buffer.from(r.tar_b64, 'base64') : null;
    let note = r.note || null;
    if (tar && tar.length > MAX_STORED_TAR) { tar = null; note = (note ? note + '; ' : '') + 'output files too large to keep'; }
    const failed = r.state === 'failed' || (r.mode === 'job' && r.exit_code !== 0);
    T.vmEnded(id, r.note, r.instance);
    if (r.mode === 'job') E.ev('system', `A one-off job ${failed ? 'failed' : 'finished'}${r.answer ? `: ${String(r.answer).split('\n')[0].slice(0, 160)}` : ''}`, { level: failed ? 'problem' : 'info' });
    q.finish.run(failed ? 'failed' : 'done', r.ended || Date.now(),
      r.exit_code ?? null, r.answer ?? null, r.console ?? null, tar, JSON.stringify(tar ? tarNames(tar) : []), note, id);
  }
  T.reconcile(new Set(q.running.all().map((x) => x.id)));
}
setInterval(() => collect().catch(() => {}), 2000);

// File names in a tar archive (ustar headers only; the archive came from a turtle, so read defensively)
function tarNames(buf) {
  const names = [];
  for (let off = 0; off + 512 <= buf.length && names.length < 1000;) {
    const h = buf.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const str = (a, n) => h.subarray(a, a + n).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 12).trim() || '0', 8);
    if (!Number.isFinite(size) || size < 0) break;
    const name = (str(345, 155) ? str(345, 155) + '/' : '') + str(0, 100);
    if (h[156] === 48 || h[156] === 0) names.push(name.replace(/^\.\//, ''));   // regular files
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

// ---------- turtles, tasks and the launch queue (turtles.js, ADR 0020) ----------
const groupOf = (pid) => 'p-' + pid.slice(0, 38);
// Model connections and which model each turtle uses (models.js, ADR 0033)
const M = require('./models.js')({ db, sup, q, ev: E.ev });
P.useModelNames({ idByName: (n) => M.idByName(n), nameOf: (id) => M.nameOf(id) });   // files name model servers, not ids
P.useGitlabUrl(() => (q.metaGet.get('gitlab_url') || {}).value || '');   // the GitLab address (ADR 0045)
// The host makes project tokens for the GitLab projects approved profiles use, and revokes the rest (#155). Runs after
// every approved change, debounced; a project it can't make tokens for is reported once per new reason.
let glTimer = null, glLast = {};
const R = require('./repoid.js');
// What uses each provider (warnings only when used, ADR 0045): profiles, repository triggers, the backup repository
function providerUses() {
  const u = { github: { profiles: [], triggers: 0, backup: false }, gitlab: { profiles: [], triggers: 0, backup: false } };
  for (const p of db.prepare('SELECT name, github_repos FROM profiles ORDER BY name COLLATE NOCASE').all()) {
    const rs = (p.github_repos || '').split('\n').filter(Boolean);
    if (rs.some((r) => !R.isGitLab(r))) u.github.profiles.push(p.name);
    if (rs.some(R.isGitLab)) u.gitlab.profiles.push(p.name);
  }
  try {
    for (const t of db.prepare("SELECT repo FROM wf_triggers WHERE source IS NULL OR source = 'github'").all()) u[R.isGitLab(t.repo) ? 'gitlab' : 'github'].triggers++;
  } catch { /* triggers table not made yet */ }
  if ((q.metaGet.get('backup_enabled') || {}).value === '1') u[(q.metaGet.get('backup_provider') || {}).value === 'gitlab' ? 'gitlab' : 'github'].backup = true;
  return u;
}
async function syncGitlab() {
  const st = await sup({ op: 'gitlab_status' }).catch(() => null);
  if (!st || !st.ok || !['connected', 'attention'].includes(st.state)) return null;
  const r = await sup({ op: 'gitlab_sync', repos: P.gitlabWanted(db) }, 300000).catch((e) => ({ ok: false, error: e.message }));
  const now = {};
  for (const [repo, err] of Object.entries(r.projects || {})) {
    if (err) now[repo] = err;
    if (err && glLast[repo] !== err) E.ev('connection', `GitLab: Box Turtle couldn't make the tokens for ${R.label(repo)}: ${err}`, { level: 'problem' });
  }
  if (!r.projects && r.error) E.ev('connection', `GitLab: Box Turtle couldn't update its project tokens: ${r.error}`, { level: 'problem' });
  glLast = now;
  q.metaSet.run('gitlab_sync', JSON.stringify({ at: Date.now(), errors: now, error: r.projects ? null : r.error || null }));
  return r;
}
P.useGitlabHook(() => { clearTimeout(glTimer); glTimer = setTimeout(() => syncGitlab().catch(() => {}), 1000); });
setInterval(() => { try { M.prune(); } catch { /* next hour */ } }, 3600 * 1000);
const T = require('./turtles.js')({ db, sup, P, M, q, slug, DEFAULT_MEM, WORKSPACE_GB, ev: E.ev });

// ---------- connections: record when their state changes ----------
const connLast = {};
async function watchConnections() {
  const states = {};
  try {
    const c = await sup({ op: 'cred_status' });
    states.model = !c.ok ? 'attention' : c.needs_attention ? 'attention' : c.stored ? 'connected' : 'not connected';
  } catch { /* supervisor busy */ }
  try {
    const g = await sup({ op: 'github_status' }, 60000);
    states.github = !g.ok ? 'attention' : g.state === 'connected' ? 'connected' : g.state === 'not_installed' ? 'not installed' : 'not connected';
  } catch { /* GitHub slow */ }
  try {
    const g = await sup({ op: 'gitlab_status' }, 60000);
    states.gitlab = !g.ok || g.state === 'attention' ? 'attention' : g.state === 'connected' ? 'connected' : g.state === 'unfinished' ? 'unfinished' : 'not connected';
    if (g.ok && g.token_prefix) E.useTokenPrefix(g.token_prefix);
  } catch { /* GitLab slow */ }
  const label = { model: 'ChatGPT', github: 'GitHub', gitlab: 'GitLab' };
  for (const [k, v] of Object.entries(states)) {
    const before = connLast[k] ?? (q.metaGet.get(`conn_${k}`) || {}).value;
    if (before && before !== v) {
      E.ev('connection', v === 'attention' ? `${label[k]} needs attention` : `${label[k]}: ${v}`, { level: v === 'attention' ? 'attention' : 'info' });
    }
    connLast[k] = v; q.metaSet.run(`conn_${k}`, v);
  }
}
setTimeout(() => watchConnections().catch(() => {}), 5000);
setInterval(() => watchConnections().catch(() => {}), 60000);

// ---------- notifications for "needs you" (owner: both browser and GNOME, no duplicates) ----------
// A dashboard tab with notification permission that asked for status in the last 75 s shows it (background tabs
// may poll only once a minute);
// otherwise the host desktop shows it, and the browser later skips that one.
let lastBrowserSeen = 0;
const hostNotified = new Set();
const setting = (k, d) => { const r = q.metaGet.get(k); return r ? r.value === '1' : d; };
async function notifyOwner(row, force = false) {
  if (!force && !setting('notify_enabled', true)) return 'off';
  if (Date.now() - lastBrowserSeen < 75000) return 'browser';
  const r = await sup({ op: 'notify', title: 'Box Turtle needs you', body: row.text, sound: setting('notify_sound', true) }).catch((e) => ({ ok: false, error: String(e.message) }));
  if (r.ok) { hostNotified.add(row.id); return 'desktop'; }
  return `failed: ${r.error}`;
}
E.onEvent((row) => { if (row.level === 'attention') notifyOwner(row).catch(() => {}); });
setInterval(() => T.collectReports().catch(() => {}), 3000);
setInterval(() => T.collectCalls().catch(() => {}), 3000);
setInterval(() => T.drain().catch(() => {}), 10000);
// Workflows (#10, ADR 0022): runs reserve turtles, carry hand-offs, and deliver messages between their turtles
const X = require('./extensions.js')({ sup, P, q, T, ev: E.ev });
// BT_OUTSIDE_EVERY_MS: how often a run waiting to merge on GitLab looks for a merge made in GitLab (#157; tests shorten it)
const W = require('./workflows.js')({ db, sup, P, q, T, ev: E.ev, extEnabled: () => X.enabledIds(),
  outsideEveryMs: Number(process.env.BT_OUTSIDE_EVERY_MS) || 60000 });
T.setWorkflows(W);
setInterval(() => W.collectMessages().catch((e) => console.log(`BT-MGMT: messages: ${e.message}`)), 3000);
setInterval(() => W.tick().catch((e) => console.log(`BT-MGMT: workflow runs: ${e.message}`)), 5000);
setInterval(() => W.cleanup().catch(() => {}), 3600 * 1000);
// Triggers (#25, ADR 0030): GitHub issues and labels start workflow runs; automatic runs go one at a time (workflows.js)
const TR = require('./triggers.js')({ db, sup, P, q, T, W, ev: E.ev });
setInterval(() => TR.tick().catch((e) => console.log(`BT-MGMT: triggers: ${e.message}`)), 15000);
// ---------- opt-in backups (#14, ADR 0025) ----------
// Activity's "Needs you" (owner, 2026-12-15): where the person deals with it, or nothing once it is dealt with
E.needs((key) => {
  const [what, id] = key.split(/:(.*)/);
  if (what === 'run') return W.needsYouById(id) ? { href: `#run/${id}` } : null;
  if (what === 'task') {
    const k = db.prepare('SELECT state, wait_kind, run_id, turtle_id FROM tasks WHERE id = ?').get(id);
    return k && (k.state === 'blocked' || (k.state === 'working' && k.wait_kind === 'unreported')) ? { href: k.run_id ? `#run/${k.run_id}` : `#turtle/${encodeURIComponent(k.turtle_id)}` } : null;
  }
  if (what === 'trigger') {
    const t = db.prepare('SELECT workflow_id, enabled, off_reason, missed_at FROM wf_triggers WHERE id = ?').get(id);
    return t && ((!t.enabled && t.off_reason) || t.missed_at) ? { href: `#workflow/${t.workflow_id}/triggers` } : null;
  }
  if (what === 'conn') return connLast.model === 'attention' || connLast.github === 'attention' || connLast.gitlab === 'attention' ? { href: '#connections' } : null;
  if (what === 'backup') return (q.metaGet.get('backup_error') || {}).value ? { href: '#connections' } : null;
  return null;
});
const B = require('./backup.js')({ db, sup, P, q, T, W, TR, M, ev: E.ev, setting, dataDir: DATA });
const IMP = require('./importer.js')({ db, P, q, T, W, E, uniqueName, insertProfile, insertFiles, refuseBackupRepo });
setInterval(() => B.tick().catch((e) => console.log(`BT-MGMT: backup: ${e.message}`)), 3600 * 1000);
setTimeout(() => B.tick().catch(() => {}), 5 * 60 * 1000);
setTimeout(() => W.cleanup().catch(() => {}), 60000);

// ---------- http helpers ----------
const sameToken = (t) => typeof t === 'string' && t.length === TOKEN.length &&
  crypto.timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN));
function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const authed = (req) => sameToken(cookies(req).bt_session);
function send(res, code, body, type = 'application/json') {
  const data = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'" });
  res.end(data);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error('request too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function githubPage(body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Box Turtle: GitHub</title><link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png"><style>body{font:16px/1.5 system-ui,sans-serif;max-width:640px;margin:48px auto;padding:0 20px;color:#1f2421;background:#f6f6f4}
a{color:#2f6f4f}.btn{display:inline-block;padding:10px 16px;border-radius:8px;background:#2f6f4f;color:#fff;text-decoration:none}
@media (prefers-color-scheme: dark){body{background:#161a18;color:#e6e9e7}a{color:#5fb38a}.btn{background:#5fb38a;color:#0c1410}}</style>
</head><body>${body}</body></html>`;
}
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript'],
  '/graph.js': ['graph.js', 'text/javascript'],
  '/canvas.js': ['canvas.js', 'text/javascript'],
  '/workflows-ui.js': ['workflows-ui.js', 'text/javascript'],
  '/models-ui.js': ['models-ui.js', 'text/javascript'],
  '/gitlab-ui.js': ['gitlab-ui.js', 'text/javascript'],
  '/extensions-ui.js': ['extensions-ui.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/logo.png': ['logo.png', 'image/png'],
  '/favicon-32.png': ['favicon-32.png', 'image/png'],
  '/favicon-64.png': ['favicon-64.png', 'image/png'],
  '/xterm.js': [require.resolve('@xterm/xterm/lib/xterm.js'), 'text/javascript'],
  '/xterm.css': [require.resolve('@xterm/xterm/css/xterm.css'), 'text/css'],
  '/addon-fit.js': [require.resolve('@xterm/addon-fit/lib/addon-fit.js'), 'text/javascript'],
};

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/login') {
      if (!sameToken(url.searchParams.get('token'))) return send(res, 401, 'Invalid token.', 'text/plain');
      res.writeHead(302, { 'set-cookie': `bt_session=${encodeURIComponent(TOKEN)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`, location: '/' });
      return res.end();
    }
    // GitHub sends the browser back here after the app is created or installed. The session cookie is SameSite=Strict,
    // so the browser does not send it on that redirect: these two pages work without it. The callback only acts with
    // a single-use state the host issued (checked by the supervisor); neither page shows anything secret.
    if (req.method === 'GET' && url.pathname === '/connections/github/callback') {
      const r = await sup({ op: 'github_convert', code: url.searchParams.get('code') || '', state: url.searchParams.get('state') || '' }, 60000)
        .catch((e) => ({ ok: false, error: String(e.message || e) }));
      const merger = r.ok && r.kind === 'merger', bk = r.ok && r.kind === 'backup';
      if (r.ok) E.ev('connection', `GitHub ${merger ? 'merging app' : bk ? 'backup app' : 'App'} ${r.app} created; its key is stored on this computer`);
      return send(res, r.ok ? 200 : 400, githubPage(r.ok
        ? `<h1>${merger ? 'Merging app created' : bk ? 'Backup app created' : 'GitHub App created'}</h1><p>The app <b>${escHtml(r.app)}</b> exists and its key is stored on this computer only.</p>
           <p><b>Next:</b> ${merger ? 'install it on the repositories whose pull requests you approve in Box Turtle (the same ones turtles use).'
             : bk ? 'install it on <b>only</b> your private backup repository: choose <i>Only select repositories</i> and select just that one.'
             : 'install it on the repositories turtles may use. Choose <i>Only select repositories</i> to set a hard limit.'}</p>
           <p><a class="btn" href="${escHtml(r.install_url)}">Install the app on GitHub</a></p>
           <p><a href="/#connections">Back to Box Turtle</a></p>`
        : `<h1>GitHub setup did not finish</h1><p>${escHtml(r.error)}</p><p><a href="/#connections">Back to Box Turtle</a></p>`), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/connections/github/installed') {
      return send(res, 200, githubPage(`<h1>Installed</h1><p>GitHub finished installing the app. Box Turtle picks it up automatically.</p>
        <p><a class="btn" href="/#connections">Back to Box Turtle</a></p>`), 'text/html; charset=utf-8');
    }
    // The logo and tab icons are public (they are in the project's repository); everything else needs the session
    if (req.method === 'GET' && ['/logo.png', '/favicon-32.png', '/favicon-64.png'].includes(url.pathname)) {
      const [file, type] = STATIC[url.pathname];
      return send(res, 200, fs.readFileSync(path.join(PUBLIC, file)), type);
    }
    if (!authed(req)) {
      return send(res, 401, 'Not signed in to the Box Turtle app. On the host, open the address in ' +
        '~/.local/share/box-turtle/mgmt/app-url (it contains your access token).', 'text/plain');
    }
    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      return send(res, 200, fs.readFileSync(path.isAbsolute(file) ? file : path.join(PUBLIC, file)), type);
    }
    // API (POST bodies are JSON; SameSite=Strict cookie + JSON content type block cross-site use)
    if (url.pathname.startsWith('/api/') && req.method === 'POST' && !(req.headers['content-type'] || '').startsWith('application/json')) {
      return send(res, 415, { ok: false, error: 'JSON only' });
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      // Only a tab that can actually show notifications counts; otherwise the desktop shows them
      if (url.searchParams.get('np') === 'granted') lastBrowserSeen = Date.now();
      const [list, cred] = await Promise.all([sup({ op: 'list' }), sup({ op: 'cred_status' })]);
      const vms = (list.vms || []).map((v) => { const tu = T.nameForInstance(v.instance); return tu ? { ...v, turtle_id: tu.id, turtle_name: tu.name } : v; });
      return send(res, 200, { ok: true, build: BUILD, turtles: list.turtles || [], vms, slots: list.slots, cred: cred,
        capacity: list.capacity || null, models: list.models || [], tools: list.tools || P.TOOLS,
        mem_max: (list.limits && list.limits.vm_mem_max_mb) || 2048,
        attention: E.list({ level: 'attention', limit: 10 }).map((e) => ({ ...e, host_notified: hostNotified.has(e.id) })),
        notify: { enabled: setting('notify_enabled', true), sound: setting('notify_sound', true) } });
    }
    if (req.method === 'POST' && url.pathname === '/api/launch') {
      const b = await readJson(req);
      const r = await sup({ op: 'launch', turtle: b.turtle, mode: b.mode, task: b.task, files: b.files,
        mem_mb: b.mem_mb, rows: b.rows, cols: b.cols });
      if (r.ok) q.insert.run(r.id, b.turtle, b.mode, b.mode === 'job' ? String(b.task || '') : '', 'running', Date.now());
      return send(res, r.ok ? 200 : 400, r);
    }
    if (req.method === 'POST' && url.pathname === '/api/login-start') {
      const b = await readJson(req);
      const r = await sup({ op: 'login_start', rows: b.rows, cols: b.cols });
      if (r.ok) q.insert.run(r.id, 'pi-base', 'login', '', 'running', Date.now());
      return send(res, r.ok ? 200 : 400, r);
    }
    if (req.method === 'POST' && url.pathname === '/api/stop') {
      const b = await readJson(req);
      return send(res, 200, await sup({ op: 'stop', id: b.id }));
    }
    if (req.method === 'GET' && url.pathname === '/api/runs') return send(res, 200, { ok: true, runs: q.list.all() });
    if (req.method === 'GET' && url.pathname === '/api/github') return send(res, 200, await sup({ op: 'github_status' }));
    if (req.method === 'POST' && url.pathname === '/api/github/manifest') {
      const b = await readJson(req);
      return send(res, 200, await sup({ op: 'github_manifest', app: ['merger', 'backup'].includes(b.app) ? b.app : 'turtle' }));
    }
    if (req.method === 'POST' && url.pathname === '/api/github/lock') {   // Lock main (ADR 0024): the owner pressed it
      const b = await readJson(req);
      const r = await sup({ op: 'github_lock', repo: String(b.repo || '') }, 60000);
      E.ev('connection', r.ok ? `Locked ${r.branch} in ${r.repo}: only merges you approve can update it`
        : `Couldn't lock main in ${String(b.repo || '').slice(0, 140)}: ${r.error}`, { level: r.ok ? 'info' : 'problem' });
      return send(res, r.ok ? 200 : 400, r);
    }
    if (req.method === 'POST' && url.pathname === '/api/github/disconnect') {
      const b = await readJson(req);
      const app = ['merger', 'backup'].includes(b.app) ? b.app : 'turtle';
      const r = await sup({ op: 'github_disconnect', app });
      if (r.ok && app === 'backup') B.forgetChoice();
      if (r.ok) E.ev('connection', app === 'merger' ? 'Disconnected the GitHub merging app on this computer' : app === 'backup' ? 'Disconnected the backup app on this computer' : 'Disconnected GitHub on this computer');
      return send(res, 200, r);
    }
    // ----- GitLab CE (ADR 0045, #155): the setup token goes to the host and never comes back -----
    if (req.method === 'GET' && url.pathname === '/api/gitlab') {
      const r = await sup({ op: 'gitlab_status' });
      const s = (q.metaGet.get('gitlab_sync') || {}).value;
      return send(res, 200, { ...r, sync: s ? JSON.parse(s) : null, uses: providerUses() });
    }
    if (req.method === 'POST' && url.pathname === '/api/gitlab/connect') {
      const b = await readJson(req);
      const r = await sup({ op: 'gitlab_connect', url: b.url, ca: typeof b.ca === 'string' ? b.ca : undefined, ip: b.ip || '', setup_token: b.setup_token || '' }, 120000);
      if (!r.ok) return send(res, 400, r);
      const before = (q.metaGet.get('gitlab_url') || {}).value || '';
      P.setGitlabUrl(db, r.url);
      const suspended = r.address_changed || (before && before !== r.url)
        ? q.profList.all().filter((p) => P.gitlabSuspended(p)).map((p) => p.name) : [];
      if (r.address_changed) B.forgetChoice('gitlab');   // the backup project was at the old address (#159): choose it again
      E.ev('connection', `GitLab connected: ${r.url}, setup token of ${r.setup_user}${r.setup_is_admin ? ' (an administrator)' : ''}`
        + (suspended.length ? `. The address changed: Box Turtle forgot every token for the old one, and GitLab access of ${suspended.join(', ')} needs your approval again` : ''));
      if (r.not_revoked && r.not_revoked.length) E.ev('connection', `GitLab: couldn't revoke at the old address: ${r.not_revoked.join('; ').slice(0, 600)}. Revoke them in GitLab.`, { level: 'problem' });
      await syncGitlab().catch(() => {});
      watchConnections().catch(() => {});
      return send(res, 200, { ...r, suspended });
    }
    if (req.method === 'POST' && url.pathname === '/api/gitlab/sync') {
      const r = await syncGitlab();
      return send(res, r ? 200 : 400, r || { ok: false, error: "GitLab isn't connected" });
    }
    if (req.method === 'GET' && url.pathname === '/api/gitlab/protection') {   // the lock of main per project (#157)
      const repos = (url.searchParams.get('repos') || '').split(',').filter((r) => r.startsWith('gitlab:')).slice(0, 20);
      if (!repos.length) return send(res, 200, { ok: true, repos: [] });
      return send(res, 200, await sup({ op: 'gitlab_protection', repos }, 60000));
    }
    if (req.method === 'POST' && url.pathname === '/api/gitlab/lock') {   // Lock main on GitLab (#157): the owner pressed it
      const b = await readJson(req);
      const r = await sup({ op: 'gitlab_lock', repo: String(b.repo || '') }, 60000);
      if (r.ok) W.prForgetRepo(String(b.repo || ''));   // a gate waiting on the lock sees it at once (#174)
      const name = String(b.repo || '').replace(/^gitlab:/, '').slice(0, 140);
      E.ev('connection', r.ok ? `Locked ${r.branch} in GitLab ${name}: only merges you approve here (and GitLab Maintainers in GitLab) can update it`
        : `Couldn't lock main in GitLab ${name}: ${r.error}`, { level: r.ok ? 'info' : 'problem' });
      return send(res, r.ok ? 200 : 400, r);
    }
    if (req.method === 'POST' && url.pathname === '/api/gitlab/disconnect') {
      const r = await sup({ op: 'gitlab_disconnect' }, 300000);
      if (r.ok) {
        E.ev('connection', 'Disconnected GitLab on this computer: the tokens Box Turtle made were revoked');
        if (r.not_revoked && r.not_revoked.length) E.ev('connection', `GitLab: couldn't revoke ${r.not_revoked.join('; ').slice(0, 600)}. Revoke them in GitLab.`, { level: 'problem' });
        q.metaSet.run('gitlab_sync', JSON.stringify({ at: Date.now(), errors: {}, error: null }));
        glLast = {};
        B.forgetChoice('gitlab');   // the backup token went too (#159): setting a project up again turns backups back on
      }
      watchConnections().catch(() => {});
      return send(res, 200, r);
    }
    if (req.method === 'POST' && url.pathname === '/api/cred/disconnect') {
      const r = await sup({ op: 'cred_disconnect' });
      if (r.ok) E.ev('connection', 'Disconnected ChatGPT on this computer');
      return send(res, 200, r);
    }
    // ----- overview, activity, diagnostics, settings (#9) -----
    if (req.method === 'GET' && url.pathname === '/api/overview') {
      const ov = T.overview();
      const tlist = await T.list();
      const c = await sup({ op: 'cred_status' }).catch(() => ({}));
      const runs_need_you = W.attention();
      return send(res, 200, { ok: true, ...ov, runs_need_you,
        counts: { turtles: tlist.length, running: tlist.filter((x) => x.vm).length,
          waiting: ov.active.filter((k) => k.state === 'blocked' || k.wait_kind === 'unreported').length + runs_need_you.length,
          working: ov.active.filter((k) => ['working', 'starting'].includes(k.state)).length, queued: ov.active.filter((k) => k.state === 'queued').length },
        recent: E.list({ limit: 8 }),
        checklist: { model: !!(c.ok && c.stored && !c.needs_attention), github: connLast.github === 'connected' || connLast.gitlab === 'connected',
          code_host: connLast.github === 'connected' || connLast.gitlab === 'connected', turtle: tlist.length > 0, task: ov.anyDone,
          hidden: setting('getting_started_hidden', false) } });
    }
    if (req.method === 'POST' && url.pathname === '/api/overview/hide-checklist') { q.metaSet.run('getting_started_hidden', '1'); return send(res, 200, { ok: true }); }
    if (req.method === 'GET' && url.pathname === '/api/activity') {
      const p = url.searchParams;
      return send(res, 200, { ok: true, runs_need_you: W.attention(), events: E.list({ kind: p.get('kind') || '', level: p.get('level') || '', before: p.get('before') || 0, limit: p.get('limit') || 50 }) });
    }
    if (req.method === 'GET' && url.pathname === '/api/diagnostics') {
      // Everything a bug report needs, secrets removed; turtle terminal output only when asked (it may hold what you typed)
      const withConsole = url.searchParams.get('console') === '1';
      const [list, diag] = await Promise.all([sup({ op: 'list' }), sup({ op: 'diagnostics' })]);
      const bundle = {
        generated: new Date().toISOString(), note: 'Box Turtle diagnostics. Secrets were removed. Nothing was sent anywhere.',
        versions: diag.versions, capacity: list.capacity, limits: list.limits, slots: list.slots,
        running: (list.vms || []).map((v) => ({ id: v.id, state: v.state, mem_mb: v.mem_mb, idle_s: v.idle_s, task: v.task })),
        turtles: (await T.list()).map((x) => ({ id: x.id, name: x.name, profile: x.profile_name, vm_state: x.vm_state, task: x.task && { state: x.task.state, title: E.redact(x.task.title), report: E.redact(x.task.report || '') } })),
        profiles: q.profList.all().map((p) => ({ name: p.name, kind: p.kind, github_access: p.github_access || '', repositories: (p.github_repos || '').split('\n').filter(Boolean).length })),
        events: E.all(),
        runs: db.prepare(`SELECT id, turtle, mode, status, created, finished, exit_code, note${withConsole ? ', console' : ''} FROM runs ORDER BY created DESC LIMIT 200`).all()
          .map((r) => ({ ...r, note: E.redact(r.note || ''), ...(withConsole ? { console: E.redact(r.console || '').slice(-20000) } : {}) })),
        supervisor_log: (diag.log || []).map(E.redact),
      };
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store',
        'content-disposition': `attachment; filename="box-turtle-diagnostics-${new Date().toISOString().slice(0, 10)}.json"` });
      return res.end(JSON.stringify(bundle, null, 1));
    }
    if (req.method === 'GET' && url.pathname === '/api/settings') {
      const [list, v] = await Promise.all([sup({ op: 'list' }), sup({ op: 'versions' })]);
      return send(res, 200, { ok: true, notify: { enabled: setting('notify_enabled', true), sound: setting('notify_sound', true) },
        limits: list.limits, bounds: list.limit_bounds, manual: !!q.metaGet.get('limits_manual') && q.metaGet.get('limits_manual').value === '1',
        versions: v.versions, capacity: list.capacity });
    }
    if (req.method === 'POST' && url.pathname === '/api/settings/notifications') {
      const b = await readJson(req);
      if (typeof b.enabled === 'boolean') q.metaSet.run('notify_enabled', b.enabled ? '1' : '0');
      if (typeof b.sound === 'boolean') q.metaSet.run('notify_sound', b.sound ? '1' : '0');
      return send(res, 200, { ok: true, notify: { enabled: setting('notify_enabled', true), sound: setting('notify_sound', true) } });
    }
    if (req.method === 'POST' && url.pathname === '/api/notify-test') {
      const row = { id: -Date.now(), text: 'Test: this is how Box Turtle tells you a turtle needs you.' };
      return send(res, 200, { ok: true, via: await notifyOwner(row, true) });
    }
    if (req.method === 'POST' && url.pathname === '/api/limits') {
      const b = await readJson(req);
      const r = await sup({ op: 'set_limits', limits: b.limits || {} });
      if (r.ok) { q.metaSet.run('limits_manual', '1'); E.ev('system', `Resource limits set by hand: ${Object.entries(r.limits).map(([k, v]) => `${k} ${v}`).join(', ')}`); }
      return send(res, 200, r);
    }
    if (req.method === 'POST' && url.pathname === '/api/limits/reset') {
      const r = await sup({ op: 'reset_limits' });
      if (r.ok) { q.metaSet.run('limits_manual', '0'); E.ev('system', 'Resource limits back to automatic'); }
      return send(res, 200, r);
    }
    if (req.method === 'POST' && url.pathname === '/api/selftest') {
      const r = await sup({ op: 'selftest' }, 300000);
      E.ev('system', `Self-test ${r.ok ? 'passed' : 'found a problem'}: ${(r.checks || []).filter((c) => c.pass === false).map((c) => c.name).join('; ') || 'all checks passed'}`, { level: r.ok ? 'info' : 'problem' });
      return send(res, 200, r);
    }
    if (req.method === 'GET' && url.pathname === '/api/cred') return send(res, 200, await sup({ op: 'cred_status' }));
    let m;
    // ----- model connections and the default model (#44, ADR 0033) -----
    if (req.method === 'GET' && url.pathname === '/api/models') {
      const [conns, list] = await Promise.all([M.list(), sup({ op: 'list' })]);
      return send(res, 200, { ok: true, default: M.describe({ ...M.getDefault(), source: 'default' }), connections: conns,
        openai_models: list.models || [], openai_used_by: M.usersOf(M.BUILTIN) });
    }
    if (req.method === 'POST' && url.pathname === '/api/models/default') return send(res, 200, { ok: true, default: M.describe(M.setDefault(await readJson(req))) });
    // ----- extensions (ADR 0034 §4, #82): installing is a host command; here they are listed, turned on or off, removed
    if (req.method === 'GET' && url.pathname === '/api/extensions') {
      // Each declared trigger with the workflows subscribed to it (#81)
      const subs = TR.all();
      const list = (await X.list()).map((e) => ({ ...e, triggers: (e.triggers || []).map((t) => ({ ...t,
        workflows: subs.filter((x) => x.source === e.id && x.type === t.type && x.version === t.version)
          .map((x) => ({ id: x.workflow_id, name: x.workflow_name, enabled: x.enabled, trigger: x.id })) })) }));
      return send(res, 200, { ok: true, extensions: list });
    }
    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/extensions\/([a-z][a-z0-9-]{1,39})$/))) {
      const on = (await readJson(req)).enabled;
      const r = await X.setEnabled(m[1], on);
      if (on === false) TR.stopSource(m[1], 'off');   // ADR 0034 §4: its triggers stop
      return send(res, 200, r);
    }
    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/extensions\/([a-z][a-z0-9-]{1,39})\/remove$/))) {
      const r = await X.remove(m[1], (await readJson(req)).forget === true);
      TR.stopSource(m[1], 'removed');
      return send(res, 200, r);
    }
    if (req.method === 'POST' && url.pathname === '/api/connections') return send(res, 200, { ok: true, connection: await M.put(await readJson(req)) });
    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/connections\/(c-[0-9a-f]{8})(\/[a-z-]+)$/))) {
      const id = m[1], sub = m[2], b = await readJson(req);
      if (sub === '/update') return send(res, 200, { ok: true, connection: await M.put({ ...b, id }) });
      if (sub === '/delete') return send(res, 200, await M.remove(id));
      if (sub === '/discover') { const r = await M.discover(id); return send(res, r.ok ? 200 : 502, r); }
      if (sub === '/models') return send(res, 200, { ok: true, model: M.addModel(id, b) });
      if (sub === '/model-settings') return send(res, 200, { ok: true, model: M.setModelMeta(id, String(b.model || ''), b.meta) });
      if (sub === '/model-delete') return send(res, 200, M.removeModel(id, String(b.model || '')));
      if (sub === '/check') return send(res, 202, M.check(id, String(b.model || '')));   // Check model: runs in the background
      return send(res, 404, { ok: false, error: 'not found' });
    }
    // ----- backups (#14, ADR 0025) -----
    if (req.method === 'GET' && url.pathname === '/api/backup') return send(res, 200, { ok: true, ...(await B.status(url.searchParams.get('cached') === '1')) });
    if (req.method === 'POST' && url.pathname === '/api/backup/enable') {
      const b = await readJson(req);
      if (typeof b.enabled !== 'boolean') return send(res, 400, { ok: false, error: 'enabled must be true or false' });
      B.setEnabled(b.enabled);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/backup/now') return send(res, 200, await B.backupNow('manual'));
    if (req.method === 'POST' && url.pathname === '/api/backup/destination') {   // GitHub or a private GitLab project (#159)
      const b = await readJson(req);
      return send(res, 200, { ok: true, ...(await B.setDestination(b.provider, b.repo)) });
    }
    if (req.method === 'GET' && url.pathname === '/api/backup/versions') return send(res, 200, { ok: true, ...(await B.versions()) });
    if (req.method === 'POST' && url.pathname === '/api/backup/preview') {
      const b = await readJson(req);
      return send(res, 200, { ok: true, ...(await B.preview(b.commit, b.remove_missing === true)) });
    }
    if (req.method === 'POST' && url.pathname === '/api/backup/restore') {
      const b = await readJson(req);
      if (b.confirm !== true) return send(res, 400, { ok: false, error: 'Review the changes and confirm the restore.' });
      const r = await B.restore(b.commit, b.remove_missing === true, b.approve_access);
      return send(res, r.status, r.body);
    }
    if (req.method === 'POST' && url.pathname === '/api/backup/undo') return send(res, 200, await B.undo());
    // ----- profiles -----
    if (req.method === 'GET' && url.pathname === '/api/profiles') return send(res, 200, { ok: true, profiles: q.profList.all(), workflow_format: IMP.FORMAT_VERSION });
    if (req.method === 'POST' && url.pathname === '/api/profiles') {
      const b = await readJson(req);
      // A save without capabilities (an older page) keeps the profile's own
      const keep = b.id && b.capabilities === undefined ? q.profGet.get(b.id) : null;
      const p = P.check(keep ? { ...b, capabilities: keep.capabilities } : b);
      if (!keep) await X.checkGrants(p.capabilities);
      refuseBackupRepo(p);
      if (p.model_conn && p.model_conn !== M.BUILTIN) M.checkSel({ conn: p.model_conn, model: p.model }, true);
      const now = Date.now();
      if (b.id) {
        const old = q.profGet.get(b.id);
        if (!old) return send(res, 404, { ok: false, error: 'no such profile' });
        const other = q.profByName.get(p.name);
        if (other && other.id !== b.id) return send(res, 400, { ok: false, field: 'name', error: `Another profile is already called "${p.name}". Choose a different name.` });
        const need = approvalNeeded(old, p, b.approve_access);
        if (need) return send(res, 409, need);
        q.profUpdate.run(p.name, p.role, p.role, p.responsibilities, p.instructions, p.info_sources, p.agents_md, p.mem,
          p.workspace_gb, p.model, p.thinking, JSON.stringify(p.tools), p.github_repos.join('\n'), p.github_access, now, p.model_conn, p.model_wanted, capsJson(p), b.id);
        P.stampGitlab(db, b.id);
        const e = P.expansion(old, p);
        E.ev('profile', e.any ? `Changed the profile ${p.name}; ${approvedText(e, p.github_access)}` : `Changed the profile ${p.name}`);
        // Narrower capabilities reach running turtles at once; wider ones wait for their next start
        const narrowed = await T.narrowRunning(b.id);
        for (const n of narrowed.filter((x) => !x.ok)) E.ev('profile', `Couldn't narrow a running turtle of ${p.name} at once (${n.error}); stop it to be sure`);
        // GitLab (ADR 0045): a narrower GitLab grant closes the running turtles' routes at once, too
        if (P.reposOf(old).some(R.isGitLab)) {
          const now2 = q.profGet.get(b.id);
          const gl = P.gitlabSuspended(now2) ? [] : P.reposOf(now2).filter(R.isGitLab);
          const g = await sup({ op: 'gitlab_narrow', profile: b.id, repos: gl, access: gl.length ? now2.github_access || 'write' : null }).catch((e) => ({ ok: false, error: e.message }));
          if (!g.ok) E.ev('profile', `Couldn't narrow the GitLab access of ${p.name}'s running turtles at once (${g.error}); stop them to be sure`);
        }
        return send(res, 200, { ok: true, id: b.id });
      }
      if (q.profByName.get(p.name)) return send(res, 400, { ok: false, field: 'name', error: `Another profile is already called "${p.name}". Choose a different name.` });
      const need = approvalNeeded(null, p, b.approve_access);
      if (need) return send(res, 409, need);
      const nid = insertProfile(p);
      const ne = P.expansion(null, p);
      E.ev('profile', `Created the profile ${p.name}${ne.any ? ` (${approvedText(ne, p.github_access)})` : ''}`);
      return send(res, 200, { ok: true, id: nid });
    }
    if (req.method === 'POST' && url.pathname === '/api/profiles/examples') {
      const added = addExamples();
      if (added.length) E.ev('profile', `Added example profiles: ${added.join(', ')}`);
      return send(res, 200, { ok: true, added });
    }
    if (req.method === 'POST' && url.pathname === '/api/profiles/import') {
      const b = await readJson(req);
      const { fields, files } = P.parseExport(b.data);
      refuseBackupRepo(fields);
      fields.name = uniqueName(fields.name);
      const need = approvalNeeded(null, fields, b.approve_access);
      if (need) return send(res, 409, need);
      const id = insertProfile(fields);
      insertFiles(id, files);
      const ie = P.expansion(null, fields);
      E.ev('profile', `Imported the profile ${fields.name}${ie.any ? ` (${approvedText(ie, fields.github_access)})` : ''}`);
      return send(res, 200, { ok: true, id, name: fields.name, model_missing: (fields.model_wanted ? (() => { const w = JSON.parse(fields.model_wanted); return `${w.id} on ${w.connection}`; })() : null) });
    }
    if (req.method === 'GET' && url.pathname === '/api/github/protection') {
      const repos = (url.searchParams.get('repos') || '').split(',').filter(Boolean);
      if (!repos.length) return send(res, 200, { ok: true, repos: [] });
      return send(res, 200, await sup({ op: 'github_protection', repos }, 60000));
    }
    if ((m = url.pathname.match(/^\/api\/profiles\/([a-z0-9-]{1,40})(\/[a-z-\/]+)?$/))) {
      const id = m[1], sub = m[2] || '';
      const prof = q.profGet.get(id);
      if (!prof) return send(res, 404, { ok: false, error: 'no such profile' });
      if (req.method === 'GET' && sub === '') {
        return send(res, 200, { ok: true, profile: { ...prof, ...P.settingsOf(prof), github_repos: P.reposOf(prof), capabilities: P.capsOf(prof), files: q.filesOf.all(id) } });
      }
      if (req.method === 'GET' && sub === '/export') {
        const body = JSON.stringify(P.toExport(prof, q.filesData.all(id)), null, 2);
        res.writeHead(200, { 'content-type': 'application/json', 'content-disposition': `attachment; filename="${id}.box-turtle-profile.json"`, 'cache-control': 'no-store' });
        return res.end(body);
      }
      if (req.method === 'POST' && sub === '/duplicate') {
        // A copy never inherits GitHub access or capabilities: granting them to the new profile needs its own approval
        const p = P.check({ ...prof, ...P.settingsOf(prof), mem_mb: prof.mem_mb, name: uniqueName(`${prof.name} (copy)`), github_repos: [], capabilities: [] });
        const nid = insertProfile(p);
        insertFiles(nid, q.filesData.all(id));
        return send(res, 200, { ok: true, id: nid, name: p.name });
      }
      if (req.method === 'POST' && sub === '/delete') {
        // Deleting a profile deletes its turtles and their workspaces (refused while any of them runs or is reserved)
        for (const tu of T.ofProfile(id)) await T.remove(tu.id);
        await sup({ op: 'artifact_delete', group: groupOf(id) });
        q.filesDeleteAll.run(id); q.profDelete.run(id);
        P.gitlabChanged();
        E.ev('profile', `Deleted the profile ${prof.name}`);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && sub === '/files') {
        const b = await readJson(req);
        for (const f of b.files || []) {
          if (!FILE_RE.test(f.name || '') || f.name === 'task.txt') throw new Error(`Bad file name: ${f.name}`);
          const data = Buffer.from(String(f.b64 || ''), 'base64');
          if (q.filesSize.get(id, f.name).total + data.length > MAX_PROFILE_FILES) throw new Error('Profile files are limited to 10 MB in total.');
          q.fileUpsert.run(id, f.name, data, data.length);
        }
        return send(res, 200, { ok: true, files: q.filesOf.all(id) });
      }
      if (req.method === 'POST' && sub === '/files/delete') {
        const b = await readJson(req);
        q.fileDelete.run(id, String(b.name || ''));
        return send(res, 200, { ok: true, files: q.filesOf.all(id) });
      }
      if (req.method === 'POST' && sub === '/start') {   // start the profile's first turtle (created if needed)
        const b = await readJson(req);
        const tid = T.defaultTurtle(id);
        const r = await T.start(tid, b.rows, b.cols);
        if (!r.ok && r.running_id) return send(res, 200, { ok: true, id: r.running_id, already_running: true, turtle: tid });
        return send(res, r.ok ? 200 : 400, { ...r, turtle: tid });
      }
      return send(res, 404, { ok: false, error: 'not found' });
    }
    // ----- turtles and tasks -----
    if (req.method === 'GET' && url.pathname === '/api/turtles') return send(res, 200, { ok: true, turtles: await T.list() });
    if (req.method === 'POST' && url.pathname === '/api/turtles') {
      const b = await readJson(req);
      return send(res, 200, { ok: true, id: T.create(String(b.profile_id || ''), b.name) });
    }
    if ((m = url.pathname.match(/^\/api\/turtles\/([a-z0-9-]{1,40})(\/[a-z]+)?$/))) {
      const id = m[1], sub = m[2] || '';
      if (req.method === 'GET' && sub === '') return send(res, 200, { ok: true, turtle: await T.detail(id) });
      if (req.method !== 'POST') return send(res, 404, { ok: false, error: 'not found' });
      const b = await readJson(req);
      if (sub === '/start') {
        const r = await T.start(id, b.rows, b.cols);
        if (!r.ok && r.running_id) return send(res, 200, { ok: true, id: r.running_id, already_running: true });
        return send(res, r.ok ? 200 : 400, r);
      }
      if (sub === '/stop') {
        const d = await T.detail(id);
        if (!d.vm) { T.dequeue(id); return send(res, 200, { ok: true }); }
        return send(res, 200, await sup({ op: 'stop', id: d.vm.id }));
      }
      if (sub === '/assign') {
        const r = await T.assign(id, b.title, b.message, b.rows, b.cols);
        return send(res, r.ok ? 200 : 400, r);
      }
      if (sub === '/rename') return send(res, 200, T.rename(id, b.name));
      if (sub === '/model') return send(res, 200, T.setModel(id, b));   // {conn, model}, or {conn: null} to inherit
      if (sub === '/delete') return send(res, 200, await T.remove(id));
      return send(res, 404, { ok: false, error: 'not found' });
    }
    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/tasks\/(t-[0-9a-f]{12})\/cancel$/))) return send(res, 200, await T.cancel(m[1]));
    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/tasks\/(t-[0-9a-f]{12})\/remind$/))) return send(res, 200, await T.remindTask(m[1]));
    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/tasks\/(t-[0-9a-f]{12})\/mark-done$/))) return send(res, 200, T.markDone(m[1]));
    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/tasks\/(t-[0-9a-f]{12})\/answer$/))) {
      return send(res, 200, await T.answerTask(m[1], (await readJson(req)).text));
    }
    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/tasks\/(t-[0-9a-f]{12})\/continue$/))) {
      const b = await readJson(req), r = await T.continueTask(m[1], b.rows, b.cols);
      return send(res, r.ok ? 200 : 400, r);
    }
    // ----- workflows and their runs -----
    if (req.method === 'GET' && url.pathname === '/api/workflows') return send(res, 200, { ok: true, ...W.list() });
    if (req.method === 'POST' && url.pathname === '/api/workflows') return send(res, 200, { ok: true, id: W.save(await readJson(req)) });
    if (req.method === 'GET' && url.pathname === '/api/workflows/templates') return send(res, 200, { ok: true, templates: W.templates() });
    if (req.method === 'POST' && url.pathname === '/api/workflows/example') return send(res, 200, { ok: true, id: W.addExample((await readJson(req)).template) });
    // Workflow files (#12): review what a file would do, then import it (new GitHub access needs your approval)
    if (req.method === 'POST' && url.pathname === '/api/workflows/import/preview') return send(res, 200, IMP.preview((await readJson(req)).data));
    if (req.method === 'POST' && url.pathname === '/api/workflows/import') {
      const b = await readJson(req);
      const r = IMP.importFile(b.data, b.approve_access);
      return send(res, r.status, r.body);
    }
    if ((m = url.pathname.match(/^\/api\/workflows\/(w-[0-9a-f]{8})(\/[a-z]+)?$/))) {
      const id = m[1], sub = m[2] || '';
      if (req.method === 'GET' && sub === '') return send(res, 200, { ok: true, workflow: W.get(id) });
      if (req.method === 'GET' && sub === '/triggers') return send(res, 200, { ok: true, triggers: TR.ofWorkflow(id), repos: TR.allowedRepos(id), sources: await TR.sources(id) });
      if (req.method === 'GET' && sub === '/export') {
        const body = JSON.stringify(IMP.exportFile(id), null, 2);
        res.writeHead(200, { 'content-type': 'application/json', 'content-disposition': `attachment; filename="${id}.box-turtle-workflow.json"`, 'cache-control': 'no-store' });
        return res.end(body);
      }
      if (req.method !== 'POST') return send(res, 404, { ok: false, error: 'not found' });
      const b = await readJson(req);
      if (sub === '') return send(res, 200, { ok: true, id: W.save(b, id) });
      if (sub === '/delete') { const r = W.remove(id); TR.removeOfWorkflow(id); return send(res, 200, r); }
      if (sub === '/duplicate') return send(res, 200, { ok: true, id: W.duplicate(id) });
      if (sub === '/run') return send(res, 200, await W.startRun(id, b.goal));
      if (sub === '/triggers') return send(res, 200, { ok: true, id: await TR.create(id, b) });
      return send(res, 404, { ok: false, error: 'not found' });
    }
    // Triggers and automatic runs (#25, ADR 0030)
    if (req.method === 'GET' && url.pathname === '/api/automation') return send(res, 200, { ok: true, ...W.automation(), triggers: TR.all() });
    if (req.method === 'POST' && url.pathname === '/api/automation/pause') return send(res, 200, W.pauseAuto(true));
    if (req.method === 'POST' && url.pathname === '/api/automation/resume') return send(res, 200, W.pauseAuto(false));
    if ((m = url.pathname.match(/^\/api\/triggers\/(g-[0-9a-f]{8})(\/[a-z]+)?$/))) {
      const id = m[1], sub = m[2] || '';
      if (req.method === 'GET' && sub === '/project') return send(res, 200, { ok: true, ...TR.project(id) });   // #129: read only
      if (req.method !== 'POST') return send(res, 404, { ok: false, error: 'not found' });
      const b = await readJson(req);
      if (sub === '') return send(res, 200, await TR.update(id, b));
      if (sub === '/enable') return send(res, 200, await TR.enable(id));
      if (sub === '/disable') return send(res, 200, TR.disable(id));
      if (sub === '/delete') return send(res, 200, TR.remove(id));
      if (sub === '/retry') return send(res, 200, TR.retry(id, b.issue));   // #131: a held project issue
      if (sub === '/dismiss') return send(res, 200, TR.dismissMissed(id));
      return send(res, 404, { ok: false, error: 'not found' });
    }
    // A file a turtle handed off in a run (#111), to read it from the run page: plain text only, never run as a page
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/wf-runs\/(r-[0-9a-f]{8})\/files\/([\w][\w.-]{0,127})$/))) {
      if (!W.runExists(m[1])) return send(res, 404, 'No such run.', 'text/plain');
      const v = Number(url.searchParams.get('v') || 0);
      const r = await sup({ op: 'artifact_fetch', group: m[1], name: m[2], version: Number.isInteger(v) && v >= 0 ? v : 0 });
      if (!r.ok) return send(res, 404, r.error || 'No such file.', 'text/plain');
      const text = E.redact(Buffer.from(r.b64, 'base64').toString('utf8'));
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff',
        'content-security-policy': "sandbox; default-src 'none'", 'content-disposition': `inline; filename="${m[2]}"` });
      return res.end(text);
    }
    if ((m = url.pathname.match(/^\/api\/wf-runs\/(r-[0-9a-f]{8})(\/[a-z-]+)?$/))) {
      const id = m[1], sub = m[2] || '';
      if (req.method === 'GET' && sub === '') return send(res, 200, { ok: true, run: await W.runView(id, E.redact) });
      if (req.method !== 'POST') return send(res, 404, { ok: false, error: 'not found' });
      const b = await readJson(req);
      if (sub === '/cancel') return send(res, 200, await W.cancel(id));
      if (sub === '/delete') return send(res, 200, await W.removeRun(id));
      if (sub === '/resume') { const r = await W.resume(id, b.note); return send(res, 200, { ok: true, ...r }); }
      if (sub === '/pause') return send(res, 200, await W.pauseByOwner(id));
      if (sub === '/approve') return send(res, 200, await W.approve(id, b.note, b.step));
      if (sub === '/send-back') return send(res, 200, await W.sendBack(id, b.note, b.step, b.target));
      if (sub === '/reject') return send(res, 200, await W.reject(id, b.note, b.step));
      return send(res, 404, { ok: false, error: 'not found' });
    }
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/runs\/([\w-]{1,64})$/))) {
      const row = q.get.get(m[1]);
      return row ? send(res, 200, { ok: true, run: row }) : send(res, 404, { ok: false, error: 'not found' });
    }
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/runs\/([\w-]{1,64})\/files\.tar$/))) {
      const row = q.tar.get(m[1]);
      if (!row || !row.files_tar) return send(res, 404, 'No output files.', 'text/plain');
      res.writeHead(200, { 'content-type': 'application/x-tar', 'content-disposition': `attachment; filename="${m[1]}-work.tar"` });
      return res.end(Buffer.from(row.files_tar));
    }
    return send(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    const status = e instanceof P.InputError ? 400 : e instanceof T.TurtleError || e instanceof B.BackupError || e instanceof M.ModelError || e instanceof X.ExtError ? e.status : 502;
    return send(res, status, { ok: false, error: String(e.message || e) });
  }
});

// ---------- browser terminal: /ws/attach?id=... ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  const id = url.searchParams.get('id') || '';
  const origin = req.headers.origin || '';
  // Only same-origin pages with a valid session may attach
  if (url.pathname !== '/ws/attach' || !authed(req) || !/^[\w-]{1,64}$/.test(id) ||
      (origin && origin !== `http://${req.headers.host}`)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const s = net.connect(SUP);
    let attached = false, pending = '';
    s.on('connect', () => s.write(JSON.stringify({ op: 'attach', id }) + '\n'));
    s.on('data', (d) => {
      if (attached) return ws.send(d);
      pending += d.toString('latin1');
      const i = pending.indexOf('\n');
      if (i < 0) return;
      let r; try { r = JSON.parse(pending.slice(0, i)); } catch { r = { ok: false, error: 'bad reply' }; }
      if (!r.ok) { ws.close(4000, String(r.error || 'attach failed').slice(0, 100)); return s.destroy(); }
      attached = true;
      if (Number.isInteger(r.rows) && Number.isInteger(r.cols)) ws.send(JSON.stringify({ size: { rows: r.rows, cols: r.cols } }));
      const rest = Buffer.from(pending.slice(i + 1), 'latin1');
      if (rest.length) ws.send(rest);
    });
    s.on('close', () => ws.close(1000, 'VM stopped'));
    s.on('error', () => ws.close(1011, 'supervisor connection failed'));
    // Enter in a turtle that asked the person is their answer (#104): "Needs you" clears without waiting for its report
    let lastEnter = 0;
    ws.on('message', (m) => {
      if (!attached) return;
      s.write(m);
      if (Date.now() - lastEnter > 3000 && (Buffer.isBuffer(m) ? m : Buffer.from(String(m))).includes(13)) {
        lastEnter = Date.now();
        T.typedInTerminal(id).catch(() => {});
      }
    });
    ws.on('close', () => s.destroy());
  });
});

server.listen(PORT, '127.0.0.1', () => console.log(`BT-MGMT: web app listening on 127.0.0.1:${PORT}`));
