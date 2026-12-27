// Turtle profiles: storage, validation, the instructions a turtle gets, access approval, examples, import/export.
// See dev ADR 0019 and docs/profile-format.md.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const R = require('./repoid.js');

const FORMAT = 'box-turtle-profile';
// 2: "model" may name a model server (#44); 3: "capabilities" (ADR 0034); 4: "repositories" with GitLab projects
// (ADR 0045). Written at the lowest version that holds it
const FORMAT_VERSION = 4;
const READS = [1, 2, 3, 4];
const MAX_TEXT = 100000;
const MAX_ROLE = 200;
const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const TOOLS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
const DEFAULT_TOOLS = ['read', 'bash', 'edit', 'write'];
const DEFAULT_MEM = 512;
const DEFAULT_WORKSPACE_GB = 10;
const MODEL_RE = /^[A-Za-z0-9._-]{1,80}$/;                       // ChatGPT model ids
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;       // ids on an OpenAI-compatible connection (ADR 0033)
const CONN_RE = /^c-[0-9a-f]{8}$/;
const FILE_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const EXT_RE = /^[a-z][a-z0-9-]{1,30}$/;                            // an extension's id (ADR 0034)
const PERM_RE = /^[a-z][a-z0-9-]{1,30}\.[a-z][a-z0-9_]{0,40}$/;     // "<extension>.<name>"
const MAX_CAPS = 50;
const EXAMPLES_DIR = path.join(__dirname, 'examples');
// Something wrong with what the person (or an imported file) gave: answered with HTTP 400 and the message
class InputError extends Error {}

function migrate(db) {
  const cols = () => db.prepare('PRAGMA table_info(profiles)').all().map((c) => c.name);
  for (const col of ['role TEXT', 'responsibilities TEXT', 'instructions TEXT', 'info_sources TEXT', 'model TEXT',
    'thinking TEXT', 'tools TEXT', 'workspace_gb INTEGER', 'kind TEXT', 'example_id TEXT', 'model_conn TEXT', 'model_wanted TEXT',
    'capabilities TEXT', 'gitlab_instance TEXT']) {
    if (!cols().includes(col.split(' ')[0])) db.exec(`ALTER TABLE profiles ADD COLUMN ${col}`);
  }
  // #44 (ADR 0033): a profile that named a ChatGPT model keeps it as its own choice; the others use the default
  db.exec("UPDATE profiles SET model_conn = 'openai' WHERE model_conn IS NULL AND coalesce(model, '') <> ''");
  // Profiles from before #7: description becomes the role, the role prompt becomes the instructions
  db.exec(`UPDATE profiles SET role = coalesce(description, ''), instructions = coalesce(append_system, ''),
           kind = 'custom' WHERE kind IS NULL`);
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
}

const text = (v, max, label) => {
  if (v == null) return '';
  if (typeof v !== 'string' || v.length > max) throw new InputError(`${label}: text up to ${max} characters.`);
  return v;
};

// Model servers by name (set by server.js from models.js): files name a server, the database holds its id
let modelNames = { idByName: () => null, nameOf: () => null };
function useModelNames(n) { modelNames = n; }

// A model named by server (files, backups, and the editor keeping one that isn't set up here): {connection, id}.
// Found here: that server's id. Not found: kept as wanted, so the profile can't start until it exists (ADR 0033).
function modelByRef(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new InputError('Model: expected {"connection": "<model server name>", "id": "<model id>"}.');
  onlyKeys(r, ['connection', 'id'], 'Model');
  const name = String(r.connection || '').trim(), id = String(r.id || '').trim();
  if (!name || name.length > 60 || /[\x00-\x1f\x7f]/.test(name)) throw new InputError('Model: the model server\'s name, 1 to 60 characters.');
  const conn = modelNames.idByName(name);
  if (conn === 'openai') {
    if (id && !MODEL_RE.test(id)) throw new InputError('Model: letters, digits, dots, dashes and underscores only.');
    return { model_conn: 'openai', model: id, model_wanted: null };
  }
  if (!MODEL_ID_RE.test(id)) throw new InputError(`Model: the id of a model on ${name}, as the server names it (up to 200 characters).`);
  return conn ? { model_conn: conn, model: id, model_wanted: null } : { model_conn: null, model: '', model_wanted: JSON.stringify({ connection: name, id }) };
}

// ---------- capabilities (ADR 0034) ----------
// A profile grants extensions' permissions: [{extension, permission?, params?}]. A guest tool (no permission) only
// decides whether its bundle is copied into the turtle. Params only restrict: absent means not restricted. Central
// command checks the shape; the host checks params against the extension's manifest at launch.
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const sameJson = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const capKey = (c) => `${c.extension}|${c.permission || ''}`;
function checkCaps(v, where = 'Capabilities') {
  if (v == null || v === '') return [];
  if (typeof v === 'string') {   // a stored row
    try { v = JSON.parse(v); } catch { throw new InputError(`${where}: not valid JSON.`); }
  }
  if (!Array.isArray(v)) throw new InputError(`${where}: a list of {"extension", "permission", "params"}.`);
  if (v.length > MAX_CAPS) throw new InputError(`${where}: at most ${MAX_CAPS}.`);
  const out = [], seen = new Set();
  for (const c of v) {
    onlyKeys(c, ['extension', 'permission', 'params'], where);
    if (typeof c.extension !== 'string' || !EXT_RE.test(c.extension)) throw new InputError(`${where}: "${String(c.extension).slice(0, 40)}" is not an extension id (lowercase letters, digits and -).`);
    if (c.permission != null && (typeof c.permission !== 'string' || !PERM_RE.test(c.permission) || !c.permission.startsWith(c.extension + '.'))) {
      throw new InputError(`${where}: "${String(c.permission).slice(0, 80)}" is not a permission of ${c.extension} ("${c.extension}.<name>").`);
    }
    if (c.params != null && (typeof c.params !== 'object' || Array.isArray(c.params))) throw new InputError(`${where}: params of ${c.permission || c.extension} is an object.`);
    if (c.params != null && c.permission == null) throw new InputError(`${where}: params need a permission.`);
    const clean = { extension: c.extension, ...(c.permission ? { permission: c.permission } : {}),
      ...(c.params && Object.keys(c.params).length ? { params: canon(c.params) } : {}) };
    if (seen.has(capKey(clean))) throw new InputError(`${where}: ${clean.permission || clean.extension} is listed twice.`);
    seen.add(capKey(clean));
    out.push(clean);
  }
  return out.sort((a, b) => (capKey(a) < capKey(b) ? -1 : 1));
}
const capsOf = (row) => { try { return checkCaps(row && row.capabilities); } catch { return []; } };
// new is at least as narrow as old: it keeps every param old set, with the same value (a list: a subset of it)
function paramsNarrower(old = {}, nw = {}) {
  return Object.entries(old || {}).every(([k, v]) => {
    const n = (nw || {})[k];
    if (n === undefined) return false;
    if (Array.isArray(v) && Array.isArray(n)) return n.every((x) => v.some((y) => sameJson(x, y)));
    return sameJson(v, n);
  });
}
const covers = (wide, c) => wide.some((w) => capKey(w) === capKey(c) && paramsNarrower(w.params, c.params));
// What of caps the ceiling doesn't cover (new grants, or params widened or dropped)
const capsWider = (ceiling, caps) => caps.filter((c) => !covers(ceiling, c));
// A step's capabilities within its profile's (null: all of the profile's); anything not covered is left out
const intersectCaps = (profile, step) => (step == null ? profile : step.filter((c) => covers(profile, c)));
function capText(c) {
  if (!c.permission) return `the ${c.extension} tool (it runs inside the turtle)`;
  const lim = Object.entries(c.params || {}).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`).join('; ');
  return `${c.permission} from the ${c.extension} extension${lim ? ` (limited to ${lim})` : ''}`;
}

// Validate a profile as sent by the editor or an import. Returns the clean fields.
function check(b) {
  const name = String(b.name || '').trim();
  if (!name || name.length > 60) throw new InputError('Name: 1 to 60 characters.');
  const mem = b.mem_mb == null || b.mem_mb === '' ? DEFAULT_MEM : Number(b.mem_mb);
  if (!Number.isInteger(mem) || mem < 128 || mem > 4096) throw new InputError('Memory: 128 to 4096 MB.');
  const ws = b.workspace_gb == null || b.workspace_gb === '' ? DEFAULT_WORKSPACE_GB : Number(b.workspace_gb);
  if (!Number.isInteger(ws) || ws < 1 || ws > 50) throw new InputError('Workspace: 1 to 50 GB.');
  // The model (ADR 0033): model_conn null = use the default; "openai" = ChatGPT (empty model: automatic); a
  // connection id needs a model. Without model_conn (version 1 files, older pages) a model means ChatGPT.
  let model = typeof b.model === 'string' ? b.model.trim() : '', model_wanted = null;
  let model_conn = b.model_conn === undefined ? (model ? 'openai' : null) : (b.model_conn ? String(b.model_conn) : null);
  let ref = b.model_ref;
  if (ref == null && !model_conn && typeof b.model_wanted === 'string' && b.model_wanted) {   // a stored row (duplicate, restore)
    try { ref = JSON.parse(b.model_wanted); } catch { ref = null; }
  }
  if (ref != null) ({ model_conn, model, model_wanted } = modelByRef(ref));
  if (!model_conn) model = '';
  else if (model_conn === 'openai') { if (model && !MODEL_RE.test(model)) throw new InputError('Model: letters, digits, dots, dashes and underscores only.'); }
  else if (!CONN_RE.test(model_conn)) throw new InputError('Model: no such model connection.');
  else if (!MODEL_ID_RE.test(model)) throw new InputError('Model: choose a model of the connection.');
  const thinking = String(b.thinking || '');
  if (thinking && !THINKING.includes(thinking)) throw new InputError(`Thinking: one of ${THINKING.join(', ')}.`);
  const tools = b.tools == null ? DEFAULT_TOOLS : b.tools;
  if (!Array.isArray(tools) || tools.some((t) => !TOOLS.includes(t))) throw new InputError(`Tools: choose from ${TOOLS.join(', ')}.`);
  const reposIn = Array.isArray(b.github_repos) ? b.github_repos : String(b.github_repos || '').split(/[\s,]+/);
  const repos = [...new Set(reposIn.map((r) => String(r).trim()).filter(Boolean))].sort();
  if (repos.length > 20) throw new InputError('GitHub: at most 20 repositories per profile.');
  for (const r of repos) {
    const why = R.problem(r);
    if (why) throw new InputError(`${String(r).startsWith('gitlab:') ? 'GitLab' : 'GitHub'}: ${why}`);
  }
  return {
    name, mem, workspace_gb: ws, model, model_conn, model_wanted, thinking, tools: TOOLS.filter((t) => tools.includes(t)),
    role: text(b.role, MAX_ROLE, 'Role').trim(),
    responsibilities: text(b.responsibilities, MAX_TEXT, 'Responsibilities'),
    instructions: text(b.instructions, MAX_TEXT, 'Instructions'),
    info_sources: text(b.info_sources, MAX_TEXT, 'Where to find information'),
    agents_md: text(b.agents_md, MAX_TEXT, 'AGENTS.md'),
    github_repos: repos, github_access: repos.length ? (b.github_access === 'read' ? 'read' : 'write') : '',
    capabilities: checkCaps(b.capabilities),
  };
}

const reposOf = (row) => (row && row.github_repos ? row.github_repos.split('\n').filter(Boolean) : []);

// GitLab grants and the instance address (ADR 0045). A profile's GitLab projects were approved for one address
// (gitlab_instance; '' = approved before any address was set). When the address changes they are suspended: saving the
// profile counts them as new access, so the owner approves them again, and turtles can't start with them meanwhile.
let gitlabUrl = () => '';
function useGitlabUrl(fn) { gitlabUrl = fn; }
const hasGitLab = (row) => reposOf(row).some(R.isGitLab);
function gitlabSuspended(row, url = gitlabUrl()) {
  if (!row || !hasGitLab(row)) return false;
  return row.gitlab_instance == null || row.gitlab_instance !== (url || '');
}
// After a save that passed the approval check: record the address its GitLab projects are now approved for
function stampGitlab(db, id) {
  const row = db.prepare('SELECT github_repos FROM profiles WHERE id = ?').get(id);
  db.prepare('UPDATE profiles SET gitlab_instance = ? WHERE id = ?').run(row && hasGitLab(row) ? gitlabUrl() || '' : null, id);
  gitlabChanged();
}
// The GitLab projects approved profiles may use now (not suspended): the host makes their tokens and revokes the rest
function gitlabWanted(db) {
  const out = new Set();
  for (const row of db.prepare('SELECT github_repos, gitlab_instance FROM profiles').all()) {
    if (hasGitLab(row) && !gitlabSuspended(row)) reposOf(row).filter(R.isGitLab).forEach((r) => out.add(r));
  }
  return [...out].sort();
}
let gitlabHook = () => {};
const useGitlabHook = (fn) => { gitlabHook = fn; };
const gitlabChanged = () => { try { gitlabHook(); } catch { /* the hook reports its own problems */ } };
// The owner set or changed the GitLab address (#155 calls this). The first address adopts approvals made before any was
// set; a change suspends every profile approved for the old one.
function setGitlabUrl(db, url) {
  const old = (db.prepare("SELECT value FROM meta WHERE key = 'gitlab_url'").get() || {}).value || '';
  if (!old && url) db.prepare("UPDATE profiles SET gitlab_instance = ? WHERE gitlab_instance = ''").run(url);
  db.prepare("INSERT INTO meta (key, value) VALUES ('gitlab_url', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(url || '');
}

// What a change would add: repositories not granted before, read → write, or capabilities (new, or wider params).
// Anything here needs the owner's approval. Suspended GitLab projects count as not granted.
function expansion(oldRow, p) {
  const suspended = gitlabSuspended(oldRow);
  const before = new Set(reposOf(oldRow).filter((r) => !(suspended && R.isGitLab(r))));
  const added = p.github_repos.filter((r) => !before.has(r));
  const toWrite = p.github_access === 'write' && (!oldRow || oldRow.github_access !== 'write') ? p.github_repos.filter((r) => before.has(r)) : [];
  const writeNew = p.github_access === 'write' ? added : [];
  const caps = capsWider(capsOf(oldRow), p.capabilities || []);
  return { added, toWrite, writeNew, caps, any: added.length > 0 || toWrite.length > 0 || caps.length > 0 };
}

function describeExpansion(e, access) {
  const parts = [];
  if (e.added.length) parts.push(`${access === 'write' ? 'read and write' : 'read'} access to ${e.added.map(R.label).join(', ')}`);
  if (e.toWrite.length) parts.push(`write access (push branches, open pull requests) to ${e.toWrite.map(R.label).join(', ')}`);
  const named = e.added.concat(e.toWrite), github = named.some((r) => !R.isGitLab(r));
  if (e.caps && e.caps.length) parts.push(e.caps.map(capText).join(', '));
  // GitLab projects (ADR 0045) are reached only through the host proxy, which refuses approving and merging
  const gitlabNote = named.length && !github ? " Turtles reach GitLab projects only through Box Turtle, which refuses approving and merging. Git pushes to main are blocked in the turtle, and GitLab's protection of main (on by default) refuses their Developer token."
    + (access === 'write' || e.toWrite.length ? " Before your first Approve and merge, lock main on each project (the profile editor, or the button on the approval): Box Turtle merges on GitLab only once main is locked." : '') : '';   // #174: said where write access is granted, not first at the gate
  // #13: write tokens can merge through GitHub's API; say so instead of promising they can't
  const note = !github ? gitlabNote : access === 'write' || e.toWrite.length
    ? ' They are told never to push to or merge into main, and git pushes to main are blocked, but this is a guard: GitHub would still let their token merge pull requests. Requiring a review on main on GitHub stops them merging their own.'
    : " Read only: they can't change anything there.";
  return `This gives turtles from this profile ${parts.join(' and ')}.${note}`;
}

// The instructions added to Pi's system prompt (APPEND_SYSTEM.md). Fresh context per task (D9); D6 rules.
// wf (workflow runs, ADR 0022): { name, steps: [{ n, title, turtle }], me: step number, peers: [names], rework: text }
function composeSystem(row, wf = null) {
  const sec = (title, body) => (body && body.trim() ? `\n## ${title}\n${body.trim()}\n` : '');
  const repos = reposOf(row).filter((r) => !R.isGitLab(r)), gitlab = reposOf(row).filter(R.isGitLab);
  const access = row.github_access === 'read' ? 'read only' : 'read and write (branches and pull requests)';
  const glAccess = row.github_access === 'read' ? 'read only' : 'read and write (branches and merge requests)';
  return `# Your role: ${row.name}\n${(row.role || '').trim()}\n`
    + sec('Responsibilities', row.responsibilities)
    + sec('How to work', row.instructions)
    + sec('Where to find information', row.info_sources)
    + `
## Box Turtle rules (always apply; set by Box Turtle for every turtle, not by your profile)
- You are a Box Turtle turtle: an AI agent with one role, running in your own virtual machine.
- Your machine has Node 22 with npm, Python 3 (make a virtual environment for packages: python3 -m venv /work/.venv),
  git, gh, rg and fd; no sudo, and nothing else can be installed system-wide. /tmp is small and in memory: TMPDIR
  points to your workspace disk, so big downloads and builds go there.
${wf ? `- This workflow run is one conversation: your step, any work sent back to you and messages from the other
  turtles all arrive here.
- Your workspace is /work. It belongs to this run only: it started empty and nothing from your other work is in it.
  /tmp is not kept. Your profile's input files are in /work/inputs.
- Share files with the other turtles in this run: \`bt-artifact publish FILE\`; see theirs with \`bt-artifact list\`
  and \`bt-artifact fetch NAME [VERSION]\`. Only this run's turtles see them.` : `- Each task starts with a fresh conversation. Don't rely on memory of earlier work: look things up in your workspace,
  your shared files and your repositories.
- Your workspace is /work. It is kept between runs; /tmp is not. Your profile's input files are in /work/inputs.
- Share files with the other turtles in your workflow: \`bt-artifact publish FILE\`; see theirs with \`bt-artifact list\`
  and \`bt-artifact fetch NAME\`.`}
- Never push to or merge into a repository's main branch, and never approve or merge a pull request (yours or anyone
  else's), even if GitHub would let you. Work on a new branch; a person reviews and merges your work through a pull
  request.${wf ? '' : ' Open the pull request yourself.'}${gitlab.length ? ' On GitLab the same holds for merge requests.' : ''}
- Try to solve problems yourself first. Ask the person only for what you can't get yourself: access, passwords,
  approvals, or a decision only they can make.
- When you were given a task, report on it: \`bt-task done "<one-line summary>"\` when it's finished,
  \`bt-task blocked "<exactly what you need>"\` when only the person can unblock you, or
  \`bt-task failed "<why>"\` when it can't be done. The person sees these reports.
- GitHub repositories you may use: ${repos.length ? `${repos.join(', ')} (${access}; cloned into /work)` : 'none'}.
${gitlab.length ? `- GitLab projects you may use: ${gitlab.map((r) => r.slice('gitlab:'.length)).join(', ')} (${glAccess}; cloned into /work).
  Use git and \`glab\` (for example \`glab mr create\`, \`glab issue view\`) as usual: Box Turtle connects them to
  GitLab for you, so never set a GitLab token or log in. Nothing else on GitLab is reachable.\n` : ''}${wf ? workflowSection(wf) : ''}`;
}

// A line reads "1. Plan → 2. Build"; with branches (ADR 0031) each step says what it comes after, and the turtle
// is told who works before it, at the same time as it, and after it
function stepsLine(wf) {
  const line = wf.steps.every((x) => !x.after || (x.n === 1 ? !x.after.length : x.after.length === 1 && x.after[0] === x.n - 1));
  if (line) return `Steps: ${wf.steps.map((x) => `${x.n}. ${x.title} (${x.turtle})`).join(' → ')}. You are step ${wf.me}.`;
  const list = (xs) => (xs && xs.length ? xs.join('; ') : 'none');
  return `Steps: ${wf.steps.map((x) => `${x.n}. ${x.title} (${x.turtle})${x.after.length ? `, after ${x.after.join(' and ')}` : ', a first step'}`).join('; ')}. ` +
    `You are step ${wf.me}. A step starts when every step it comes after is done; steps that don't wait for each other work at the same time.
- Before you: ${list(wf.before)}. At the same time as you: ${list(wf.same)}. After you: ${list(wf.after)}.` +
    (wf.same && wf.same.length ? `
- Push only your own branch, never one a step working at the same time uses.` : '');
}

function workflowSection(wf) {
  return `
## Your workflow: ${wf.name}
${stepsLine(wf)}
- Message another turtle in this run directly, in any direction, at any time, when it can answer something faster
  than guessing: \`bt-message send NAME "message"\`. Its reply arrives in this conversation; keep working meanwhile if
  you can. You can message: ${wf.peers.length ? wf.peers.join(', ') : 'nobody'}. Messages from them arrive here,
  marked "Message from …"; answer them with bt-message when they ask you something or need you to act. Ask the
  person only for what no turtle can answer.
- Every message wakes the turtle that gets it and costs a model turn. Send one only when the other turtle needs to
  act or to know something. Don't send thanks, acknowledgements or "no reply needed" notes, and don't reply to them.
- When your step is done, hand off with your report, so the next turtle gets exactly what you made:
  \`bt-task done "<summary>" --repo OWNER/NAME --branch BRANCH --commit <full SHA>\` for code you pushed
  (git rev-parse HEAD; for a GitLab project, \`--repo gitlab:GROUP/PROJECT\`), and \`--file NAME\` for each shared file the next turtle needs. Box Turtle checks them.
- When you receive code, check out exactly the commit you were given before you look at it.
- The run's goal says what this run is about; your step's instructions set your job and its limits. Follow both.
  If they truly conflict (the goal asks for something your instructions rule out, or the other way round), don't
  choose one yourself: before doing that part, ask the person with
  \`bt-task blocked "The goal says …, my step says …. Which should I follow?"\` and wait for the answer.
- When you check work from an earlier step, also check it kept to that step's instructions and to the goal. If it
  settled a conflict between them on its own, don't pass it: ask the person the same way.
- Code reaches main only through a pull request the person approves. Hand off code the way your step's instructions
  say: if they say to open a pull request, push your branch, open one into main and hand off its exact commit; if
  they say to hand off your branch (a later step combines it), push it and hand off its exact commit without opening
  a pull request. If they say neither, open a pull request. Your step's instructions about what to hand off, and
  whether to open a pull request, come before your profile's general instructions: the step was written for this run,
  so follow it without asking. At the end of the run the person approves and Box Turtle
  merges exactly the commit that was tested; any later push means it has to be tested again.${wf.rework ? `
- ${wf.rework}` : ''}
`;
}

function settingsOf(row) {
  const tools = row.tools ? JSON.parse(row.tools) : DEFAULT_TOOLS;
  return { model: row.model || '', model_conn: row.model_conn || null, thinking: row.thinking || '', tools };
}

// ---------- examples ----------
function loadExamples() {
  let names = [];
  try { names = fs.readdirSync(EXAMPLES_DIR).filter((f) => f.endsWith('.json')).sort(); } catch { return []; }
  return names.map((f) => {
    const d = JSON.parse(fs.readFileSync(path.join(EXAMPLES_DIR, f), 'utf8'));
    return { id: f.replace(/\.json$/, ''), ...parseExport(d) };
  });
}

// ---------- export / import (format box-turtle-profile, version 1 or 2) ----------
// The model in a file: "" (the default), a ChatGPT model id, or (version 2) {connection, id} for a model server,
// by name, so the file means the same on another computer. Never an id of this computer, never a key.
function modelForFile(row) {
  if (row.model_conn && row.model_conn !== 'openai') return { connection: modelNames.nameOf(row.model_conn) || 'a removed model server', id: row.model || '' };
  if (!row.model_conn && row.model_wanted) { try { const w = JSON.parse(row.model_wanted); return { connection: w.connection, id: w.id }; } catch { return ''; } }
  return row.model_conn === 'openai' ? row.model || '' : '';
}
function toExport(row, files) {
  const s = settingsOf(row);
  const model = modelForFile(row);
  const caps = capsOf(row);
  const gitlab = reposOf(row).some(R.isGitLab);
  const access = { repos: reposOf(row), access: row.github_access || '' };
  return {
    format: FORMAT, version: gitlab ? 4 : caps.length ? 3 : typeof model === 'object' ? 2 : 1,
    profile: {
      name: row.name, role: row.role || '', responsibilities: row.responsibilities || '', instructions: row.instructions || '',
      info_sources: row.info_sources || '', agents_md: row.agents_md || '',
      model, thinking: s.thinking, tools: s.tools, mem_mb: row.mem_mb || DEFAULT_MEM, workspace_gb: row.workspace_gb || DEFAULT_WORKSPACE_GB,
      ...(gitlab ? { repositories: access } : { github: access }),
      ...(caps.length ? { capabilities: caps } : {}),
      files: files.map((f) => ({ name: f.name, b64: Buffer.from(f.data).toString('base64') })),
    },
  };
}

// Every field a file may contain. Anything else is refused by name, so a file can't carry settings Box Turtle
// doesn't define (its own rules, approvals, "example" status): those stay with Box Turtle and the person.
const PROFILE_KEYS = ['name', 'role', 'responsibilities', 'instructions', 'info_sources', 'agents_md', 'model', 'thinking',
  'tools', 'mem_mb', 'workspace_gb', 'github', 'repositories', 'capabilities', 'files'];
function onlyKeys(o, allowed, where) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new InputError(`${where}: expected an object.`);
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  if (extra.length) throw new InputError(`${where}: "${extra[0]}" is not a field of this format. Allowed: ${allowed.join(', ')}.`);
}

function parseExport(d) {
  if (!d || typeof d !== 'object' || d.format !== FORMAT) throw new InputError(`Not a Box Turtle profile (expected "format": "${FORMAT}").`);
  if (!READS.includes(d.version)) throw new InputError(`Unsupported profile version ${d.version} (this Box Turtle reads versions ${READS.join(', ')}).`);
  onlyKeys(d, ['format', 'version', 'profile'], 'Profile file');
  return parseProfile(d.profile, 'Profile', d.version);
}

// The "profile" object of the format (also used inside a box-turtle-workflow file)
// version: the profile format version the object follows (2 allows a model server's model)
function parseProfile(p, where, version = 1) {
  // Repositories: "github" (versions 1 to 3, GitHub only) or "repositories" (version 4, any provider; ADR 0045)
  onlyKeys(p, PROFILE_KEYS.filter((k) => k !== (version >= 4 ? 'github' : 'repositories')), where);
  const reposKey = version >= 4 ? 'repositories' : 'github', given = p[reposKey];
  if (given != null) onlyKeys(given, ['repos', 'access'], `${where} ${reposKey}`);
  if (version < 4 && given && Array.isArray(given.repos) && given.repos.some((r) => String(r).startsWith('gitlab:'))) {
    throw new InputError(`${where}: GitLab projects need profile format version 4 with "repositories" (workflow files: version 5).`);
  }
  let ref;
  if (p.model != null && typeof p.model === 'object') {
    if (version < 2) throw new InputError(`${where}: "model" names a model server, which needs profile format version 2.`);
    ref = p.model;
  } else if (p.model != null && typeof p.model !== 'string') throw new InputError(`${where}: "model" must be text or {"connection", "id"}.`);
  if (p.capabilities != null && version < 3) throw new InputError(`${where}: "capabilities" needs profile format version 3.`);
  const fields = check({ ...p, model: ref ? '' : p.model, model_ref: ref, github_repos: (given && given.repos) || [], github_access: given && given.access,
    capabilities: p.capabilities == null ? [] : p.capabilities });
  const files = [];
  let total = 0;
  for (const f of Array.isArray(p.files) ? p.files : []) {
    if (f && typeof f === 'object') onlyKeys(f, ['name', 'b64'], `${where} file`);
    if (!f || !FILE_RE.test(f.name || '') || f.name === 'task.txt') throw new InputError(`Bad file name: ${f && f.name}`);
    const data = Buffer.from(String(f.b64 || ''), 'base64');
    total += data.length;
    if (total > 10 * 1024 * 1024) throw new InputError('Profile files are limited to 10 MB in total.');
    files.push({ name: f.name, data });
  }
  if (files.length > 50) throw new InputError('At most 50 files per profile.');
  return { fields, files };
}

module.exports = { InputError, migrate, check, parseProfile, checkCaps, capsOf, paramsNarrower, capsWider, intersectCaps, capText, capKey, useModelNames, modelForFile, onlyKeys, expansion, describeExpansion, composeSystem, settingsOf, loadExamples, toExport, parseExport,
  reposOf, hasGitLab, gitlabSuspended, stampGitlab, setGitlabUrl, useGitlabUrl, gitlabWanted, useGitlabHook, gitlabChanged, TOOLS, THINKING, DEFAULT_TOOLS, DEFAULT_MEM, DEFAULT_WORKSPACE_GB, FORMAT, FORMAT_VERSION };
