// Which model a turtle uses, and the OpenAI-compatible connections it can come from. See dev ADR 0033.
// The connections themselves (base URL, API key, streams at once) live on the host (bt-inference.py); central command
// keeps their models and the settings the person gave each model, and never sees a key.
// Choice: the turtle's own, else its profile's, else the default. "openai" is the built-in ChatGPT sign-in, where an
// empty model means Pi chooses. A task's choice is pinned to its Pi session, so Resume and recovery use the same one.
'use strict';

const BUILTIN = 'openai';
const CONN_RE = /^c-[0-9a-f]{8}$/;
const OPENAI_MODEL_RE = /^[A-Za-z0-9._-]{1,80}$/;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const COMPAT_BOOL = ['supportsStore', 'supportsDeveloperRole', 'supportsReasoningEffort', 'supportsUsageInStreaming',
  'supportsFinishReason', 'requiresToolResultName', 'requiresAssistantAfterToolResult', 'requiresNonNullAssistantContent',
  'requiresToolsWithToolHistory', 'requiresThinkingAsText', 'requiresReasoningContentOnAssistantMessages', 'supportsStrictMode',
  'sendSessionAffinityHeaders'];
const COMPAT_ENUM = {
  maxTokensField: ['max_completion_tokens', 'max_tokens'],
  thinkingFormat: ['openai', 'openrouter', 'deepseek', 'together', 'zai', 'qwen', 'chat-template', 'qwen-chat-template', 'string-thinking'],
  thinkingTokenBudgetField: ['thinking_token_budget', 'thinking_budget', 'thinking_budget_tokens'],
  promptCacheKeyMode: ['auto', 'enabled', 'disabled'],
};
const SOURCES = ['turtle', 'profile', 'default'];

class ModelError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

const isInt = (v) => Number.isInteger(v) && typeof v === 'number';
// A model's settings as the person gave them (the host checks them again at launch)
function checkMeta(m) {
  if (m == null) return {};
  if (typeof m !== 'object' || Array.isArray(m)) throw new ModelError('Model settings must be an object.');
  const out = {};
  for (const [k, lo, hi, label] of [['contextWindow', 1024, 1e8, 'Context window'], ['maxTokens', 256, 1e7, 'Max output']]) {
    if (m[k] == null || m[k] === '') continue;
    const v = Number(m[k]);
    if (!isInt(v) || v < lo || v > hi) throw new ModelError(`${label}: a whole number of tokens from ${lo} to ${hi}.`);
    out[k] = v;
  }
  if (m.reasoning != null) {
    if (typeof m.reasoning !== 'boolean') throw new ModelError('Reasoning: yes or no.');
    out.reasoning = m.reasoning;
  }
  if (m.compat != null) {
    if (typeof m.compat !== 'object' || Array.isArray(m.compat)) throw new ModelError('Compatibility settings must be an object.');
    const c = {};
    for (const [k, v] of Object.entries(m.compat)) {
      if (COMPAT_BOOL.includes(k) && typeof v === 'boolean') c[k] = v;
      else if (COMPAT_ENUM[k] && COMPAT_ENUM[k].includes(v)) c[k] = v;
      else if (k === 'chatTemplateKwargs' && v && typeof v === 'object' && !Array.isArray(v) && JSON.stringify(v).length <= 2000) c[k] = v;
      else if (k === 'vllmPriority' && isInt(v) && v >= -1000 && v <= 1000) c[k] = v;
      else throw new ModelError(`Compatibility: "${k}" isn't a setting Box Turtle passes to Pi, or its value is wrong.`);
    }
    if (Object.keys(c).length) out.compat = c;
  }
  const extra = Object.keys(m).filter((k) => !['contextWindow', 'maxTokens', 'reasoning', 'compat'].includes(k));
  if (extra.length) throw new ModelError(`Model settings: unknown field "${extra[0]}".`);
  return out;
}

module.exports = function models({ db, sup, q, ev = () => {} }) {
  db.exec(`
CREATE TABLE IF NOT EXISTS connections (id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS conn_models (conn_id TEXT NOT NULL, model_id TEXT NOT NULL, source TEXT NOT NULL,
  listed INTEGER DEFAULT 1, reported_context INTEGER, meta TEXT, status TEXT DEFAULT 'untested', checked_at INTEGER, detail TEXT,
  added INTEGER, PRIMARY KEY (conn_id, model_id));
CREATE TABLE IF NOT EXISTS model_pins (session TEXT PRIMARY KEY, conn TEXT NOT NULL, model TEXT NOT NULL, source TEXT NOT NULL,
  created INTEGER);`);
  // The last refresh of a connection's model list: when, and what went wrong (for its status on the page)
  const connCols = db.prepare('PRAGMA table_info(connections)').all().map((c) => c.name);
  for (const col of ['refreshed INTEGER', 'refresh_error TEXT']) if (!connCols.includes(col.split(' ')[0])) db.exec(`ALTER TABLE connections ADD COLUMN ${col}`);
  const s = {
    names: db.prepare('SELECT id, name, refreshed, refresh_error FROM connections'),
    refreshed: db.prepare('UPDATE connections SET refreshed = ?, refresh_error = ? WHERE id = ?'),
    nameSet: db.prepare('INSERT INTO connections (id, name) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name'),
    nameDel: db.prepare('DELETE FROM connections WHERE id = ?'),
    models: db.prepare('SELECT * FROM conn_models WHERE conn_id = ? ORDER BY model_id COLLATE NOCASE'),
    model: db.prepare('SELECT * FROM conn_models WHERE conn_id = ? AND model_id = ?'),
    modelsDel: db.prepare('DELETE FROM conn_models WHERE conn_id = ?'),
    modelDel: db.prepare('DELETE FROM conn_models WHERE conn_id = ? AND model_id = ?'),
    discovered: db.prepare(`INSERT INTO conn_models (conn_id, model_id, source, listed, reported_context, added) VALUES (?, ?, 'discovered', 1, ?, ?)
      ON CONFLICT (conn_id, model_id) DO UPDATE SET listed = 1, reported_context = excluded.reported_context`),
    unlist: db.prepare('UPDATE conn_models SET listed = 0 WHERE conn_id = ?'),
    manual: db.prepare(`INSERT INTO conn_models (conn_id, model_id, source, listed, meta, added) VALUES (?, ?, 'manual', 0, ?, ?)`),
    setMeta: db.prepare("UPDATE conn_models SET meta = ?, status = 'untested', detail = NULL, checked_at = NULL WHERE conn_id = ? AND model_id = ?"),
    pinGet: db.prepare('SELECT * FROM model_pins WHERE session = ?'),
    pinSet: db.prepare('INSERT OR IGNORE INTO model_pins (session, conn, model, source, created) VALUES (?, ?, ?, ?, ?)'),
    checked: db.prepare('UPDATE conn_models SET status = ?, detail = ?, checked_at = ? WHERE conn_id = ? AND model_id = ?'),
  };
  // On tables turtles.js creates (after this module, on a fresh install): prepared when first used
  const later = {};
  const lazy = (k, sql) => Object.defineProperty(s, k, { get: () => (later[k] ||= db.prepare(sql)) });
  lazy('pinPrune', `DELETE FROM model_pins WHERE created < ? AND session NOT IN (SELECT coalesce(session, id) FROM tasks
      WHERE state IN ('queued', 'starting', 'working', 'blocked', 'interrupted'))`);
  lazy('usersProfile', 'SELECT id, name FROM profiles WHERE model_conn = ? AND (? IS NULL OR model = ?)');
  lazy('usersTurtle', 'SELECT id, name FROM turtles WHERE model_conn = ? AND (? IS NULL OR model_id = ?)');
  // Active tasks keep the model they started with, so it can't be removed under them
  lazy('usersTask', `SELECT k.id, k.title AS name FROM tasks k JOIN model_pins p ON p.session = coalesce(k.session, k.id)
      WHERE p.conn = ? AND (? IS NULL OR p.model = ?) AND k.state IN ('queued', 'starting', 'working', 'blocked', 'interrupted')`);
  const meta = (k) => (q.metaGet.get(k) || {}).value;
  const nameOf = (conn) => (conn === BUILTIN ? 'ChatGPT' : (s.names.all().find((x) => x.id === conn) || {}).name || 'a removed connection');

  // ---------- the default ----------
  function getDefault() {
    const conn = meta('model_default_conn') || BUILTIN;
    return { conn, model: meta('model_default_model') || '' };
  }
  function setDefault(b) {
    const sel = checkSel(b, false);
    q.metaSet.run('model_default_conn', sel.conn); q.metaSet.run('model_default_model', sel.model);
    ev('connection', `Default model: ${label(sel)}`);
    return { ...sel, source: 'default' };
  }

  // A choice {conn, model} as the person (or a file) gives it. allowNone: null means "inherit".
  function checkSel(b, allowNone) {
    const conn = b && b.conn != null && b.conn !== '' ? String(b.conn) : null;
    if (!conn) {
      if (allowNone) return null;
      throw new ModelError('Choose a model connection.');
    }
    const model = String((b && b.model) || '').trim();
    if (conn === BUILTIN) {
      if (model && !OPENAI_MODEL_RE.test(model)) throw new ModelError('ChatGPT model: letters, digits, dots, dashes and underscores only (or empty: automatic).');
      return { conn, model };
    }
    if (!CONN_RE.test(conn)) throw new ModelError('No such model connection.');
    if (!s.names.all().some((x) => x.id === conn)) throw new ModelError('That model connection no longer exists.');
    if (!model) throw new ModelError(`Choose a model of ${nameOf(conn)}.`);
    if (!s.model.get(conn, model)) throw new ModelError(`${nameOf(conn)} has no model "${model}": refresh its models or add the model id on the Connections page.`);
    return { conn, model };
  }
  const label = (sel) => (sel.conn === BUILTIN ? `ChatGPT, ${sel.model || 'automatic'}` : `${sel.model} on ${nameOf(sel.conn)}`);

  // ---------- resolution ----------
  function resolve(tu, prof) {
    if (tu && tu.model_conn) return { conn: tu.model_conn, model: tu.model_id || '', source: 'turtle' };
    if (prof && prof.model_conn) return { conn: prof.model_conn, model: prof.model || '', source: 'profile' };
    return { ...getDefault(), source: 'default' };
  }
  // What a launch uses: the session's pinned choice if it has one, else the current one (pinned for a session)
  function forLaunch(tu, prof, session) {
    if (session) {
      const p = s.pinGet.get(session);
      if (p) return { conn: p.conn, model: p.model, source: p.source, pinned: true };
    }
    const sel = resolve(tu, prof);
    if (session && !problem(sel)) s.pinSet.run(session, sel.conn, sel.model, sel.source, Date.now());
    return sel;
  }
  const pinned = (session) => { const p = session && s.pinGet.get(session); return p ? { conn: p.conn, model: p.model, source: p.source } : null; };
  // Why this choice can't start a turtle, in words the person can act on (null: it can)
  function problem(sel) {
    if (sel.conn === BUILTIN) return null;
    const where = { turtle: "this turtle's model", profile: "its profile's model", default: 'the default model (Settings)' }[sel.source] || 'its model';
    if (!s.names.all().some((x) => x.id === sel.conn)) return `The model connection of ${where} was removed. Choose another model there.`;
    if (!s.model.get(sel.conn, sel.model)) return `${nameOf(sel.conn)} has no model "${sel.model}" any more (${where}). Add it again on the Connections page or choose another model.`;
    return null;
  }
  // The model part of the settings sent to the supervisor
  function settingsFor(sel) {
    if (sel.conn === BUILTIN) return { connection: BUILTIN, model: sel.model };
    const row = s.model.get(sel.conn, sel.model);
    return { connection: sel.conn, model: sel.model, model_meta: row && row.meta ? JSON.parse(row.meta) : {} };
  }
  const describe = (sel) => (sel ? { conn: sel.conn, conn_name: nameOf(sel.conn), model: sel.model, source: sel.source || null, label: label(sel) } : null);

  // ---------- connections ----------
  function rowView(r) {
    let detail = null;
    try { detail = r.detail ? JSON.parse(r.detail) : null; } catch { detail = null; }
    const live = checks.get(`${r.conn_id}\n${r.model_id}`);
    return { id: r.model_id, source: r.source, listed: !!r.listed, reported_context: r.reported_context,
      meta: r.meta ? JSON.parse(r.meta) : {}, status: r.status || 'untested', checked_at: r.checked_at, check: detail,
      checking: !!(live && live.running), check_error: live && !live.running ? live.error : null };
  }

  // ---------- Check model (ADR 0033): a short-lived turtle runs Pi once against the model ----------
  // Runs in the background (up to about 4 minutes); the page sees "checking" and then the result. One at a time.
  const checks = new Map();   // "conn\nmodel" -> {running, error}
  function check(conn, model) {
    if (!CONN_RE.test(conn) || !s.names.all().some((x) => x.id === conn)) throw new ModelError('No such model connection.', 404);
    if (!s.model.get(conn, model)) throw new ModelError('No such model.', 404);
    if ([...checks.values()].some((c) => c.running)) throw new ModelError('Another model is being checked. Try again when it has finished.', 409);
    const key = `${conn}\n${model}`;
    checks.set(key, { running: true, error: null });
    const sel = { conn, model };
    (async () => {
      let r;
      try { r = await sup({ op: 'conn_probe', settings: settingsFor(sel) }, 300000); } catch (e) { r = { ok: false, error: e.message }; }
      if (!r.ok) { checks.set(key, { running: false, error: r.error || 'the check could not run' }); return; }
      checks.delete(key);
      if (!s.model.get(conn, model)) return;   // removed meanwhile
      const v = r.result;
      s.checked.run(v.ok ? 'compatible' : 'incompatible', JSON.stringify(v), Date.now(), conn, model);
      const failed = (v.steps || []).find((x) => x.pass === false);
      ev('connection', v.ok ? `Check model: ${label(sel)} works with Pi` : `Check model: ${label(sel)} failed: ${failed ? `${failed.name.toLowerCase()}: ${failed.detail}` : 'no result'}`,
        v.ok ? {} : { level: 'attention' });
    })();
    return { ok: true, checking: true };
  }
  async function list() {
    const r = await sup({ op: 'conn_list' });
    if (!r.ok) throw new ModelError(r.error || 'could not list the model connections', 502);
    const known = new Set();
    for (const c of r.connections) { s.nameSet.run(c.id, c.name); known.add(c.id); }
    for (const x of s.names.all()) if (!known.has(x.id)) { s.nameDel.run(x.id); s.modelsDel.run(x.id); }   // removed on the host
    const mine = Object.fromEntries(s.names.all().map((x) => [x.id, x]));
    return r.connections.map((c) => ({ ...c, models: s.models.all(c.id).map(rowView), used_by: usersOf(c.id),
      refreshed: mine[c.id].refreshed || null, refresh_error: mine[c.id].refresh_error || null }));
  }
  async function put(b) {
    const body = { op: 'conn_put', id: b.id || null, name: b.name, base_url: b.base_url,
      max_streams: b.max_streams == null || b.max_streams === '' ? null : Number(b.max_streams) };
    if (typeof b.key === 'string') body.key = b.key;   // absent: keep; "": remove
    const r = await sup(body);
    if (!r.ok) throw new ModelError(r.error);
    s.nameSet.run(r.connection.id, r.connection.name);
    ev('connection', b.id ? `Changed the model connection ${r.connection.name}` : `Added the model connection ${r.connection.name} (${r.connection.base_url})`);
    return r.connection;
  }
  function usersOf(conn, model = null) {
    const out = [];
    const d = getDefault();
    if (d.conn === conn && (model == null || d.model === model)) out.push({ kind: 'default', name: 'the default model' });
    for (const p of s.usersProfile.all(conn, model, model)) out.push({ kind: 'profile', id: p.id, name: p.name });
    for (const t of s.usersTurtle.all(conn, model, model)) out.push({ kind: 'turtle', id: t.id, name: t.name });
    for (const k of s.usersTask.all(conn, model, model)) out.push({ kind: 'task', id: k.id, name: `"${k.name}"` });
    return out;
  }
  function inUse(conn, model, what) {
    const u = usersOf(conn, model);
    if (u.length) throw new ModelError(`${what} is used by ${u.slice(0, 4).map((x) => (x.kind === 'default' ? x.name : `the ${x.kind} ${x.name}`)).join(', ')}${u.length > 4 ? ` and ${u.length - 4} more` : ''}. Choose another model there first.`, 409);
  }
  async function remove(conn) {
    if (!CONN_RE.test(conn)) throw new ModelError('No such model connection.', 404);
    const name = nameOf(conn);
    inUse(conn, null, name);
    const r = await sup({ op: 'conn_delete', id: conn });
    if (!r.ok) throw new ModelError(r.error);
    s.nameDel.run(conn); s.modelsDel.run(conn);
    ev('connection', `Removed the model connection ${name}`);
    return { ok: true };
  }
  async function discover(conn) {
    if (!CONN_RE.test(conn)) throw new ModelError('No such model connection.', 404);
    const r = await sup({ op: 'conn_discover', id: conn }, 30000);
    const now = Date.now();
    if (!r.ok) { s.refreshed.run(now, r.error, conn); return { ok: false, kind: r.kind, error: `${nameOf(conn)}: ${r.error}` }; }
    s.refreshed.run(now, null, conn);
    db.exec('BEGIN');
    try {
      s.unlist.run(conn);
      for (const m of r.models) s.discovered.run(conn, m.id, m.context ?? null, now);
    } finally { db.exec('COMMIT'); }
    return { ok: true, models: s.models.all(conn).map(rowView) };
  }
  function addModel(conn, b) {
    if (!s.names.all().some((x) => x.id === conn)) throw new ModelError('No such model connection.', 404);
    const id = String(b.model || '').trim();
    if (!MODEL_ID_RE.test(id)) throw new ModelError('Model id: as the server names it, e.g. qwen2.5-coder:7b or Qwen/Qwen2.5-7B-Instruct (up to 200 characters).');
    if (s.model.get(conn, id)) throw new ModelError(`${nameOf(conn)} already has the model ${id}.`);
    s.manual.run(conn, id, JSON.stringify(checkMeta(b.meta)), Date.now());
    return rowView(s.model.get(conn, id));
  }
  function setModelMeta(conn, model, m) {
    if (!s.model.get(conn, model)) throw new ModelError('No such model.', 404);
    s.setMeta.run(JSON.stringify(checkMeta(m)), conn, model);   // new settings: the last check no longer applies
    return rowView(s.model.get(conn, model));
  }
  function removeModel(conn, model) {
    if (!s.model.get(conn, model)) throw new ModelError('No such model.', 404);
    inUse(conn, model, `The model ${model}`);
    s.modelDel.run(conn, model);
    return { ok: true };
  }

  return { BUILTIN, ModelError, checkSel, checkMeta, getDefault, setDefault, resolve, forLaunch, pinned, problem, settingsFor, describe, label,
    list, put, remove, discover, addModel, setModelMeta, removeModel, usersOf, check, nameOf, prune: () => s.pinPrune.run(Date.now() - 7 * 86400000),
    SOURCES };
};
module.exports.checkMeta = checkMeta;
module.exports.MODEL_ID_RE = MODEL_ID_RE;
module.exports.OPENAI_MODEL_RE = OPENAI_MODEL_RE;
