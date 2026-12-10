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
const QUEUE_REASONS = new Set(['no_slot', 'memory']);  // refusals that clear by themselves: queue and retry
const PUBLIC = path.join(__dirname, 'public');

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
db.exec(`CREATE TABLE IF NOT EXISTS queue (
  profile_id TEXT PRIMARY KEY, rows INTEGER, cols INTEGER, created INTEGER, reason TEXT);`);
// Upgrade older databases: GitHub settings (ADR 0012), workspace instance (ADR 0016)
for (const col of ['github_repos TEXT', 'github_access TEXT', 'instance_id TEXT']) {
  const name = col.split(' ')[0];
  if (!db.prepare('PRAGMA table_info(profiles)').all().some((c) => c.name === name)) db.exec(`ALTER TABLE profiles ADD COLUMN ${col}`);
}
P.migrate(db);
const q = {
  insert: db.prepare('INSERT INTO runs (id, turtle, mode, task, status, created) VALUES (?, ?, ?, ?, ?, ?)'),
  running: db.prepare("SELECT id FROM runs WHERE status = 'running'"),
  finish: db.prepare(`UPDATE runs SET status = ?, finished = ?, exit_code = ?, answer = ?, console = ?,
                      files_tar = ?, files_list = ?, note = ? WHERE id = ?`),
  list: db.prepare(`SELECT id, turtle, mode, substr(task, 1, 200) AS task, status, created, finished, exit_code,
                    substr(answer, 1, 300) AS answer FROM runs ORDER BY created DESC LIMIT 200`),
  get: db.prepare('SELECT id, turtle, mode, task, status, created, finished, exit_code, answer, console, files_list, note FROM runs WHERE id = ?'),
  tar: db.prepare('SELECT files_tar FROM runs WHERE id = ?'),
  profList: db.prepare(`SELECT p.id, p.name, p.description, p.role, p.kind, p.example_id, p.github_repos, p.github_access, p.mem_mb, p.updated,
      (SELECT count(*) FROM profile_files f WHERE f.profile_id = p.id) AS file_count,
      (SELECT reason FROM queue qu WHERE qu.profile_id = p.id) AS queued
    FROM profiles p ORDER BY p.name COLLATE NOCASE`),
  setInstance: db.prepare('UPDATE profiles SET instance_id = ? WHERE id = ?'),
  enqueue: db.prepare('INSERT INTO queue (profile_id, rows, cols, created, reason) VALUES (?, ?, ?, ?, ?) ON CONFLICT (profile_id) DO UPDATE SET reason = excluded.reason'),
  queued: db.prepare('SELECT * FROM queue ORDER BY created'),
  dequeue: db.prepare('DELETE FROM queue WHERE profile_id = ?'),
  profGet: db.prepare('SELECT * FROM profiles WHERE id = ?'),
  profInsert: db.prepare(`INSERT INTO profiles (id, name, description, role, responsibilities, instructions, info_sources,
    agents_md, mem_mb, workspace_gb, model, thinking, tools, github_repos, github_access, kind, example_id, created, updated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  profUpdate: db.prepare(`UPDATE profiles SET name = ?, description = ?, role = ?, responsibilities = ?, instructions = ?,
    info_sources = ?, agents_md = ?, mem_mb = ?, workspace_gb = ?, model = ?, thinking = ?, tools = ?, github_repos = ?,
    github_access = ?, updated = ? WHERE id = ?`),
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
    p.workspace_gb, p.model, p.thinking, JSON.stringify(p.tools), p.github_repos.join('\n'), p.github_access, kind, exampleId, now, now);
  return id;
}
function insertFiles(id, files) { for (const f of files) q.fileUpsert.run(id, f.name, f.data, f.data.length); }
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
      const i = buf.indexOf('\n');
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
    if (!r.ok) { q.finish.run('lost', Date.now(), null, null, null, null, null, r.error || 'unknown', id); continue; }
    if (!r.done) continue;
    let tar = r.tar_b64 ? Buffer.from(r.tar_b64, 'base64') : null;
    let note = r.note || null;
    if (tar && tar.length > MAX_STORED_TAR) { tar = null; note = (note ? note + '; ' : '') + 'output files too large to keep'; }
    const failed = r.state === 'failed' || (r.mode === 'job' && r.exit_code !== 0);
    q.finish.run(failed ? 'failed' : 'done', r.ended || Date.now(),
      r.exit_code ?? null, r.answer ?? null, r.console ?? null, tar, JSON.stringify(tar ? tarNames(tar) : []), note, id);
  }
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

// ---------- profile instances and the launch queue (ADR 0016) ----------
// Each profile has one durable workspace instance on the host. A launch the host refuses for lack of a slot or
// memory is queued here (it survives restarts) and retried in order when capacity returns.
const groupOf = (pid) => 'p-' + pid.slice(0, 38);
function profileLaunch(prof, rows, cols) {
  const files = q.filesData.all(prof.id).map((f) => ({ name: f.name, b64: Buffer.from(f.data).toString('base64') }));
  const repos = P.reposOf(prof);
  return sup({ op: 'launch', turtle: 'pi-base', mode: 'interactive', mem_mb: prof.mem_mb || DEFAULT_MEM,
    rows, cols, files, instance: prof.instance_id,
    profile: { id: prof.id, name: prof.name, append_system: P.composeSystem(prof), agents_md: prof.agents_md || '',
      settings: P.settingsOf(prof),
      github: repos.length ? { repos, access: prof.github_access || 'write' } : null } });
}
async function ensureInstance(prof) {
  if (prof.instance_id) {
    const l = await sup({ op: 'instance_list' });
    if ((l.instances || []).some((i) => i.id === prof.instance_id)) return prof;
  }
  const r = await sup({ op: 'instance_create', size_gb: prof.workspace_gb || WORKSPACE_GB, group: groupOf(prof.id) });
  if (!r.ok) throw new Error(r.error || 'could not create the workspace');
  q.setInstance.run(r.instance.id, prof.id);
  return { ...prof, instance_id: r.instance.id };
}
async function startProfile(id, rows, cols) {
  let prof = q.profGet.get(id);
  if (!prof) return { ok: false, error: 'no such profile' };
  prof = await ensureInstance(prof);
  const r = await profileLaunch(prof, rows, cols);
  if (r.ok) { q.dequeue.run(id); q.insert.run(r.id, prof.name, 'profile', prof.description || '', 'running', Date.now()); }
  return r;
}
let draining = false;
async function drainQueue() {
  if (draining) return;
  draining = true;
  try {
    for (const item of q.queued.all()) {
      let r;
      try { r = await startProfile(item.profile_id, item.rows || 24, item.cols || 80); } catch (e) { r = { ok: false, error: String(e.message || e) }; }
      if (r.ok || r.reason === 'instance_busy') { q.dequeue.run(item.profile_id); continue; }
      if (QUEUE_REASONS.has(r.reason)) { q.enqueue.run(item.profile_id, item.rows, item.cols, item.created, r.reason); break; }
      q.dequeue.run(item.profile_id);
      console.log(`BT-MGMT: queued start of ${item.profile_id} dropped: ${r.error}`);
    }
  } finally { draining = false; }
}
setInterval(() => drainQueue().catch(() => {}), 10000);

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
      return send(res, r.ok ? 200 : 400, githubPage(r.ok
        ? `<h1>GitHub App created</h1><p>The app <b>${escHtml(r.app)}</b> exists and its key is stored on this computer only.</p>
           <p><b>Next:</b> install it on the repositories turtles may use. Choose <i>Only select repositories</i> to set a hard limit.</p>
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
      const [list, cred] = await Promise.all([sup({ op: 'list' }), sup({ op: 'cred_status' })]);
      return send(res, 200, { ok: true, turtles: list.turtles || [], vms: list.vms || [], slots: list.slots, cred: cred,
        capacity: list.capacity || null, models: list.models || [], tools: list.tools || P.TOOLS,
        mem_max: (list.limits && list.limits.vm_mem_max_mb) || 2048 });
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
    if (req.method === 'POST' && url.pathname === '/api/github/manifest') return send(res, 200, await sup({ op: 'github_manifest' }));
    if (req.method === 'POST' && url.pathname === '/api/github/disconnect') return send(res, 200, await sup({ op: 'github_disconnect' }));
    if (req.method === 'POST' && url.pathname === '/api/cred/disconnect') return send(res, 200, await sup({ op: 'cred_disconnect' }));
    if (req.method === 'GET' && url.pathname === '/api/cred') return send(res, 200, await sup({ op: 'cred_status' }));
    let m;
    // ----- profiles -----
    if (req.method === 'GET' && url.pathname === '/api/profiles') return send(res, 200, { ok: true, profiles: q.profList.all() });
    if (req.method === 'POST' && url.pathname === '/api/profiles') {
      const b = await readJson(req);
      const p = P.check(b);
      const now = Date.now();
      if (b.id) {
        const old = q.profGet.get(b.id);
        if (!old) return send(res, 404, { ok: false, error: 'no such profile' });
        const other = q.profByName.get(p.name);
        if (other && other.id !== b.id) return send(res, 400, { ok: false, field: 'name', error: `Another profile is already called "${p.name}". Choose a different name.` });
        const need = approvalNeeded(old, p, b.approve_access);
        if (need) return send(res, 409, need);
        q.profUpdate.run(p.name, p.role, p.role, p.responsibilities, p.instructions, p.info_sources, p.agents_md, p.mem,
          p.workspace_gb, p.model, p.thinking, JSON.stringify(p.tools), p.github_repos.join('\n'), p.github_access, now, b.id);
        return send(res, 200, { ok: true, id: b.id });
      }
      if (q.profByName.get(p.name)) return send(res, 400, { ok: false, field: 'name', error: `Another profile is already called "${p.name}". Choose a different name.` });
      const need = approvalNeeded(null, p, b.approve_access);
      if (need) return send(res, 409, need);
      return send(res, 200, { ok: true, id: insertProfile(p) });
    }
    if (req.method === 'POST' && url.pathname === '/api/profiles/examples') return send(res, 200, { ok: true, added: addExamples() });
    if (req.method === 'POST' && url.pathname === '/api/profiles/import') {
      const b = await readJson(req);
      const { fields, files } = P.parseExport(b.data);
      fields.name = uniqueName(fields.name);
      const need = approvalNeeded(null, fields, b.approve_access);
      if (need) return send(res, 409, need);
      const id = insertProfile(fields);
      insertFiles(id, files);
      return send(res, 200, { ok: true, id, name: fields.name });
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
        return send(res, 200, { ok: true, profile: { ...prof, ...P.settingsOf(prof), github_repos: P.reposOf(prof), files: q.filesOf.all(id) } });
      }
      if (req.method === 'GET' && sub === '/export') {
        const body = JSON.stringify(P.toExport(prof, q.filesData.all(id)), null, 2);
        res.writeHead(200, { 'content-type': 'application/json', 'content-disposition': `attachment; filename="${id}.box-turtle-profile.json"`, 'cache-control': 'no-store' });
        return res.end(body);
      }
      if (req.method === 'POST' && sub === '/duplicate') {
        // A copy never inherits GitHub access: granting it to the new profile needs its own approval
        const p = P.check({ ...prof, ...P.settingsOf(prof), mem_mb: prof.mem_mb, name: uniqueName(`${prof.name} (copy)`), github_repos: [] });
        const nid = insertProfile(p);
        insertFiles(nid, q.filesData.all(id));
        return send(res, 200, { ok: true, id: nid, name: p.name });
      }
      if (req.method === 'POST' && sub === '/delete') {
        if (prof.instance_id) {
          const r = await sup({ op: 'instance_delete', id: prof.instance_id });
          if (!r.ok && r.reason === 'instance_busy') return send(res, 409, { ok: false, error: 'Stop the turtle before deleting its profile.' });
        }
        await sup({ op: 'artifact_delete', group: groupOf(id) });
        q.dequeue.run(id); q.filesDeleteAll.run(id); q.profDelete.run(id);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && sub === '/dequeue') { q.dequeue.run(id); return send(res, 200, { ok: true }); }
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
      if (req.method === 'POST' && sub === '/start') {
        const b = await readJson(req);
        const r = await startProfile(id, b.rows, b.cols);
        if (!r.ok && r.running_id) return send(res, 200, { ok: true, id: r.running_id, already_running: true });
        if (!r.ok && QUEUE_REASONS.has(r.reason)) {
          q.enqueue.run(id, b.rows || 24, b.cols || 80, Date.now(), r.reason);
          return send(res, 200, { ok: true, queued: true, reason: r.reason, message: r.error });
        }
        return send(res, r.ok ? 200 : 400, r);
      }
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
    return send(res, e instanceof P.InputError ? 400 : 502, { ok: false, error: String(e.message || e) });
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
      const rest = Buffer.from(pending.slice(i + 1), 'latin1');
      if (rest.length) ws.send(rest);
    });
    s.on('close', () => ws.close(1000, 'VM stopped'));
    s.on('error', () => ws.close(1011, 'supervisor connection failed'));
    ws.on('message', (m) => { if (attached) s.write(m); });
    ws.on('close', () => s.destroy());
  });
});

server.listen(PORT, '127.0.0.1', () => console.log(`BT-MGMT: web app listening on 127.0.0.1:${PORT}`));
