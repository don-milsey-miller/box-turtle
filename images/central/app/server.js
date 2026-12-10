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

const PORT = 8080;
const SUP = { host: '127.0.0.1', port: 9000 };
const DATA = process.env.BT_DATA || '/data';
const TOKEN = process.env.BT_APP_TOKEN || '';
const MAX_BODY = 15 * 1024 * 1024;          // requests with input files (10 MB as base64)
const MAX_PROFILE_FILES = 10 * 1024 * 1024; // per profile
const MAX_PROMPT = 100000;
const MAX_STORED_TAR = 20 * 1024 * 1024;    // per job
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
// Upgrade older databases: GitHub settings per profile (ADR 0012)
for (const col of ['github_repos TEXT', 'github_access TEXT']) {
  const name = col.split(' ')[0];
  if (!db.prepare('PRAGMA table_info(profiles)').all().some((c) => c.name === name)) db.exec(`ALTER TABLE profiles ADD COLUMN ${col}`);
}
const q = {
  insert: db.prepare('INSERT INTO runs (id, turtle, mode, task, status, created) VALUES (?, ?, ?, ?, ?, ?)'),
  running: db.prepare("SELECT id FROM runs WHERE status = 'running'"),
  finish: db.prepare(`UPDATE runs SET status = ?, finished = ?, exit_code = ?, answer = ?, console = ?,
                      files_tar = ?, files_list = ?, note = ? WHERE id = ?`),
  list: db.prepare(`SELECT id, turtle, mode, substr(task, 1, 200) AS task, status, created, finished, exit_code,
                    substr(answer, 1, 300) AS answer FROM runs ORDER BY created DESC LIMIT 200`),
  get: db.prepare('SELECT id, turtle, mode, task, status, created, finished, exit_code, answer, console, files_list, note FROM runs WHERE id = ?'),
  tar: db.prepare('SELECT files_tar FROM runs WHERE id = ?'),
  profList: db.prepare(`SELECT p.id, p.name, p.description, p.mem_mb, p.updated,
      (SELECT count(*) FROM profile_files f WHERE f.profile_id = p.id) AS file_count
    FROM profiles p ORDER BY p.name COLLATE NOCASE`),
  profGet: db.prepare('SELECT * FROM profiles WHERE id = ?'),
  profInsert: db.prepare('INSERT INTO profiles (id, name, description, append_system, agents_md, mem_mb, github_repos, github_access, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  profUpdate: db.prepare('UPDATE profiles SET name = ?, description = ?, append_system = ?, agents_md = ?, mem_mb = ?, github_repos = ?, github_access = ?, updated = ? WHERE id = ?'),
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
function checkProfile(b) {
  const name = String(b.name || '').trim();
  if (!name || name.length > 60) throw new Error('Name: 1 to 60 characters.');
  for (const k of ['append_system', 'agents_md', 'description']) {
    if (b[k] != null && (typeof b[k] !== 'string' || b[k].length > MAX_PROMPT)) throw new Error(`${k}: text up to ${MAX_PROMPT} characters.`);
  }
  const mem = Number(b.mem_mb || 256);
  if (!Number.isInteger(mem) || mem < 128 || mem > 1024) throw new Error('Memory: 128 to 1024 MB.');
  const repos = String(b.github_repos || '').split(/[\s,]+/).map((r) => r.trim()).filter(Boolean);
  if (repos.length > 20) throw new Error('GitHub: at most 20 repositories per profile.');
  for (const r of repos) if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(r)) throw new Error(`GitHub: "${r}" is not owner/name.`);
  const access = repos.length ? (b.github_access === 'read' ? 'read' : 'write') : '';
  return { name, description: b.description || '', append_system: b.append_system || '', agents_md: b.agents_md || '', mem,
    github_repos: [...new Set(repos)].join('\n'), github_access: access };
}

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
    q.finish.run(r.exit_code === 0 || r.mode !== 'job' ? 'done' : 'failed', r.ended || Date.now(),
      r.exit_code ?? null, r.answer ?? null, r.console ?? null, tar, JSON.stringify(r.files || []), note, id);
  }
}
setInterval(() => collect().catch(() => {}), 2000);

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
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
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
      return send(res, 200, { ok: true, turtles: list.turtles || [], vms: list.vms || [], slots: list.slots, cred: cred });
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
    let m;
    // ----- profiles -----
    if (req.method === 'GET' && url.pathname === '/api/profiles') return send(res, 200, { ok: true, profiles: q.profList.all() });
    if (req.method === 'POST' && url.pathname === '/api/profiles') {
      const b = await readJson(req);
      const p = checkProfile(b);
      const now = Date.now();
      if (b.id) {
        if (!q.profGet.get(b.id)) return send(res, 404, { ok: false, error: 'no such profile' });
        q.profUpdate.run(p.name, p.description, p.append_system, p.agents_md, p.mem, p.github_repos, p.github_access, now, b.id);
        return send(res, 200, { ok: true, id: b.id });
      }
      let id = slug(p.name) || 'profile';
      if (!/^[a-z0-9]/.test(id)) id = 'p-' + id;
      for (let i = 2; q.profGet.get(id); i++) id = `${slug(p.name).slice(0, 36)}-${i}`;
      q.profInsert.run(id, p.name, p.description, p.append_system, p.agents_md, p.mem, p.github_repos, p.github_access, now, now);
      return send(res, 200, { ok: true, id });
    }
    if ((m = url.pathname.match(/^\/api\/profiles\/([a-z0-9-]{1,40})(\/[a-z-\/]+)?$/))) {
      const id = m[1], sub = m[2] || '';
      const prof = q.profGet.get(id);
      if (!prof) return send(res, 404, { ok: false, error: 'no such profile' });
      if (req.method === 'GET' && sub === '') return send(res, 200, { ok: true, profile: { ...prof, files: q.filesOf.all(id) } });
      if (req.method === 'POST' && sub === '/delete') {
        q.filesDeleteAll.run(id); q.profDelete.run(id);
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
      if (req.method === 'POST' && sub === '/start') {
        const b = await readJson(req);
        const files = q.filesData.all(id).map((f) => ({ name: f.name, b64: Buffer.from(f.data).toString('base64') }));
        const r = await sup({ op: 'launch', turtle: 'pi-base', mode: 'interactive', mem_mb: prof.mem_mb || 256,
          rows: b.rows, cols: b.cols, files,
          profile: { id, name: prof.name, append_system: prof.append_system || '', agents_md: prof.agents_md || '',
            github: prof.github_repos ? { repos: prof.github_repos.split('\n').filter(Boolean), access: prof.github_access || 'write' } : null } });
        if (!r.ok && r.running_id) return send(res, 200, { ok: true, id: r.running_id, already_running: true });
        if (r.ok) q.insert.run(r.id, prof.name, 'profile', prof.description || '', 'running', Date.now());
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
    return send(res, 502, { ok: false, error: String(e.message || e) });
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
