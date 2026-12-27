// Box Turtle management UI. Plain JS, no build step.
'use strict';
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const when = (ms) => (ms ? new Date(ms).toLocaleString() : '');
async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const j = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
  if (!j.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
  return j;
}

// ---------- pages (left navigation, #hash routing) ----------
const PAGES = ['overview', 'turtles', 'workflows', 'runs', 'connections', 'activity', 'settings', 'terminal', 'turtle', 'workflow', 'run'];
const PARAM_PAGES = ['turtle', 'workflow', 'run'];   // #turtle/<id>, #workflow/<id|new>[/runs|/triggers], #run/<id>
// The Workflows page has three faces (ADR 0032): the library (#workflows), Runs & automation (#runs), the designer (#workflow/<id>)
const PAGE_OF = { workflow: 'workflows', runs: 'workflows' };
let currentWfTab = 'library';
let currentTurtle = null, currentWorkflow = null, currentRun = null, lastHash = location.hash;
function showPage(name, focus = false) {
  let param = null;
  const slash = name.indexOf('/');
  if (slash > 0 && PARAM_PAGES.includes(name.slice(0, slash))) { param = decodeURIComponent(name.slice(slash + 1)); name = name.slice(0, slash); }
  if (!PAGES.includes(name) || (PARAM_PAGES.includes(name) && !param)) name = 'overview';
  currentTurtle = name === 'turtle' ? param : null;
  currentWorkflow = name === 'workflow' ? param : null;
  currentRun = name === 'run' ? param : null;
  currentWfTab = name === 'runs' ? 'runs' : 'library';
  // The designer and the run monitor take the whole window; the main menu comes back everywhere else
  document.body.classList.toggle('studio', name === 'workflow' || name === 'run');
  const page = PAGE_OF[name] || name;
  document.querySelectorAll('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${page}`));
  // Moving between pages puts keyboard and screen-reader focus on the new page's heading (not on first load)
  if (focus && name !== 'workflow') { const h = document.querySelector(`#h-${page}`); if (h) h.focus(); }
  const navName = ['turtle', 'terminal'].includes(name) ? 'turtles' : ['workflow', 'run', 'runs'].includes(name) ? 'workflows' : name;
  document.querySelectorAll('.sidenav a[data-page]').forEach((a) => {
    if (a.dataset.page === navName) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  const hash = PARAM_PAGES.includes(name) ? `#${name}/${param.split('/').map(encodeURIComponent).join('/')}` : `#${name}`;
  if (location.hash !== hash) history.replaceState(null, '', hash);
  lastHash = hash;
  if (name === 'turtle') refreshTurtleDetail();
  if (name === 'workflows' || name === 'runs') refreshWorkflows();
  if (name === 'workflow') openWorkflowEditor(param);
  if (name === 'run') refreshRun();
  if (name === 'overview') refreshOverview();
  if (name === 'activity') loadActivity(true);
  if (name === 'settings') { loadSettings(); refreshBackup(); loadDefaultModel(); refreshExts(); }
  if (name === 'terminal') setTimeout(fitTerm, 0);
  if (name === 'connections') refreshConnections();
}
// A page with unsaved changes can hold the move (canLeave: the workflow editor, ADR 0031); the address goes back
window.addEventListener('hashchange', () => {
  if (typeof canLeave === 'function' && !canLeave(location.hash, lastHash)) { history.replaceState(null, '', lastHash); return; }
  showPage(location.hash.slice(1), true);
});

// ---------- terminal ----------
const FONT = 14, FONT_MIN = 7;
const term = new Terminal({ cursorBlink: true, fontSize: FONT, scrollback: 5000, convertEol: false });
const fit = new FitAddon.FitAddon();
term.loadAddon(fit);
term.open($('#term'));
// A turtle's terminal size is fixed when its VM starts. The browser shows exactly that size (scaling the font to
// fit the window), so Pi's screen updates land where Pi expects; otherwise its status lines pile up.
let fixedSize = null;
function fitTerm() {
  try {
    if (!fixedSize) { if (term.options.fontSize !== FONT) term.options.fontSize = FONT; fit.fit(); return; }
    let fs = FONT;
    term.options.fontSize = fs;
    for (let i = 0; i < 4; i++) {
      const p = fit.proposeDimensions();
      if (!p || !p.cols || !p.rows) break;
      const scale = Math.min(p.cols / fixedSize.cols, p.rows / fixedSize.rows);
      if (scale >= 1) break;
      fs = Math.max(FONT_MIN, Math.floor(fs * scale * 10) / 10 - (i ? 0.2 : 0));
      term.options.fontSize = fs;
      if (fs === FONT_MIN) break;
    }
    if (term.cols !== fixedSize.cols || term.rows !== fixedSize.rows) term.resize(fixedSize.cols, fixedSize.rows);
  } catch { /* hidden */ }
}
window.addEventListener('resize', fitTerm);
let ws = null;
term.onData((d) => { if (ws && ws.readyState === 1) ws.send(d); });
function termSize() { fixedSize = null; showPage('terminal'); fitTerm(); Object.assign(lastSize, { rows: term.rows, cols: term.cols }); return { rows: term.rows, cols: term.cols }; }
// onEnd (optional): called when this terminal's VM stops (not when you leave it or open another terminal)
function attach(id, label, turtleId, onEnd) {
  if (ws) ws.close();
  term.reset();
  fixedSize = null;   // until the supervisor says the turtle's size (an older supervisor doesn't: fit the window)
  showPage('terminal');
  $('#term-title').textContent = `${label} (${id})`;
  const tu = turtleId ? turtles.find((x) => x.id === turtleId) : turtles.find((x) => x.vm && x.vm.id === id);
  $('#term-back').href = onEnd ? '#connections' : tu ? `#turtle/${encodeURIComponent(tu.id)}` : '#turtles';
  const busy = tu && tu.task && ['working', 'starting'].includes(tu.task.state);
  $('#term-note').hidden = !busy;
  if (busy) $('#term-note').textContent = `${tu.name} is working on "${tu.task.title}". What you type here goes into the same conversation, during the task.`;
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/attach?id=${encodeURIComponent(id)}`);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') {   // control message from central command; terminal output is binary
      try { const m = JSON.parse(e.data); if (m.size) { fixedSize = m.size; fitTerm(); } } catch { /* not for us */ }
      return;
    }
    term.write(new Uint8Array(e.data));
  };
  const mine = ws;
  ws.onclose = (e) => {
    $('#term-title').textContent = `${label} (${id}): ${e.reason || 'disconnected'}`;
    term.write('\r\n\x1b[2m[disconnected]\x1b[0m\r\n');
    if (onEnd && ws === mine && e.reason === 'VM stopped') onEnd();
  };
  term.focus();
}

// ---------- status ----------
let lastStatus = null;
// After an update (./onboard.sh) an open tab is still the old page. Reload it when that loses nothing; otherwise say
// so and let the person choose the moment.
let loadedBuild = null;
document.addEventListener('click', (e) => { if (e.target.id === 'update-reload') location.reload(); });
function pageUpdated(build) {
  if (!build) return;
  if (!loadedBuild) { loadedBuild = build; return; }
  if (build === loadedBuild || !$('#update-bar').hidden) return;   // once the bar is offered, the person chooses the moment
  const a = document.activeElement;
  const busy = document.querySelector('dialog[open]') || (a && a.matches('input, textarea, select') && a.value)
    || /Unsaved|Not saved/.test(($('#we-dirty') || {}).textContent || '') && !$('#wf-view').hidden || document.querySelector('#page-terminal.active');
  if (!busy) { location.reload(); return; }
  $('#update-bar').hidden = false;   // focus stays where the person is working
}
async function refreshStatus() {
  try {
    const np = 'Notification' in window ? Notification.permission : 'unsupported';
    const s = await api(`/api/status?np=${np}`);
    lastStatus = s;
    pageUpdated(s.build);
    const c = s.capacity;
    $('#slots').textContent = `(${s.slots?.free ?? '?'} of ${s.slots?.total ?? '?'} slots free` +
      (c ? ` · memory ${c.committed_mb} of ${c.budget_mb} MB in use · ${c.disk_free_gb} GB disk free` : '') + ')' +
      (c?.more_slots_would_fit ? ` · launches waited for a slot today; memory allows about ${c.memory_fits}: run ./onboard.sh --slots ${c.memory_fits}` : '');
    renderProfiles();
    renderOverview(s);
    handleAttention(s);
    const sel = $('#turtle-select');
    if (!sel.options.length) sel.innerHTML = s.turtles.map((t) => `<option>${esc(t)}</option>`).join('');
    renderModel(s.cred || {});
  } catch (e) {
    $('#turtles-msg').className = 'msg bad'; $('#turtles-msg').textContent = e.message;
  }
}
function renderOverview(s) {
  const vms = s.vms || [];
  $('#ov-turtles').innerHTML = vms.length ? vms.map((v) => {
    const label = v.turtle_name || v.profile_name || v.turtle;
    const tu = v.turtle_id ? turtles.find((x) => x.id === v.turtle_id) : null;
    const task = tu && tu.task && tu.task.active ? `Task: ${esc(tu.task.title)} · ${esc(taskLabel(tu.task))}` : (v.profile ? 'No task' : v.mode);
    return `<div class="row">
      <span class="grow">${v.turtle_id ? `<a href="#turtle/${encodeURIComponent(v.turtle_id)}"><b>${esc(label)}</b></a>` : `<b>${esc(label)}</b>`}<br>
        <span class="hint">${task}, started ${esc(new Date(v.started).toLocaleTimeString())}</span></span>
      <span class="badge ${VM_KIND[v.state || 'running'] || ''}">${esc(VM_LABEL[v.state] || v.state || 'Running')}</span>
      <span>${v.mode !== 'job' ? `<button class="small go attach" data-id="${esc(v.id)}" data-label="${esc(label)}">Open terminal</button> ` : ''}<button class="small stop" data-id="${esc(v.id)}">Stop</button></span>
    </div>`;
  }).join('') : '<p class="hint">No turtles running. Start one from <a href="#turtles">Turtles</a>.</p>';
  const c = s.capacity;
  $('#sys-turtles').textContent = `${vms.length} of ${s.slots?.total ?? '?'} turtles running`;
  $('#sys-mem').textContent = c ? `Memory ${(c.committed_mb / 1024).toFixed(1)} of ${(c.budget_mb / 1024).toFixed(1)} GB in use` : '';
  if (c) {
    const pct = (a, b) => Math.max(0, Math.min(100, Math.round((a / Math.max(b, 1)) * 100)));
    const bars = `<div class="meter"><span>Memory for turtles: <b>${(c.committed_mb / 1024).toFixed(1)} of ${(c.budget_mb / 1024).toFixed(1)} GB</b> in use</span>
        <div class="bar" role="img" aria-label="${pct(c.committed_mb, c.budget_mb)} percent of turtle memory in use"><div style="width:${pct(c.committed_mb, c.budget_mb)}%"></div></div></div>
      <div class="meter"><span>Free memory on this computer: <b>${(c.available_mb / 1024).toFixed(1)} GB</b> · disk: <b>${esc(c.disk_free_gb)} GB</b> free</span></div>
      ${c.next_refusal ? `<p class="hint">A new turtle would wait right now: ${c.next_refusal === 'memory' ? 'not enough memory' : c.next_refusal === 'disk' ? 'not enough disk' : 'no free slot'}.</p>` : ''}`;
    // Compact for the Overview's narrow column; Settings shows the full wording
    $('#ov-system').innerHTML = `<div class="meter"><div class="kv"><span>Turtle memory</span><b>${(c.committed_mb / 1024).toFixed(1)} / ${(c.budget_mb / 1024).toFixed(1)} GB</b></div>
        <div class="bar" role="img" aria-label="${pct(c.committed_mb, c.budget_mb)} percent of turtle memory in use"><div style="width:${pct(c.committed_mb, c.budget_mb)}%"></div></div></div>
      <div class="kv"><span>Free memory</span><b>${(c.available_mb / 1024).toFixed(1)} GB</b></div>
      <div class="kv"><span>Free disk</span><b>${esc(Math.round(c.disk_free_gb))} GB</b></div>
      ${c.next_refusal ? `<p class="hint">New turtles would wait right now (${c.next_refusal === 'memory' ? 'memory' : c.next_refusal === 'disk' ? 'disk' : 'no free slot'}).</p>` : ''}`;
    $('#res-bars').innerHTML = bars;
    $('#res-facts').innerHTML = `<dt>Memory for turtles</dt><dd>${esc(c.committed_mb)} of ${esc(c.budget_mb)} MB in use (${esc(c.available_mb)} MB free on this computer)</dd>
      <dt>Disk</dt><dd>${esc(c.disk_free_gb)} GB free; each turtle workspace reserves 10 GB</dd>
      <dt>Turtles at once</dt><dd>Up to ${esc(c.slots)} (network slots); memory allows about ${esc(c.memory_fits)}</dd>
      <dt>Idle turtles</dt><dd>Stop after 30 minutes without activity (fixed); their workspace is kept</dd>
      <dt>When full</dt><dd>New turtles wait in a queue and start when room frees up</dd>`;
    $('#res-more').hidden = !c.more_slots_would_fit;
    $('#res-more').innerHTML = `Turtles waited for a free slot today while memory had room. To allow ${esc(c.memory_fits)} at once, run
      <code>./onboard.sh --slots ${esc(c.memory_fits)}</code> in the box-turtle folder (asks for your password once).`;
  }
}
// Setup pop-up (owner, 2026-12-11): until ChatGPT and GitHub are set up, a modal makes the required actions
// impossible to miss. Not on Connections (that is where you do them). "Later" hides it for this browser session.
let setupShownThisLoad = false;
function maybeShowSetup() {
  const d = $('#setup-dialog');
  const known = connState.model !== null && connState.github !== null && connState.gitlab !== null;
  const modelOk = connState.model === 'ok', ghOk = connState.github === 'ok';
  const codeOk = ghOk || ['ok', 'tokens'].includes(connState.gitlab);
  const mergerOk = ghOk && github?.merger?.state === 'connected';
  if (d.open && modelOk && codeOk) { d.close(); return; }
  if (!known || (modelOk && codeOk) || setupShownThisLoad || d.open || sessionStorage.getItem('bt-setup-later')
      || $('#page-connections').classList.contains('active') || document.querySelector('dialog[open]')) return;
  const steps = [
    [modelOk, 'Connect your ChatGPT subscription', connState.model === 'attention' ? 'The sign-in stopped working: sign in again.' : 'Turtles think with it. Required.'],
    [codeOk, 'Connect GitHub or GitLab', connState.github === 'not_installed' ? 'The GitHub app exists: install it on the repositories turtles may use. One of the two is required.'
      : connState.github === 'attention' ? 'Box Turtle can\'t use the GitHub App: see Connections. One of the two is required.'
      : connState.gitlab === 'unfinished' || connState.gitlab === 'attention' ? 'GitLab needs a working setup token: see Connections. One of the two is required.'
      : 'Where turtles keep and share their work. One of the two is required.'],
  ];
  if (ghOk) steps.push([mergerOk, 'Set up merging', 'A second GitHub App, so only merges you approve can reach main. Strongly recommended.']);
  const left = steps.slice(0, 2).filter((x) => !x[0]).length;
  $('#setup-dialog-lead').innerHTML = `<b>Turtles can't work until ${left === 1 ? 'this step is' : 'these steps are'} done.</b> It takes a few minutes, all on the Connections page.`;
  $('#setup-dialog-steps').innerHTML = steps.map(([done, title, sub]) => `<li class="${done ? 'done' : ''}">
      <span class="badge ${done ? 'ok' : 'warn'}">${done ? 'Done' : 'To do'}</span>
      <span class="grow"><b>${esc(title)}</b><br><span class="hint">${esc(sub)}</span></span></li>`).join('');
  setupShownThisLoad = true;
  d.showModal();
  $('#setup-go').focus();
}
$('#setup-go').addEventListener('click', () => $('#setup-dialog').close());
$('#setup-later').addEventListener('click', () => { sessionStorage.setItem('bt-setup-later', '1'); $('#setup-dialog').close(); });
// ---------- answering a turtle that asked you (#105): a reply box wherever its question is shown ----------
// The answer goes into the turtle's conversation; "Needs you" clears at once (#104). Drafts survive the page's redraws.
const answerDrafts = new Map();
function answerBoxHtml(taskId, terminalHint) {
  const id = `ans-${taskId}-${Math.random().toString(36).slice(2, 7)}`;
  return `<div class="answer" data-task="${esc(taskId)}"><label for="${id}">Your answer</label>
    <textarea id="${id}" class="answer-text" rows="2" maxlength="4000">${esc(answerDrafts.get(taskId) || '')}</textarea>
    <div class="answer-actions"><button type="button" class="answer-send">Send answer</button>
    <span class="msg answer-msg" role="status"></span></div>
    <p class="hint">${terminalHint}</p></div>`;
}
const typingAnswer = (root) => { const a = document.activeElement; return !!(a && a.matches('.answer-text') && (!root || root.contains(a))); };
document.addEventListener('input', (e) => { const box = e.target.closest('.answer'); if (box && e.target.matches('.answer-text')) answerDrafts.set(box.dataset.task, e.target.value); });
document.addEventListener('click', async (e) => {
  const b = e.target.closest('.answer-send'); if (!b) return;
  const box = b.closest('.answer'), msg = box.querySelector('.answer-msg'), text = box.querySelector('.answer-text').value.trim();
  if (!text) { msg.className = 'msg bad answer-msg'; msg.textContent = 'Write your answer first.'; box.querySelector('.answer-text').focus(); return; }
  b.disabled = true; msg.className = 'msg answer-msg'; msg.textContent = 'Sending…';
  try {
    await api(`/api/tasks/${encodeURIComponent(box.dataset.task)}/answer`, { text });
    answerDrafts.delete(box.dataset.task);
    msg.textContent = 'Sent. The turtle is working on it.';
    box.querySelector('.answer-text').value = '';
    document.activeElement.blur?.();
    refreshTurtles();
    if (typeof refreshRun === 'function' && typeof currentRun !== 'undefined' && currentRun) refreshRun();
    if (typeof currentTurtle !== 'undefined' && currentTurtle) refreshTurtleDetail();
  } catch (er) { msg.className = 'msg bad answer-msg'; msg.textContent = er.message; b.disabled = false; }
});
// Runs that wait for you (#150): from /api/overview and /api/activity, shown with the turtles' questions
var runAttn = [];
function runAttnHtml(r) {
  const open = `<a href="#run/${encodeURIComponent(r.id)}">Open the run</a>`;
  if (r.why === 'approval') return `<b>${esc(r.name)}</b> waits for your approval${r.step ? ` at "${esc(r.step)}"` : ''}. ${open}`;
  return `<b>${esc(r.name)}</b> is paused${r.pause_reason === 'owner' ? '' : ' for you'}${r.note ? `: ${esc(r.note)}` : ''}. ${open}`;
}
// GitHub and GitLab: warnings only for a provider in use (ADR 0045). Nothing when neither state is known yet.
function usedBy(u) {
  if (!u) return '';
  const parts = [];
  if (u.profiles.length) parts.push(u.profiles.length > 2 ? `${u.profiles.length} profiles` : `the ${u.profiles.length === 1 ? 'profile' : 'profiles'} ${u.profiles.map((n) => `<b>${esc(n)}</b>`).join(' and ')}`);
  if (u.triggers) parts.push(`${u.triggers} ${u.triggers === 1 ? 'trigger' : 'triggers'}`);
  if (u.backup) parts.push('backups');
  return parts.join(', ');
}
function providerItems() {
  const out = [], gh = connState.github, gl = connState.gitlab, use = (typeof providerUse !== 'undefined' && providerUse) || null;
  if (gh === null || gl === null) return out;
  const ghUsed = usedBy(use?.github), glUsed = usedBy(use?.gitlab);
  if (gh === 'attention') out.push(`GitHub needs attention. <a href="#connections">See Connections</a>`);
  if (gh === 'not_installed') out.push(`GitHub setup isn't finished: install the app. <a href="#connections">Finish it</a>`);
  if (gh === 'off' && ghUsed) out.push(`${ghUsed} use GitHub, but GitHub isn't connected. <a href="#connections">Connect GitHub</a>`);
  if (gl === 'attention') out.push(`GitLab needs attention${gitlab?.problem ? `: ${esc(gitlab.problem)}` : gitlab?.ok === false ? `: ${esc(gitlab.error || '')}` : ''}. <a href="#connections">See Connections</a>`);
  if (gl === 'unfinished') out.push(`GitLab setup isn't finished: it needs a setup token. <a href="#connections">Finish it</a>`);
  if (gl === 'tokens') out.push(`Box Turtle couldn't make GitLab tokens for ${Object.keys(gitlab.sync.errors).map((r) => `<code>${esc(r.replace(/^gitlab:/, ''))}</code>`).join(', ')}. <a href="#connections">See Connections</a>`);
  if (gl === 'off' && glUsed) out.push(`${glUsed} use GitLab, but GitLab isn't connected. <a href="#connections">Connect GitLab</a>`);
  if (gh !== 'ok' && !['ok', 'tokens', 'attention', 'unfinished'].includes(gl) && !['attention', 'not_installed'].includes(gh) && !ghUsed && !glUsed) {
    out.push(`No code host is connected: turtles keep and share their work on GitHub or GitLab. <a href="#connections">Connect one</a>`);
  }
  return out;
}
function renderAttention() {
  if (typingAnswer($('#ov-attention')) || typingAnswer($('#act-attention'))) return;   // don't wipe an answer being typed
  const items = [];
  if (connState.model === 'attention') items.push(`ChatGPT sign-in stopped working: turtles can't start. <a href="#connections">Sign in again</a>`);
  if (connState.model === 'off') items.push(`ChatGPT isn't connected yet: turtles can't think without it. <a href="#connections">Connect</a>`);
  items.push(...providerItems());
  for (const tu of turtles) {
    if (tu.task && tu.task.state === 'blocked') {
      items.push(`<b>${esc(tu.name)}</b> needs you on "${esc(tu.task.title)}": ${esc(tu.task.report || '')} <a href="#turtle/${encodeURIComponent(tu.id)}">Open</a>`
        + (tu.task.wait_kind === 'model' ? '' : answerBoxHtml(tu.task.id, 'Or answer in its terminal, on its page.')));
    }
  }
  for (const r of runAttn) items.push(runAttnHtml(r));
  const html = items.length ? `<section class="card attention"><h2>Needs your attention (${items.length})</h2>
    ${items.map((i) => `<div class="att-item">${i}</div>`).join('')}</section>` : '';
  $('#ov-attention').innerHTML = html;
  $('#act-attention').innerHTML = html;
  maybeShowSetup();
  const bad = items.length > 0;
  $('#nav-conn').hidden = !bad;
  $('#sys-state').textContent = bad ? 'System: needs attention' : 'System: OK';
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.classList.contains('stop')) { b.disabled = true; await api('/api/stop', { id: b.dataset.id }).catch((er) => alert(er.message)); refreshStatus(); }
  if (b.classList.contains('attach')) attach(b.dataset.id, b.dataset.label, b.dataset.turtle);
});

// ---------- launch ----------
const modeSel = $('#mode-select');
const syncMode = () => document.querySelectorAll('.job-only').forEach((el) => { el.hidden = modeSel.value !== 'job'; });
modeSel.addEventListener('change', syncMode); syncMode();
async function readFiles(input) {
  const out = []; let total = 0;
  for (const f of input.files) {
    total += f.size;
    if (total > 10 * 1024 * 1024) throw new Error('Input files are over 10 MB in total.');
    const b = new Uint8Array(await f.arrayBuffer());
    let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    out.push({ name: f.name, b64: btoa(s) });
  }
  return out;
}
$('#launch').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target, msg = $('#launch-msg'), sub = f.querySelector('button[type=submit]');
  if (sub.disabled) return;   // already starting
  msg.className = 'msg'; msg.textContent = 'Starting…'; sub.disabled = true; sub.textContent = 'Starting…';
  try {
    const mode = f.mode.value;
    const body = { turtle: f.turtle.value, mode, mem_mb: Number(f.mem_mb.value) };
    if (mode === 'job') {
      if (!f.task.value.trim()) throw new Error('Write a task first.');
      body.task = f.task.value; body.files = await readFiles(f.files);
    } else Object.assign(body, termSize());
    const r = await api('/api/launch', body);
    msg.textContent = `Started ${r.id} in slot ${r.slot}.`;
    if (mode !== 'job') attach(r.id, body.turtle); else { f.task.value = ''; f.files.value = ''; }
    refreshStatus(); refreshRuns();
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
  finally { sub.disabled = false; sub.textContent = 'Start'; }
});

// ---------- sign-in ----------
$('#signin-start').addEventListener('click', async () => {
  const msg = $('#signin-msg'); msg.className = 'msg'; msg.textContent = 'Starting sign-in VM…';
  try { const r = await api('/api/login-start', termSize()); msg.textContent = ''; attach(r.id, 'sign-in', null, signinEnded); }
  catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; showPage('connections'); }
});
// When the sign-in VM stops (/quit), go back to Connections and say whether the sign-in was saved
async function signinEnded() {
  term.write('\r\n\x1b[1mSign-in finished. Taking you back to Connections…\x1b[0m\r\n');
  await new Promise((r) => setTimeout(r, 1500));
  if (!$('#page-terminal').classList.contains('active')) return;   // you already went somewhere else
  location.hash = '#connections';
  const msg = $('#signin-msg'); msg.className = 'msg'; msg.textContent = 'Checking the sign-in…';
  for (let i = 0; i < 6; i++) {   // the host stores the sign-in as the VM stops; give it a few seconds
    await refreshStatus();
    if (connState.model === 'ok') { msg.className = 'msg ok'; msg.textContent = 'Signed in: turtles can use your ChatGPT subscription.'; return; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  msg.className = 'msg bad';
  msg.textContent = "Sign-in didn't finish, so nothing was saved. Choose Sign in to try again (type /login in the terminal, then paste the whole address your browser ends on).";
}

// ---------- history ----------
async function refreshRuns() {
  try {
    const { runs } = await api('/api/runs');
    $('#run-rows').innerHTML = runs.length ? runs.map((r) => `<tr class="clickable" data-run="${esc(r.id)}">
      <td>${esc(when(r.created))}</td><td>${esc(r.turtle)}</td><td>${esc(r.mode)}</td><td>${esc(r.task)}</td>
      <td class="status-${esc(r.status)}">${esc(r.status)}${r.exit_code != null && r.mode === 'job' ? ` (${esc(r.exit_code)})` : ''}</td>
      <td>${esc(r.answer)}</td></tr>`).join('') : '<tr><td colspan="6">Nothing yet.</td></tr>';
  } catch { /* shown by status */ }
}
document.addEventListener('click', async (e) => {
  const tr = e.target.closest('tr[data-run]');
  if (!tr) return;
  const { run } = await api(`/api/runs/${encodeURIComponent(tr.dataset.run)}`);
  $('#run-detail').hidden = false;
  $('#rd-title').textContent = `${run.turtle} · ${run.mode} · ${run.id}`;
  $('#rd-meta').textContent = `${run.status}, started ${when(run.created)}${run.finished ? `, finished ${when(run.finished)}` : ''}${run.note ? ` · ${run.note}` : ''}`;
  $('#rd-task').textContent = run.task || '(none)';
  $('#rd-answer').textContent = run.answer || '(none)';
  $('#rd-console').textContent = run.console || '';
  const files = JSON.parse(run.files_list || '[]');
  $('#rd-files').innerHTML = files.length ? `Output files: ${files.map(esc).join(', ')} · <a href="/api/runs/${encodeURIComponent(run.id)}/files.tar">download (.tar)</a>` : 'No output files.';
});

// ---------- overview (#9) ----------
const LEVEL_KIND = { attention: 'warn', problem: 'bad', info: '' };
function eventRow(e) {
  const tu = e.turtle_id && turtles.find((x) => x.id === e.turtle_id);   // no link to a turtle that was deleted
  let link = tu ? ` <a href="#turtle/${encodeURIComponent(e.turtle_id)}">View ${esc(tu.name || e.turtle_id)}</a>` : '';
  const pr = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)$/.exec(e.url || '');   // opens in a new tab
  if (pr) link += ` <a href="${esc(e.url)}" target="_blank" rel="noopener noreferrer" title="Open on GitHub (new tab)">Pull request #${pr[1]} ↗</a>`;
  // "Needs you" leads to where you deal with it, and goes once it is dealt with (the event stays in the history)
  const open = e.level === 'attention' && e.needs && /^#[\w/%.-]+$/.test(e.needs.href || '');
  return `<div class="row event ${open || e.level !== 'attention' ? esc(e.level) : 'info'}"><span class="ev-time hint" title="${esc(new Date(e.time).toLocaleString())}">${esc(ago(e.time))}</span>
    <span class="grow">${esc(e.text)}${link}</span>${e.level === 'problem' ? '<span class="badge bad">Problem</span>'
      : open ? `<a class="badge warn needs-link" href="${esc(e.needs.href)}">Needs you: open it →</a>` : ''}</div>`;
}
function ago(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now'; if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`; return new Date(t).toLocaleDateString();
}
async function refreshOverview() {
  let o;
  try { o = await api('/api/overview'); } catch { return; }
  runAttn = o.runs_need_you || []; renderAttention();
  const c = o.counts;
  $('#ov-counts').innerHTML = [
    [`${c.turtles}`, 'Turtles', `${c.running} running`, '#turtles'],
    [`${c.working + c.queued}`, 'Tasks in progress', c.queued ? `${c.queued} waiting for room` : 'working now', '#turtles'],
    [`${o.done24}`, 'Tasks done', 'last 24 hours', '#activity'],
    [`${c.waiting}`, 'Need you', c.waiting ? 'see above' : 'nothing right now', '#activity'],
  ].map(([n, label, sub, href]) => `<a class="card stat" href="${href}"><span class="stat-n">${esc(n)}</span><span>${esc(label)}</span><span class="hint">${esc(sub)}</span></a>`).join('');
  $('#ov-work').innerHTML = o.active.length ? o.active.map((k) => `<div class="row">
      <span class="grow"><a href="#turtle/${encodeURIComponent(k.turtle_id)}"><b>${esc(k.turtle_name)}</b></a>: ${esc(k.title)}
        ${k.report && k.state === 'blocked' ? `<br><span class="hint">${esc(k.report)}</span>` : ''}</span>
      <span class="badge ${taskKind(k)}">${esc(taskLabel(k))}</span></div>`).join('')
    : '<p class="hint">No tasks in progress. Open a turtle and choose <b>Assign a task</b>.</p>';
  $('#ov-recent').innerHTML = o.recent.length ? o.recent.map(eventRow).join('') : '<p class="hint">Nothing yet. What your turtles do appears here in plain language.</p>';
  const ck = o.checklist, items = [
    [ck.model, 'Connect your ChatGPT subscription', 'Turtles think with it.', '#connections', 'Connect'],
    [ck.code_host ?? ck.github, 'Connect GitHub or GitLab', 'Where turtles keep and share their work.', '#connections', 'Connect'],
    [ck.turtle, 'Create your first turtle', 'Pick a profile: Planner, Developer, Tester, or your own.', '#turtles', 'New turtle'],
    [ck.task, 'Give it a task', 'Open the turtle and choose Assign a task.', '#turtles', 'Turtles'],
  ];
  const allDone = items.every((x) => x[0]);
  $('#ov-start').hidden = ck.hidden || allDone;
  $('#ov-start-list').innerHTML = items.map(([done, title, sub, href, btn]) => `<li class="${done ? 'done' : ''}">
      <span class="badge ${done ? 'ok' : ''}">${done ? 'Done' : 'To do'}</span>
      <span class="grow"><b>${esc(title)}</b><br><span class="hint">${esc(sub)}</span></span>
      ${done ? '' : `<a class="button secondary" href="${href}">${esc(btn)}</a>`}</li>`).join('');
}
$('#ov-start-hide').addEventListener('click', async () => { await api('/api/overview/hide-checklist', {}).catch(() => {}); $('#ov-start').hidden = true; });
$('#qa-new-turtle').addEventListener('click', () => setTimeout(() => openNewTurtle(null), 50));
$('#qa-new-profile').addEventListener('click', () => setTimeout(() => openProfile(null), 50));
setInterval(() => { if ($('#page-overview').classList.contains('active')) refreshOverview(); }, 5000);

// ---------- activity (#9) ----------
const FILTERS = [['', 'All'], ['attention', 'Needs you'], ['problem', 'Problems'], ['task', 'Tasks'], ['workflow', 'Workflows'], ['turtle', 'Turtles'],
  ['connection', 'Connections'], ['profile', 'Profiles'], ['system', 'System']];
let actFilter = '', actOldest = 0;
function renderFilters() {
  $('#act-filters').innerHTML = FILTERS.map(([v, label]) => `<button type="button" class="chip-btn" data-filter="${v}" aria-pressed="${v === actFilter}">${esc(label)}</button>`).join('');
}
async function loadActivity(reset) {
  if (reset) { actOldest = 0; renderFilters(); }
  const level = ['attention', 'problem'].includes(actFilter) ? actFilter : '', kind = level ? '' : actFilter;
  let r;
  try { r = await api(`/api/activity?limit=50&kind=${kind}&level=${level}${actOldest ? `&before=${actOldest}` : ''}`); } catch (e) { $('#act-list').innerHTML = `<p class="msg bad">${esc(e.message)}</p>`; return; }
  if (reset && r.runs_need_you) { runAttn = r.runs_need_you; renderAttention(); }
  const html = r.events.map(eventRow).join('');
  if (reset) $('#act-list').innerHTML = html || '<p class="hint">Nothing here for this filter.</p>';
  else $('#act-list').insertAdjacentHTML('beforeend', html);
  if (r.events.length) actOldest = r.events[r.events.length - 1].id;
  $('#act-more').hidden = r.events.length < 50;
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-filter]');
  if (b) { actFilter = b.dataset.filter; loadActivity(true); }
});
$('#act-more').addEventListener('click', () => loadActivity(false));
$('#diag-console').addEventListener('change', (e) => { $('#diag-export').href = `/api/diagnostics${e.target.checked ? '?console=1' : ''}`; });
setInterval(() => { if ($('#page-activity').classList.contains('active') && !actOldest) loadActivity(true); }, 10000);

// ---------- settings (#9) ----------
const LIMIT_KEYS = ['reserve_mb', 'vm_mem_max_mb', 'artifact_max_mb', 'artifact_group_mb', 'artifact_total_mb'];
async function loadSettings(refill = false) {
  let st;
  try { st = await api('/api/settings'); } catch (e) { $('#limits-msg').textContent = e.message; return; }
  $('#notify-enabled').checked = st.notify.enabled; $('#notify-sound').checked = st.notify.sound;
  setBadge($('#res-mode'), st.manual ? 'Manual limits' : 'Automatic', st.manual ? 'warn' : 'ok');
  const f = $('#limits-form');
  if (refill || !$('#limits-box').open || !f.contains(document.activeElement)) {
    for (const k of LIMIT_KEYS) {
      f[k].value = (st.limits || {})[k] ?? '';
      const b = (st.bounds || {})[k];   // a host that leaves one out: show the rest of the page, not stop halfway
      f[k].min = b ? b[0] : ''; f[k].max = b ? b[1] : '';
      f.querySelector(`[data-bound="${k}"]`).textContent = b ? `Safe range ${b[0]}–${b[1]}` : '';
    }
  }
  updatePermission();
  const v = st.versions || {};
  $('#about-facts').innerHTML = `<dt>Pi Coding Agent</dt><dd>${esc(v.pi || 'unknown')}</dd><dt>Firecracker</dt><dd>${esc(v.firecracker || 'unknown')}</dd>
    <dt>Guest kernel</dt><dd>${esc(v.kernel || 'unknown')}</dd><dt>Control API</dt><dd>version ${esc(v.api)}</dd>`;
}
$('#limits-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target, msg = $('#limits-msg'), want = {};
  for (const k of LIMIT_KEYS) want[k] = Number(f[k].value);
  msg.className = 'msg';
  try {
    const r = await api('/api/limits', { limits: want });
    const changed = LIMIT_KEYS.filter((k) => r.limits[k] !== want[k]);
    msg.textContent = changed.length ? `Saved. Corrected to the safe range: ${changed.map((k) => `${k.replace(/_/g, ' ')} ${want[k]} → ${r.limits[k]}`).join('; ')}.` : 'Saved.';
    loadSettings(true); refreshStatus();
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
});
$('#limits-reset').addEventListener('click', async () => {
  try { await api('/api/limits/reset', {}); $('#limits-msg').textContent = 'Back to automatic.'; loadSettings(true); refreshStatus(); }
  catch (er) { $('#limits-msg').className = 'msg bad'; $('#limits-msg').textContent = er.message; }
});
async function saveNotify() {
  try { await api('/api/settings/notifications', { enabled: $('#notify-enabled').checked, sound: $('#notify-sound').checked }); $('#notify-msg').textContent = 'Saved.'; }
  catch (er) { $('#notify-msg').className = 'msg bad'; $('#notify-msg').textContent = er.message; }
}
$('#notify-enabled').addEventListener('change', saveNotify);
$('#notify-sound').addEventListener('change', saveNotify);
function updatePermission() {
  const b = $('#notify-permission');
  if (!('Notification' in window)) { b.hidden = true; return; }
  b.hidden = Notification.permission === 'granted';
  b.textContent = Notification.permission === 'denied' ? 'Browser notifications are blocked (allow them in the browser\'s site settings)' : 'Allow browser notifications';
  b.disabled = Notification.permission === 'denied';
}
$('#notify-permission').addEventListener('click', async () => { if ('Notification' in window) await Notification.requestPermission(); updatePermission(); });
$('#notify-test').addEventListener('click', async () => {
  const msg = $('#notify-msg'); msg.className = 'msg';
  try {
    const r = await api('/api/notify-test', {});
    if (r.via === 'browser') { showNotice({ id: -1, text: 'Test: this is how Box Turtle tells you a turtle needs you.' }, true); msg.textContent = 'Sent to this browser.'; }
    else msg.textContent = r.via === 'desktop' ? 'Sent to your desktop.' : `Not sent: ${r.via}`;
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
});
$('#selftest-run').addEventListener('click', async (e) => {
  const b = e.target, msg = $('#selftest-msg');
  b.disabled = true; msg.className = 'msg'; msg.textContent = 'Running (about 15 seconds)…'; $('#selftest-results').innerHTML = '';
  try {
    const r = await fetch('/api/selftest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((x) => x.json());
    msg.textContent = r.ok ? 'All checks passed.' : `Found a problem${r.error ? `: ${r.error}` : ''}.`;
    $('#selftest-results').innerHTML = (r.checks || []).map((c) => `<li><span class="badge ${c.pass === false ? 'bad' : c.pass ? 'ok' : ''}">${c.pass === false ? 'Fail' : c.pass ? 'Pass' : 'Skipped'}</span> ${esc(c.name)} <span class="hint">${esc(c.detail)}</span></li>`).join('');
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
  b.disabled = false;
});

// ---------- browser notifications for "needs you" (the desktop handles them when no tab is open) ----------
let seenAttention = null;
function chime() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [[660, 0], [880, 0.18]].forEach(([f, at]) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = f; o.connect(g); g.connect(ctx.destination);
      g.gain.setValueAtTime(0.0001, ctx.currentTime + at);
      g.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + 0.35);
      o.start(ctx.currentTime + at); o.stop(ctx.currentTime + at + 0.4);
    });
  } catch { /* no audio */ }
}
function showNotice(e, sound) {
  if ('Notification' in window && Notification.permission === 'granted') {
    const n = new Notification('Box Turtle needs you', { body: e.text, icon: '/favicon-64.png', tag: `bt-${e.id}` });
    n.onclick = () => { window.focus(); if (e.turtle_id) location.hash = `#turtle/${encodeURIComponent(e.turtle_id)}`; n.close(); };
  }
  if (sound) chime();
}
function handleAttention(s) {
  const list = s.attention || [];
  if (seenAttention === null) { seenAttention = new Set(list.map((e) => e.id)); return; }   // never notify about the past
  for (const e of list) {
    if (seenAttention.has(e.id)) continue;
    seenAttention.add(e.id);
    if (!e.host_notified && s.notify && s.notify.enabled) showNotice(e, s.notify.sound);
  }
}

// ---------- turtles (named instances of profiles) and their tasks ----------
const TASK_LABEL = { queued: 'Queued', starting: 'Starting', working: 'Working', blocked: 'Waiting for you', done: 'Done',
  failed: 'Failed', interrupted: 'Interrupted', cancelled: 'Cancelled', returned: 'Sent back' };
// A working task whose model stopped without reporting, after Box Turtle's reminders (#65, ADR 0035)
const taskLabel = (k) => k.state === 'working' && k.wait_kind === 'unreported' ? 'May be finished' : TASK_LABEL[k.state] || k.state;
const taskKind = (k) => k.state === 'working' && k.wait_kind === 'unreported' ? 'warn' : TASK_KIND[k.state] || '';
const TASK_KIND = { working: 'run', starting: 'run', blocked: 'warn', done: 'ok', failed: 'bad', interrupted: 'warn', queued: '', cancelled: '', returned: 'warn' };
const VM_LABEL = { running: 'Running', starting: 'Starting', stopping: 'Stopping', stopped: 'Stopped', queued: 'Queued', failed: 'Failed' };
// Status colour by meaning (ADR 0044): working blue, failed red, the rest neutral
const VM_KIND = { running: 'run', starting: 'run', stopping: 'run', failed: 'bad' };
let turtles = [];
const lastSize = { rows: 40, cols: 140 };   // terminal size for turtles started without opening the terminal
function vmText(tu) {
  if (tu.vm_state === 'queued') return `Queued (${tu.queued === 'memory' ? 'waiting for memory' : 'waiting for a free slot'})`;
  if (tu.vm && tu.vm.model_wait) return `${VM_LABEL[tu.vm_state] || tu.vm_state}: waiting for ${tu.vm.model_wait} (busy)`;   // #44: its server's streams are in use
  return VM_LABEL[tu.vm_state] || tu.vm_state;
}
function taskCell(tu) {
  if (!tu.task) return '<span class="hint">No task yet</span>';
  const k = tu.task;
  return `${esc(k.title)} <span class="badge ${taskKind(k)}">${esc(taskLabel(k))}</span>
    ${k.report && ['blocked', 'done', 'failed', 'interrupted'].includes(k.state) ? `<br><span class="hint">${esc(k.report.slice(0, 160))}</span>` : ''}`;
}
function turtleButtons(tu) {
  const b = [];
  if (tu.vm) b.push(`<button class="small go attach" data-id="${esc(tu.vm.id)}" data-label="${esc(tu.name)}" data-turtle="${esc(tu.id)}">Open terminal</button>`,
    `<button class="small turtle-stop" data-tid="${esc(tu.id)}">Stop</button>`);
  else if (tu.vm_state === 'queued') b.push(`<button class="small secondary turtle-stop" data-tid="${esc(tu.id)}">Cancel start</button>`);
  else b.push(`<button class="small go turtle-start" data-tid="${esc(tu.id)}">${tu.task && ['interrupted', 'blocked'].includes(tu.task.state) ? 'Resume' : 'Start'}</button>`);
  b.push(`<a class="small-link" href="#turtle/${encodeURIComponent(tu.id)}">Details</a>`);
  return b.join(' ');
}
function renderTurtles() {
  $('#turtle-rows').innerHTML = turtles.length ? turtles.map((tu) => `<tr>
      <td><a href="#turtle/${encodeURIComponent(tu.id)}"><b>${esc(tu.name)}</b></a><br><span class="hint">${esc(tu.profile_name || 'profile deleted')}</span></td>
      <td><span class="badge ${tu.vm ? VM_KIND[tu.vm_state] || '' : ''}">${esc(vmText(tu))}</span></td>
      <td>${taskCell(tu)}</td>
      <td class="nowrap">${turtleButtons(tu)}</td></tr>`).join('')
    : `<tr><td colspan="4"><div class="empty-state"><img class="mascot" src="favicon-64.png" alt="" width="64" height="64">
        <div><p>No turtles yet. A turtle is one helper made from a profile; it works in its own machine.</p>
        <button type="button" class="empty-new-turtle">New turtle</button> <span class="hint">or start a profile below.</span></div></div></td></tr>`;
}
async function refreshTurtles() {
  try { turtles = (await api('/api/turtles')).turtles; } catch { return; }
  renderTurtles(); renderProfiles(); renderAttention();
  if (lastStatus) renderOverview(lastStatus);
}
async function startTurtle(tid) {
  try {
    const tu = turtles.find((x) => x.id === tid);
    const size = termSize();
    const r = await api(`/api/turtles/${encodeURIComponent(tid)}/start`, size);
    if (r.queued) { showPage('turtles'); $('#turtles-msg').className = 'msg'; $('#turtles-msg').textContent = `Queued: ${r.message}`; }
    else attach(r.id, tu ? tu.name : tid, tid);
  } catch (er) { showPage('turtles'); $('#turtles-msg').className = 'msg bad'; $('#turtles-msg').textContent = er.message; }
  refreshTurtles(); refreshStatus();
}
async function stopTurtle(tid) {
  try { await api(`/api/turtles/${encodeURIComponent(tid)}/stop`, {}); } catch (er) { alert(er.message); }
  refreshTurtles(); refreshStatus();
}
// ----- turtle detail page -----
let detail = null;
async function refreshTurtleDetail() {
  if (!currentTurtle) return;
  try { detail = (await api(`/api/turtles/${encodeURIComponent(currentTurtle)}`)).turtle; }
  catch (e) { $('#td-sub').textContent = e.message; return; }
  const d = detail, active = d.tasks.find((x) => ['queued', 'starting', 'working', 'blocked', 'interrupted'].includes(x.state));
  const k = active || d.tasks[0];   // no active task: show the last one, so its outcome and report stay visible
  $('#h-turtle').textContent = d.name; $('#td-crumb').textContent = d.name;
  $('#td-sub').innerHTML = `From the profile <b>${esc(d.profile_name || '(deleted)')}</b>${d.role ? `: ${esc(d.role)}` : ''}`;
  setBadge($('#td-vm'), vmText(d), d.vm ? 'ok' : '');
  setBadge($('#td-task-state'), k ? taskLabel(k) : 'None', k ? taskKind(k) : '');
  $('#td-actions').innerHTML = turtleButtons(d).replace(/<a class="small-link"[^>]*>Details<\/a>/, '')
    + (active || d.run ? '' : ` <button class="small secondary" id="td-assign">Assign a task</button>`);
  $('#td-sub').innerHTML += d.run ? `<br>Reserved by the workflow run <a href="#run/${encodeURIComponent(d.run.id)}">${esc(d.run.name)}</a> until it ends or is cancelled.` : '';
  $('#td-attention').innerHTML = k && k.state === 'blocked' && k.wait_kind === 'model' ? modelWaitHtml(d.name, k, !!d.vm)
    : k && k.state === 'working' && k.wait_kind === 'unreported' ? unreportedHtml(d.name, k)
    : k && k.state === 'blocked'
    ? `<section class="card attention"><h2>${esc(d.name)} needs you</h2><p>${esc(k.report || '')}</p>
       ${d.vm ? answerBoxHtml(k.id, 'Or answer in the terminal below.')
    : '<p class="hint">Answer in the terminal (choose Resume to start it again); the turtle reports again when it can carry on.</p>'}</section>` : '';
  $('#td-task-h').textContent = active || !k ? 'Current task' : 'Last task';
  $('#td-task').innerHTML = k ? `<p><b>${esc(k.title)}</b> · ${esc(taskLabel(k))}${k.started ? `, started ${esc(when(k.started))}` : ''}${k.finished ? `, finished ${esc(when(k.finished))}` : ''}</p>
      ${k.report ? `<p class="hint">Last report: ${esc(k.report)}</p>` : ''}${taskModelLine(k)}
      <details><summary>Task as given</summary><pre>${esc(k.message || '')}</pre></details>`
    : '<p class="hint">No task yet. A task reserves this turtle until it is done or cancelled.</p>';
  $('#td-task-actions').innerHTML = active ? `<button class="small task-cancel" data-task="${esc(active.id)}">Cancel task</button>` : '';
  $('#td-history').innerHTML = d.tasks.length ? d.tasks.map((x) => `<tr><td>${esc(x.title)}</td>
      <td><span class="badge ${taskKind(x)}">${esc(taskLabel(x))}</span></td>
      <td>${esc((x.report || '').slice(0, 200))}</td><td>${esc(when(x.finished))}</td></tr>`).join('')
    : '<tr><td colspan="4" class="hint">No tasks yet.</td></tr>';
  $('#td-facts').innerHTML = `<dt>Status</dt><dd>${esc(vmText(d))}${d.vm ? `, since ${esc(new Date(d.vm.started).toLocaleTimeString())}` : ''}</dd>
    <dt>Stops</dt><dd>After 30 minutes without activity; the workspace is kept</dd>
    <dt>Workspace</dt><dd>${esc(d.workspace_gb || 10)} GB, kept between tasks</dd>${turtleModelFacts(d)}`;
  $('#td-adv').innerHTML = `<dt>Turtle id</dt><dd>${esc(d.id)}</dd>${d.vm ? `<dt>VM</dt><dd>${esc(d.vm.id)}</dd><dt>Memory</dt><dd>${esc(d.vm.mem_mb)} MB</dd><dt>Slot</dt><dd>${esc(d.vm.slot)}</dd>` : ''}`;
}
setInterval(() => { if (currentTurtle && !$('#assign-form').contains(document.activeElement) && !typingAnswer($('#td-attention'))) refreshTurtleDetail(); }, 4000);
// A task whose model stopped without reporting (#65, ADR 0035). Box Turtle doesn't judge the work: the person reads
// the terminal and decides. A workflow step can't be marked done (its hand-off comes from its turtle).
function unreportedHtml(name, k) {
  return `<section class="card attention unreported"><h2>${esc(name)} may be finished: it hasn't reported</h2>
    <p>It stopped working on "${esc(k.title)}" without running <code>bt-task</code>, even after Box Turtle reminded it twice.</p>
    <p class="hint">Look at its last words in the terminal, then decide. ${k.run_id ? 'This is a workflow step: its hand-off can only come from the turtle, so ask it again or answer in its terminal.' : 'Mark done records it as done with your word instead of a report.'}</p>
    <p>${k.run_id ? '' : `<button class="small go task-mark-done" data-task="${esc(k.id)}">Mark done</button> `}<button class="small secondary task-remind" data-task="${esc(k.id)}">Ask it to report</button>${k.run_id ? '' : ` <button class="small secondary task-cancel" data-task="${esc(k.id)}">Cancel task</button>`} <span class="msg" role="status"></span></p></section>`;
}
// A task waiting because the model service failed (#39, ADR 0028): Continue tries again in the same conversation
function modelWaitHtml(name, k, running) {
  const signin = /sign-in was refused/.test(k.report || '');
  return `<section class="card attention model-wait"><h2>${esc(name)} needs you: the model stopped answering</h2><p>${esc(k.report || '')}</p>
    <p class="hint">${signin ? '<a href="#connections">Open Connections</a> to check the sign-in. ' : ''}It picks up in the same conversation${running ? '' : ' (the turtle starts again)'}. You can also type in its terminal.</p>
    <p><button class="small go task-continue" data-task="${esc(k.id)}">Continue</button> <span class="msg"></span></p></section>`;
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.classList.contains('task-continue')) {
    const m = b.parentElement.querySelector('.msg');
    b.disabled = true; m.className = 'msg'; m.textContent = 'Working…';
    try { await api(`/api/tasks/${encodeURIComponent(b.dataset.task)}/continue`, { ...lastSize }); m.textContent = 'Trying again…'; }
    catch (er) { m.className = 'msg bad'; m.textContent = er.message; b.disabled = false; }
    refreshTurtleDetail(); refreshTurtles(); refreshRun();
    return;
  }
  if (b.classList.contains('task-remind') || b.classList.contains('task-mark-done')) {
    const m = b.parentElement.querySelector('.msg'), remind = b.classList.contains('task-remind');
    b.disabled = true; m.className = 'msg'; m.textContent = remind ? 'Asking…' : 'Saving…';
    const onRun = !!b.closest('#run-attention');
    try {
      await api(`/api/tasks/${encodeURIComponent(b.dataset.task)}/${remind ? 'remind' : 'mark-done'}`, {});
      m.textContent = remind ? 'Asked. It should report shortly.' : 'Marked done.';
    } catch (er) { m.className = 'msg bad'; m.textContent = er.message; b.disabled = false; return; }
    // The card goes away once dealt with: focus moves to the task (or the run) instead of being lost
    await Promise.all([onRun ? refreshRun() : refreshTurtleDetail(), refreshTurtles()]);
    const to = $(onRun ? '#h-run' : '#td-task-h');
    if (to && !document.activeElement?.closest?.('#td-attention, #run-attention')) to.focus();
    return;
  }
  if (b.classList.contains('turtle-start')) { b.disabled = true; b.textContent = 'Starting…'; b.classList.add('pending'); await startTurtle(b.dataset.tid); }
  if (b.classList.contains('turtle-stop')) { b.disabled = true; await stopTurtle(b.dataset.tid); refreshTurtleDetail(); }
  if (b.id === 'td-assign') { $('#assign-form').hidden = false; $('#assign-form').message.focus(); }
  if (b.classList.contains('task-cancel')) {
    if (!confirm('Cancel this task? The turtle is stopped if it is working on it, and released for other work.')) return;
    try { await api(`/api/tasks/${encodeURIComponent(b.dataset.task)}/cancel`, {}); } catch (er) { alert(er.message); }
    refreshTurtleDetail(); refreshTurtles();
  }
});
$('#assign-cancel').addEventListener('click', () => { $('#assign-form').reset(); $('#assign-form').hidden = true; });
$('#assign-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target, msg = $('#assign-msg');
  msg.className = 'msg'; msg.textContent = '';
  if (!f.message.value.trim()) { msg.className = 'msg bad'; msg.textContent = 'Describe the task first.'; f.message.focus(); return; }
  if (detail && detail.vm && !confirm(`${detail.name} is running. Assigning a task restarts it into a fresh conversation (its workspace is kept). Continue?`)) return;
  try {
    const r = await api(`/api/turtles/${encodeURIComponent(currentTurtle)}/assign`, { title: f.title.value, message: f.message.value, ...lastSize });
    f.reset(); f.hidden = true;
    msg.textContent = r.queued ? `Queued: ${r.message}` : 'Assigned. The turtle is starting on it.';
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
  refreshTurtleDetail(); refreshTurtles();
});
$('#td-rename').addEventListener('click', async () => {
  const name = prompt('New name for this turtle:', detail ? detail.name : '');
  if (!name) return;
  try { await api(`/api/turtles/${encodeURIComponent(currentTurtle)}/rename`, { name }); } catch (er) { alert(er.message); }
  refreshTurtleDetail(); refreshTurtles();
});
$('#td-delete').addEventListener('click', async () => {
  if (!detail || !confirm(`Delete ${detail.name} and its workspace? Its profile stays. This can't be undone.`)) return;
  try { await api(`/api/turtles/${encodeURIComponent(currentTurtle)}/delete`, {}); showPage('turtles'); } catch (er) { alert(er.message); }
  refreshTurtles();
});
// ----- new turtle -----
const tdialog = $('#turtle-dialog');
function openNewTurtle(profileId) {
  $('#turtle-form').reset(); $('#turtle-form-msg').textContent = '';
  $('#turtle-profile').innerHTML = profiles.map((p) => `<option value="${esc(p.id)}" ${p.id === profileId ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  tdialog.showModal();
  $('#turtle-form').name.focus();
}
$('#turtle-new').addEventListener('click', () => openNewTurtle(null));
// The empty list's own button does what New turtle does
document.addEventListener('click', (e) => { if (e.target.closest('.empty-new-turtle')) $('#turtle-new').click(); });
$('#turtle-cancel').addEventListener('click', () => tdialog.close());
$('#turtle-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target, msg = $('#turtle-form-msg');
  try {
    const r = await api('/api/turtles', { profile_id: f.profile_id.value, name: f.name.value });
    tdialog.close(); await refreshTurtles();
    location.hash = `#turtle/${encodeURIComponent(r.id)}`;
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
});

// ---------- profiles ----------
let profiles = [];
function accessText(p) {
  const n = (p.github_repos || '').split('\n').filter(Boolean).length;
  const caps = typeof capsNote === 'function' ? capsNote(p) : '';   // extensions-ui.js
  return (n ? `ChatGPT; GitHub ${p.github_access === 'read' ? 'read only' : 'read and write'} (${n} ${n === 1 ? 'repository' : 'repositories'})` : caps ? 'ChatGPT' : 'ChatGPT only') + caps;
}
function renderProfiles() {
  $('#profile-rows').innerHTML = profiles.length ? profiles.map((p) => {
    const mine = turtles.filter((tu) => tu.profile_id === p.id);
    return `<tr>
      <td><b>${esc(p.name)}</b> ${p.kind === 'example' ? '<span class="badge">Example</span>' : ''}</td><td>${esc(p.role || p.description)}</td>
      <td>${esc(accessText(p))}</td>
      <td>${mine.length ? mine.map((tu) => `<a href="#turtle/${encodeURIComponent(tu.id)}">${esc(tu.name)}</a>`).join(', ') : '<span class="hint">none yet</span>'}</td>
      <td class="nowrap"><button class="small go profile-newturtle" data-pid="${esc(p.id)}">New turtle</button>
          <button class="small secondary profile-edit" data-pid="${esc(p.id)}">Edit</button>
          <button class="small secondary profile-dup" data-pid="${esc(p.id)}">Duplicate</button>
          <a class="small-link" href="/api/profiles/${encodeURIComponent(p.id)}/export" download>Export</a></td></tr>`;
  }).join('') : '<tr><td colspan="5">No profiles yet. Create one, import one, or add the example profiles.</td></tr>';
  const exampleCount = profiles.filter((p) => p.kind === 'example').length;
  $('#profile-examples').hidden = exampleCount >= 3;
}
async function refreshProfiles() {
  try { profiles = (await api('/api/profiles')).profiles; renderProfiles(); } catch (e) { $('#profile-rows').innerHTML = `<tr><td colspan="5" class="msg bad">${esc(e.message)}</td></tr>`; }
}
const pform = $('#profile-form');
const pdialog = $('#profile-dialog');
let original = null;   // the profile's GitHub access as saved, to spot widening before saving
function renderProfileFiles(files) {
  $('#profile-files').innerHTML = files.length ? files.map((f) => `<li>${esc(f.name)} <span class="hint">(${Math.ceil(f.size / 1024)} KB)</span>
    <button type="button" class="small profile-file-del" data-name="${esc(f.name)}">remove</button></li>`).join('') : '<li class="hint">none</li>';
}
// Both lists feed the profile's one repository list (ADR 0045): bare owner/name is GitHub, gitlab:path is GitLab
const isGl = (r) => r.startsWith('gitlab:');
const repoName = (r) => (isGl(r) ? `GitLab ${r.slice(7)}` : r);
function selectedRepos() { return [...document.querySelectorAll('#gh-repo-list input:checked, #gl-repo-list input:checked')].map((i) => i.value); }
function renderRepoPicker(selected) {
  const box = $('#gh-repo-list');
  const installed = github && github.state === 'connected' ? github.repositories : [];
  const all = [...new Set([...installed, ...selected.filter((r) => !isGl(r))])].sort();
  if (!all.length) box.innerHTML = '<p class="hint">Connect GitHub on the <a href="#connections">Connections</a> page to choose repositories.</p>';
  else box.innerHTML = all.map((r, i) => `<label class="inline"><input type="checkbox" value="${esc(r)}" ${selected.includes(r) ? 'checked' : ''}>
    ${esc(r.split('/')[1])}${installed.includes(r) ? '' : ' <span class="hint">(not installed)</span>'}</label>`).join('');
  renderGlPicker(selected);
}
// GitLab: the projects Box Turtle has tokens for, the profile's own, and any added here (tokens are made on approval)
function renderGlPicker(selected, extra = []) {
  const on = typeof gitlab !== 'undefined' && gitlab && ['connected', 'attention'].includes(gitlab.state);
  const known = on ? (gitlab.projects || []).map((p) => p.repo) : [];
  const all = [...new Set([...known, ...selected.filter(isGl), ...extra])].sort();
  const ready = new Set(on ? (gitlab.projects || []).filter((p) => p.tokens && p.tokens.turtle).map((p) => p.repo) : []);
  $('#gl-repos-box').hidden = !on && !all.length;
  $('#gl-repo-add-row').hidden = !on;
  $('#gl-repo-list').innerHTML = !all.length
    ? '<p class="hint">No GitLab projects yet. Add one by its path, such as group/project.</p>'
    : all.map((r) => `<label class="inline" title="${esc(r.slice(7))}"><input type="checkbox" value="${esc(r)}" ${selected.includes(r) || extra.includes(r) ? 'checked' : ''}>
    ${esc(r.slice(7).split('/').pop())}${!on ? ' <span class="hint">(GitLab not connected)</span>' : ready.has(r) ? '' : ' <span class="hint">(tokens made on approval)</span>'}</label>`).join('');
}
function addGlProject() {
  const v = $('#gl-repo-add').value.trim().replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  const msg = $('#gl-repo-add-msg');
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/.test(v) || v.includes('..')) {
    msg.textContent = 'Give the project path, such as group/project or group/subgroup/project.'; return;
  }
  const id = `gitlab:${v}`;
  const cur = selectedRepos();
  if (!cur.includes(id)) cur.push(id);
  renderGlPicker(cur, [id]);
  $('#gl-repo-add').value = ''; msg.textContent = `Added ${v}.`;
  updateApproval();
}
function renderTools(tools) {
  const all = lastStatus?.tools?.length ? lastStatus.tools : ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
  $('#tool-list').innerHTML = all.map((t) => `<label class="inline"><input type="checkbox" name="tool" value="${esc(t)}" ${tools.includes(t) ? 'checked' : ''}> ${esc(t)}</label>`).join('');
}
// Spot widening (new repository, or read → write) as the owner edits; the server enforces the same rule
function updateApproval() {
  const repos = selectedRepos(), access = repos.length ? (pform.github_access.value || 'write') : '';
  const before = new Set(original?.repos || []);
  const added = repos.filter((r) => !before.has(r));
  const toWrite = access === 'write' && original?.access !== 'write' ? repos.filter((r) => before.has(r)) : [];
  const caps = typeof capsNewText === 'function' ? capsNewText(original?.caps) : [];   // extensions-ui.js
  const box = $('#approve-box');
  if (!added.length && !toWrite.length && !caps.length) { box.hidden = true; $('#approve-check').checked = false; }
  else {
    const parts = [];
    if (added.length) parts.push(`${access === 'write' ? 'read and write' : 'read'} access to <b>${added.map((r) => esc(repoName(r))).join(', ')}</b>`);
    if (toWrite.length) parts.push(`write access (push branches, open pull or merge requests) to <b>${toWrite.map((r) => esc(repoName(r))).join(', ')}</b>`);
    if (caps.length) parts.push(caps.map((c) => `<b>${esc(c)}</b>`).join(', '));
    const widened = [...added, ...toWrite];
    const ghNote = 'They are told never to push to or merge into main, and git pushes to main are blocked, but this is a guard: GitHub would still let their token merge pull requests. Requiring a review on main on GitHub stops them merging their own.';
    const glNote = "On GitLab they reach only these projects, through Box Turtle, which refuses approving and merging. Git pushes to main are blocked in the turtle, and GitLab's protection of main (on by default) refuses their Developer token. Box Turtle makes the projects' tokens when you save. Before your first Approve and merge, lock main on each project (the profile editor, or the button on the approval): Box Turtle merges on GitLab only once main is locked.";   // #174
    const note = !widened.length ? ''
      : access === 'write' || toWrite.length
      ? [widened.some((r) => !isGl(r)) ? ghNote : '', widened.some(isGl) ? glNote : ''].filter(Boolean).join(' ')
      : `Read only: they can't change anything there.${widened.some(isGl) ? " Box Turtle makes the GitLab projects' tokens when you save." : ''}`;
    $('#approve-text').innerHTML = `This gives turtles from this profile ${parts.join(' and ')}. ${note}`;
    box.hidden = false;
  }
  checkProtection(access === 'write' ? repos.filter((r) => !isGl(r)) : []);
  checkGlProtection(access === 'write' ? repos.filter(isGl) : []);
}
let protectionReq = 0, protectionRepos = [];
// Main-branch lock (ADR 0024): only merges you approve can update a locked main; turtles can't merge or push to it
function lockLine(x, merger) {
  const name = esc(x.repo.split('/')[1]);
  if (x.locked) return `<li>${name}: <span class="badge ok">Main locked</span> only merges you approve can update ${esc(x.branch)}</li>`;
  if (!x.protectable) return `<li>${name}: GitHub can't lock branches of private repositories on your plan; the guard inside each turtle is the only protection</li>`;
  if (!merger) return `<li>${name}: not locked. <a href="#connections">Set up merging</a> first, then lock main here.</li>`;
  if (x.locked === null) return `<li>${name}: not locked. Add ${name} to the merging app on GitHub (<a href="#connections">Connections</a>), then lock main here.</li>`;
  return `<li>${name}: not locked. <button type="button" class="small gh-lock" data-repo="${esc(x.repo)}">Lock main</button></li>`;
}
async function checkProtection(repos) {
  const el = $('#gh-protection'), mine = ++protectionReq;
  protectionRepos = repos;
  if (!repos.length) { el.innerHTML = ''; return; }
  el.innerHTML = '<p class="hint">Checking whether main is locked on GitHub…</p>';
  try {
    const r = await api(`/api/github/protection?repos=${encodeURIComponent(repos.join(','))}`);
    if (mine !== protectionReq) return;
    const merger = github?.merger?.state === 'connected';
    const open = r.repos.filter((x) => !x.locked);
    el.innerHTML = open.length ? `<div class="note"><b>Main isn't locked</b> for ${open.map((x) => esc(x.repo.split('/')[1])).join(', ')}.
      Turtles are told never to merge or push to main, and a guard inside each turtle refuses it, but with write access
      GitHub would still let them. Locking main lets only merges you approve here update it.
      <ul>${r.repos.map((x) => lockLine(x, merger)).join('')}</ul><span id="gh-lock-msg" class="msg"></span></div>`
      : `<p class="hint">Main is locked for every repository with write access: only merges you approve can update it.</p>`;
  } catch (e) { if (mine === protectionReq) el.innerHTML = `<p class="hint">Couldn't check whether main is locked: ${esc(e.message)}</p>`; }
}
// GitLab (#157): Approve and merge needs main locked, read back from GitLab right before each merge. Locked means push
// "No one", merge "Maintainers", force push off, across every rule covering main; the merger token a Maintainer and the
// turtle token below. GitLab Free can't name one merger, so GitLab Maintainers and Owners can still merge in GitLab.
let glProtectionReq = 0, glProtectionRepos = [];
function glLockLine(x) {
  const name = esc(String(x.repo).replace(/^gitlab:/, ''));
  if (x.locked === true) return `<li>${name}: <span class="badge ok">Main locked</span> no one may push to ${esc(x.branch)} and only Maintainers may merge; Box Turtle merges only what you approve</li>`;
  if (x.locked === null) return `<li>${name}: <span class="badge warn">Can't tell</span> ${esc(x.why || '')}. Approve and merge is refused until Box Turtle can check it.</li>`;
  return `<li>${name}: not locked (${esc(x.why || '')}). <button type="button" class="small secondary gl-lock" data-repo="${esc(x.repo)}">Lock main</button></li>`;
}
async function checkGlProtection(repos) {
  const el = $('#gl-protection'), mine = ++glProtectionReq;
  glProtectionRepos = repos;
  if (!repos.length) { el.innerHTML = ''; return; }
  el.innerHTML = '<p class="hint">Checking whether main is locked on GitLab…</p>';
  const always = '<p class="hint">GitLab Maintainers and Owners can still merge in GitLab\'s own pages; Box Turtle can\'t stop that. A run whose merge request they merge at the tested commit ends as done, recorded as merged outside your approval.</p>';
  try {
    const r = await api(`/api/gitlab/protection?repos=${encodeURIComponent(repos.join(','))}`);
    if (mine !== glProtectionReq) return;
    if (!r.ok) throw new Error(r.error || 'GitLab didn\'t answer');
    const open = r.repos.filter((x) => x.locked !== true);
    el.innerHTML = (open.length ? `<div class="note"><b>Main isn't locked on GitLab</b> for ${open.map((x) => esc(String(x.repo).replace(/^gitlab:/, ''))).join(', ')}.
      Approve and merge on GitLab needs it: Box Turtle checks the lock again right before each merge and refuses if it doesn't hold.
      Lock main sets push to "No one", merge to "Maintainers" and turns force push off.
      <ul>${r.repos.map(glLockLine).join('')}</ul><span id="gl-lock-msg" class="msg" role="status"></span></div>`
      : '<p class="hint">Main is locked on GitLab for every project with write access: only Maintainers may merge, and Box Turtle merges only what you approve.</p>') + always;
  } catch (e) { if (mine === glProtectionReq) el.innerHTML = `<p class="hint">Couldn't check whether main is locked on GitLab: ${esc(e.message)}</p>${always}`; }
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button.gl-lock');
  if (!b) return;
  b.disabled = true; b.textContent = 'Locking…';
  const repo = b.dataset.repo;
  try {
    await api('/api/gitlab/lock', { repo });
    await checkGlProtection(glProtectionRepos);
    // Said where you are, and focus goes to the next project to lock, or to what was said (the button is gone)
    const said = `Locked main in ${repo.replace(/^gitlab:/, '')}.`;
    let m = $('#gl-lock-msg');
    if (!m) { m = document.createElement('p'); m.setAttribute('role', 'status'); $('#gl-protection').prepend(m); }
    m.className = 'msg ok'; m.textContent = said; m.tabIndex = -1;
    ($('#gl-protection button.gl-lock') || m).focus();
  } catch (er) {
    b.disabled = false; b.textContent = 'Lock main';
    const m = $('#gl-lock-msg'); if (m) { m.className = 'msg bad'; m.textContent = er.message; }
    b.focus();
  }
});
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button.gh-lock');
  if (!b) return;
  b.disabled = true; b.textContent = 'Locking…';
  try {
    await api('/api/github/lock', { repo: b.dataset.repo });
    checkProtection(protectionRepos);
  } catch (er) {
    b.disabled = false; b.textContent = 'Lock main';
    const m = $('#gh-lock-msg'); if (m) { m.className = 'msg bad'; m.textContent = er.message; }
  }
});
document.addEventListener('change', (e) => {
  if (e.target.closest('#gh-repo-list') || e.target.closest('#gl-repo-list') || e.target.name === 'github_access') updateApproval();
});
$('#gl-repo-add-btn').addEventListener('click', addGlProject);
$('#gl-repo-add').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addGlProject(); } });
async function openProfile(pid) {
  $('#gl-repo-add-msg').textContent = '';
  pform.reset(); $('#profile-msg').textContent = ''; $('#name-err').textContent = ''; pform.name.removeAttribute('aria-invalid');
  $('#profile-advanced').open = false;
  pform.mem_mb.max = lastStatus?.mem_max || 2048;
  $('#mem-hint').textContent = `512 is enough for most work (up to ${pform.mem_mb.max}).`;
  if (!github) await refreshGithub();   // the repository list comes from GitHub's status, which may still be loading
  let prof = { github_repos: [], github_access: 'write', tools: ['read', 'bash', 'edit', 'write'], mem_mb: 512, workspace_gb: 10 };
  if (pid) prof = (await api(`/api/profiles/${encodeURIComponent(pid)}`)).profile;
  for (const k of ['id', 'name', 'role', 'responsibilities', 'instructions', 'info_sources', 'agents_md', 'thinking', 'mem_mb', 'workspace_gb']) pform[k].value = prof[k] ?? '';
  await fillProfileModel(pid ? prof : null);   // models-ui.js
  pform.github_access.value = prof.github_access || 'write';
  original = pid ? { repos: prof.github_repos, access: prof.github_access, caps: prof.capabilities || [] } : { repos: [], access: '', caps: [] };
  renderRepoPicker(prof.github_repos || []);
  await refreshExts();   // extensions-ui.js: fresh, so the editor shows what is installed now
  openCaps(pid ? prof.capabilities || [] : []);
  renderTools(prof.tools || []);
  renderProfileFiles(prof.files || []);
  $('#profile-dialog-title').textContent = pid ? `Edit profile: ${prof.name}${prof.kind === 'example' ? ' (example)' : ''}` : 'New profile';
  $('#profile-files-box').hidden = !pid;
  $('#profile-more').hidden = !pid;
  if (pid) $('#profile-export').href = `/api/profiles/${encodeURIComponent(pid)}/export`;
  updateApproval();
  if (!pdialog.open) pdialog.showModal();
  pform.name.focus();
}
function profileBody() {
  const repos = selectedRepos();
  return { name: pform.name.value, role: pform.role.value, responsibilities: pform.responsibilities.value,
    instructions: pform.instructions.value, info_sources: pform.info_sources.value, agents_md: pform.agents_md.value,
    ...profileModelBody(), thinking: pform.thinking.value,
    tools: [...document.querySelectorAll('#tool-list input:checked')].map((i) => i.value),
    mem_mb: Number(pform.mem_mb.value), workspace_gb: Number(pform.workspace_gb.value),
    github_repos: repos, github_access: repos.length ? pform.github_access.value || 'write' : '',
    capabilities: collectCaps(),   // extensions-ui.js; throws a message for a limit it can't read
    approve_access: $('#approve-check').checked };
}
async function saveProfile() {
  const msg = $('#profile-msg'); msg.className = 'msg'; msg.textContent = '';
  $('#name-err').textContent = ''; pform.name.removeAttribute('aria-invalid');
  if (!pform.name.value.trim()) { $('#name-err').textContent = 'Give the profile a name.'; pform.name.setAttribute('aria-invalid', 'true'); pform.name.focus(); return null; }
  if (!$('#approve-box').hidden && !$('#approve-check').checked) {
    msg.className = 'msg bad'; msg.textContent = 'Approve the new access first (or remove it).'; $('#approve-check').focus(); return null;
  }
  let body;
  try { body = profileBody(); } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; return null; }
  if (pform.id.value) body.id = pform.id.value;
  const r = await fetch('/api/profiles', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((x) => x.json());
  if (!r.ok) {
    if (r.field === 'name') { $('#name-err').textContent = r.error; pform.name.setAttribute('aria-invalid', 'true'); pform.name.focus(); }
    else { msg.className = 'msg bad'; msg.textContent = r.error; }
    if (r.needs_approval) { $('#approve-box').hidden = false; $('#approve-text').textContent = r.error; }
    return null;
  }
  const isNew = !pform.id.value;
  pform.id.value = r.id;
  original = { repos: body.github_repos, access: body.github_access, caps: body.capabilities };
  capsOrig = body.capabilities;
  updateApproval();
  refreshProfiles();
  return { id: r.id, isNew };
}
$('#profile-new').addEventListener('click', () => openProfile(null));
$('#profile-cancel').addEventListener('click', () => pdialog.close());
pform.addEventListener('submit', async (e) => {
  e.preventDefault();
  const saved = await saveProfile();
  if (!saved) return;
  if (!saved.isNew) { pdialog.close(); return; }
  $('#profile-msg').textContent = 'Created. You can add input files under Advanced options.';
  $('#profile-dialog-title').textContent = `Edit profile: ${pform.name.value}`;
  $('#profile-files-box').hidden = false; $('#profile-more').hidden = false;
  $('#profile-export').href = `/api/profiles/${encodeURIComponent(saved.id)}/export`;
});
$('#profile-save-start').addEventListener('click', async () => {
  const saved = await saveProfile();
  if (!saved) return;
  pdialog.close();
  await startProfile(saved.id, pform.name.value);
});
$('#profile-file-upload').addEventListener('click', async () => {
  const msg = $('#profile-msg'); msg.className = 'msg';
  try {
    const files = await readFiles($('#profile-file-input'));
    if (!files.length) return;
    const r = await api(`/api/profiles/${encodeURIComponent(pform.id.value)}/files`, { files });
    renderProfileFiles(r.files); $('#profile-file-input').value = ''; msg.textContent = 'Files added.'; refreshProfiles();
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
});
$('#profile-delete').addEventListener('click', async () => {
  if (!confirm(`Delete the profile "${pform.name.value}", its files and its turtle's workspace? This can't be undone.`)) return;
  try { await api(`/api/profiles/${encodeURIComponent(pform.id.value)}/delete`, {}); }
  catch (er) { const msg = $('#profile-msg'); msg.className = 'msg bad'; msg.textContent = er.message; return; }
  pdialog.close(); refreshProfiles();
});
$('#profile-duplicate').addEventListener('click', () => duplicateProfile(pform.id.value));
async function duplicateProfile(pid) {
  try {
    const r = await api(`/api/profiles/${encodeURIComponent(pid)}/duplicate`, {});
    await refreshProfiles();
    await openProfile(r.id);
    $('#profile-msg').textContent = `Created "${r.name}". GitHub access isn't copied: choose and approve it here if this profile needs it.`;
  } catch (er) { alert(er.message); }
}
$('#profile-examples').addEventListener('click', async () => {
  const msg = $('#profiles-msg');
  try {
    const r = await api('/api/profiles/examples', {});
    msg.className = 'msg'; msg.textContent = r.added.length ? `Added: ${r.added.join(', ')}.` : 'The examples are already here (or a profile already uses their names).';
    refreshProfiles();
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
});
$('#profile-import').addEventListener('click', () => $('#profile-import-file').click());
$('#profile-import-file').addEventListener('change', async (e) => {
  const msg = $('#profiles-msg'); msg.className = 'msg';
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  try {
    if (file.size > 15 * 1024 * 1024) throw new Error('That file is too large for a profile.');
    let data;
    try { data = JSON.parse(await file.text()); } catch { throw new Error('That file isn\'t a Box Turtle profile (not JSON).'); }
    let r = await fetch('/api/profiles/import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data }) }).then((x) => x.json());
    if (!r.ok && r.needs_approval) {
      if (!confirm(`${r.error}\n\nImport it with this access?`)) { msg.textContent = 'Import cancelled.'; return; }
      r = await fetch('/api/profiles/import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data, approve_access: true }) }).then((x) => x.json());
    }
    if (!r.ok) throw new Error(r.error);
    msg.textContent = `Imported "${r.name}".${r.model_missing ? ` Its model is ${r.model_missing}, a model server that isn't set up here: add it on the Connections page, or choose another model for the profile.` : ''}`;
    await refreshProfiles();
    openProfile(r.id);
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
});
async function startProfile(pid, label) {   // "Save and start": the profile's first turtle
  try {
    const r = await api(`/api/profiles/${encodeURIComponent(pid)}/start`, termSize());
    if (r.queued) { showPage('turtles'); $('#turtles-msg').textContent = `Queued: ${r.message}`; } else attach(r.id, label, r.turtle);
  } catch (er) { showPage('turtles'); alert(er.message); }
  refreshStatus(); refreshTurtles();
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.classList.contains('profile-edit')) openProfile(b.dataset.pid);
  if (b.classList.contains('profile-dup')) duplicateProfile(b.dataset.pid);
  if (b.classList.contains('profile-file-del')) {
    const r = await api(`/api/profiles/${encodeURIComponent(pform.id.value)}/files/delete`, { name: b.dataset.name });
    renderProfileFiles(r.files); refreshProfiles();
  }
  if (b.classList.contains('profile-newturtle')) openNewTurtle(b.dataset.pid);
});

// ---------- GitHub ----------
let github = null;
const PROVIDERS = { openai: 'OpenAI (ChatGPT subscription)', 'openai-codex': 'OpenAI Codex', anthropic: 'Anthropic' };
function setBadge(el, text, kind) { el.textContent = text; el.className = `badge ${kind}`; }
const connState = { model: null, github: null, gitlab: null };
// ----- connection status: one vocabulary, text and icon, never colour alone (#34) -----
const STATUS = {
  connected: ['Connected', 'ok', 'i-check'], off: ['Not set up', '', 'i-off'], action: ['Action required', 'warn', 'i-alert'],
  error: ['Error', 'bad', 'i-error'], checking: ['Checking…', '', 'i-clock'],
  disabled: ['Disabled', '', 'i-pause'],   // an installed extension turned off (#82)
};
function setStatus(el, key, label = null) {
  if (!el) return;
  const [text, kind, icon] = STATUS[key] || STATUS.checking;
  el.className = `status ${kind}`;
  el.innerHTML = `<svg class="ic" aria-hidden="true"><use href="#${icon}"/></svg>${esc(label || text)}`;
  el.dataset.status = key;
}
// What each connection is, for the page, the filters, search and the catalog
const CONNS = {
  model: { name: 'ChatGPT subscription', provider: 'OpenAI', icon: 'i-model', desc: 'The model your turtles use.' },
  turtle: { name: 'Turtle access', provider: 'GitHub', icon: 'i-branch', desc: 'Repository access for turtles, as each profile allows.' },
  merger: { name: 'Approved merges', provider: 'GitHub', icon: 'i-shield', desc: 'Merges only what you approve, and locks main. Turtles never get it.' },
  backup: { name: 'Backups', provider: 'GitHub', icon: 'i-db', desc: 'A private copy of your setup in a repository you own.' },
  servers: { name: 'Model servers', provider: 'OpenAI-compatible', icon: 'i-server', desc: 'Ollama, vLLM, llama.cpp or a hosted service: your own models for turtles.' },
  gitlab: { name: 'GitLab', provider: 'GitLab Community Edition', icon: 'i-branch', desc: 'Projects on your own GitLab server. Box Turtle makes the project tokens itself.' },
};
const conn = { model: 'checking', turtle: 'checking', merger: 'checking', backup: 'checking', servers: 'checking', gitlab: 'checking' };
let connChecked = null;

function renderModel(c) {
  const p = (c.providers || [])[0];
  const facts = $('#model-facts'), att = $('#model-attention');
  if (c.ok && c.stored && p && c.needs_attention) {
    connState.model = 'attention'; conn.model = 'action';
    att.innerHTML = `<p class="note">The sign-in stopped working (for example after signing out of ChatGPT everywhere), so turtles
      can't start. Sign in again.<br><span class="hint">${esc(c.needs_attention)}</span></p>`;
  } else if (c.ok && c.stored && p) {
    connState.model = 'ok'; conn.model = 'connected'; att.innerHTML = '';
  } else {
    connState.model = c.ok ? 'off' : 'attention'; conn.model = c.ok ? 'off' : 'error';
    att.innerHTML = c.ok ? '' : `<p class="note">${esc(c.error || 'Could not read the sign-in status.')}</p>`;
  }
  setStatus($('#model-state'), conn.model); setStatus($('#ov-model'), conn.model);
  if (c.ok && c.stored && p) {
    const left = p.minutes_left > 0 ? `valid ${p.minutes_left} more min, then renewed automatically` : 'renewed at the next start';
    facts.innerHTML = `<dt>Account</dt><dd>${esc(PROVIDERS[p.name] || p.name)}</dd>
      <dt>Pass for turtles</dt><dd>${esc(left)}</dd>
      <dt>Used by</dt><dd>${typeof models !== 'undefined' && models ? esc(usedText(models.openai_used_by)) : '…'}</dd>`;
    $('#signin-start').textContent = 'Reconnect';
    $('#model-menu').hidden = false;
  } else {
    facts.innerHTML = `<dt>Status</dt><dd>No sign-in stored. Turtles can't start until you sign in.</dd>`;
    $('#signin-start').textContent = 'Sign in';
    $('#model-menu').hidden = true; $('#model-menu').open = false;
  }
  renderAttention();
  renderConnections();
}
$('#model-disconnect').addEventListener('click', async () => {
  $('#model-menu').open = false;
  if (!confirm('Disconnect ChatGPT? Box Turtle forgets the sign-in on this computer. Running turtles keep working until their pass expires (under an hour); new turtles can\'t start until you sign in again. Profiles and workflows are kept.')) return;
  const msg = $('#signin-msg'); msg.className = 'msg';
  try { await api('/api/cred/disconnect', {}); msg.textContent = 'Disconnected.'; refreshStatus(); }
  catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
});
document.addEventListener('click', (e) => {   // close the ⋯ menu when clicking elsewhere
  const m = $('#model-menu');
  if (m.open && !m.contains(e.target)) m.open = false;
});
// The merging app (ADR 0024): the only app allowed to update a locked main, used only when you approve a merge
function mergerHtml(m) {
  if (!github || github.state !== 'connected') return `<p>Set up <b>Turtle access</b> first: the merging app works on the same repositories.</p>`;
  if (m.state === 'not_connected') return `<p>Turtles and merges use separate GitHub Apps, so a turtle can never merge into main
      itself: only merges you approve here can, once main is locked. Set up the second app the same way:</p>
    <ol><li><b>Create the merging app:</b> GitHub opens with its settings filled in (code, pull requests, repository
      settings for locking main). Click <i>Create GitHub App</i>. Its key stays on this computer; turtles never get it.</li>
      <li><b>Install it</b> on the repositories whose pull requests you approve here.</li>
      <li><b>Lock main</b> for each repository in the profile editor.</li></ol>
    <div class="card-actions"><button type="button" class="gh-connect" data-app="merger">Set up merging</button><span id="gh-merger-msg" class="msg"></span></div>`;
  if (m.state === 'not_installed') return `<p>The merging app <b>${esc(m.app)}</b> exists. Install it on the repositories turtles use.</p>
    <div class="card-actions"><a class="button" href="${esc(m.install_url)}" target="_blank" rel="noopener noreferrer">Install on GitHub ↗</a>
      <button type="button" class="secondary" id="gh-recheck">I've installed it</button>
      <button type="button" class="secondary gh-disconnect" data-app="merger">Start over</button><span id="gh-merger-msg" class="msg"></span></div>`;
  if (m.state === 'attention') return `<p class="note">Box Turtle couldn't use the merging app: ${esc(m.error || '')}</p>
    <div class="card-actions"><button type="button" class="secondary gh-disconnect" data-app="merger">Disconnect merging</button><span id="gh-merger-msg" class="msg"></span></div>`;
  const missing = (github?.repositories || []).filter((r) => !m.repositories.includes(r));
  return `<dl class="facts"><dt>App</dt><dd>${esc(m.app)}</dd>
      <dt>Repositories</dt><dd>${m.selection === 'all' ? `All (${m.repositories.length})` : `${m.repositories.length} selected`}</dd>
      <dt>Used for</dt><dd>Approve and merge (only the tested commit), Lock main. Never given to a turtle.</dd></dl>
    ${missing.length ? `<p class="note">Not installed on ${missing.length} of the turtle app's repositories, so you can't approve merges there yet.</p>` : ''}
    <p class="hint">Lock main for each repository in <a href="#turtles">Turtles</a> → Edit → GitHub repositories.</p>
    <div class="card-actions"><a class="button secondary" href="${esc(m.settings_url)}" target="_blank" rel="noopener noreferrer">Choose repositories on GitHub ↗</a>
      <button type="button" class="secondary gh-disconnect" data-app="merger">Disconnect merging</button><span id="gh-merger-msg" class="msg"></span></div>`;
}
async function refreshGithub() {
  const box = $('#github-detail');
  try {
    github = await fetch('/api/github').then((r) => r.json());
    if (!github.ok) throw new Error(github.error || 'unknown error');
    if (github.state === 'not_connected') {
      connState.github = 'off'; conn.turtle = 'off';
      box.innerHTML = `<ol>
          <li><b>Create the app:</b> GitHub opens with the Box Turtle app's settings filled in (no webhooks; access to code,
            pull requests and issues). Click <i>Create GitHub App</i>. Its key comes back to this computer only.</li>
          <li><b>Install it</b> on only the repositories turtles may use.</li>
        </ol>
        <div class="card-actions"><button type="button" id="gh-connect" class="gh-connect" data-app="turtle">Connect GitHub</button><span id="gh-msg" class="msg"></span></div>
        <details><summary>Prefer the command line?</summary><p class="hint">Create the app on github.com yourself, then run
          <code>python3 -I ~/.local/share/box-turtle/host/bt-github.py setup --app-id &lt;ID&gt; --key &lt;file&gt;.pem</code>.</p></details>`;
    } else if (github.state === 'not_installed') {
      connState.github = 'not_installed'; conn.turtle = 'action';
      box.innerHTML = `<p>The app <b>${esc(github.app)}</b> exists. Install it on the repositories turtles may use; choose
          <i>Only select repositories</i> to set a hard limit.</p>
        <div class="card-actions"><a class="button" href="${esc(github.install_url)}" target="_blank" rel="noopener noreferrer">Install on GitHub ↗</a>
          <button type="button" class="secondary" id="gh-recheck">I've installed it</button>
          <button type="button" id="gh-disconnect" class="secondary gh-disconnect" data-app="turtle">Start over</button><span id="gh-msg" class="msg"></span></div>`;
    } else {
      connState.github = 'ok'; conn.turtle = 'connected';
      const all = github.selection === 'all';
      const n = github.repositories.length;
      box.innerHTML = `<dl class="facts">
          <dt>App</dt><dd>${esc(github.app)} on ${esc(github.account)}</dd>
          <dt>Turtles commit as</dt><dd><code>${esc(github.bot)}</code></dd>
          <dt>Repositories</dt><dd>${all ? `All (${n}), including new ones` : `${n} selected`}</dd>
          <dt>Passes for turtles</dt><dd>1 hour, for the profile's repositories only, renewed automatically</dd>
        </dl>
        ${all ? `<p class="note">The app can reach <b>all</b> your repositories, so each profile's repository list is the only limit.
          To set a hard limit, choose <i>Only select repositories</i> on GitHub.</p>` : ''}
        <p class="hint">Give a profile access in <a href="#turtles">Turtles</a> → Edit → GitHub repositories.</p>
        <div class="card-actions"><a class="button secondary" href="${esc(github.settings_url)}" target="_blank" rel="noopener noreferrer">Choose repositories on GitHub ↗</a>
          <button type="button" id="gh-disconnect" class="secondary gh-disconnect" data-app="turtle">Disconnect</button><span id="gh-msg" class="msg"></span></div>`;
    }
  } catch (e) {
    connState.github = 'attention'; conn.turtle = 'error';
    box.innerHTML = `<p class="note">Box Turtle couldn't use the GitHub App: ${esc(e.message)}</p>
      <p class="hint">If the app or its key was deleted on GitHub, disconnect and connect again.</p>
      <div class="card-actions"><button type="button" id="gh-disconnect" class="secondary gh-disconnect" data-app="turtle">Disconnect</button><span id="gh-msg" class="msg"></span></div>`;
    github = null;
  }
  const m = github?.state === 'connected' ? (github.merger || { state: 'not_connected' }) : null;
  conn.merger = !m ? 'off' : m.state === 'connected' ? 'connected' : m.state === 'not_connected' ? 'off' : 'action';
  $('#merger-detail').innerHTML = mergerHtml(m || {});
  setStatus($('#ov-github'), conn.turtle);
  renderAttention();
  renderConnections();
  if (pdialog.open) renderRepoPicker(selectedRepos());   // keep the editor's list current, keeping the ticks
}

// ----- the Connections page: summary, sub-cards, filters, search, catalog, side panel (#34) -----
const plural = (n, word) => `${n} ${n === 1 ? word : word.endsWith('y') ? `${word.slice(0, -1)}ies` : `${word}s`}`;
function connMeta(k) {
  const st = conn[k];
  const dot = '<span aria-hidden="true">·</span>';
  if (k === 'turtle') {
    if (st === 'connected') return `<span><svg class="ic"><use href="#i-repo"/></svg>${github.selection === 'all' ? `All ${github.repositories.length} repositories` : plural(github.repositories.length, 'repository')}</span>${dot}<span><svg class="ic"><use href="#i-clock"/></svg>Pass: 1 hour, renewed automatically</span>`;
    if (st === 'action') return 'Install the app on GitHub to finish.';
    if (st === 'error') return "Box Turtle can't use the GitHub App.";
    return 'Where turtles keep and share their work on GitHub.';
  }
  if (k === 'merger') {
    const m = github?.merger;
    if (st === 'connected') {
      const missing = (github.repositories || []).filter((r) => !m.repositories.includes(r)).length;
      return `<span><svg class="ic"><use href="#i-repo"/></svg>${plural(m.repositories.length, 'repository')}</span>${dot}<span>${missing ? `Not on ${missing} of the turtles' repositories` : 'Used only when you approve'}</span>`;
    }
    if (conn.turtle !== 'connected') return 'Set up Turtle access first.';
    if (st === 'action') return m?.state === 'not_installed' ? 'Install the app on GitHub to finish.' : "Box Turtle can't use the merging app.";
    return 'Strongly recommended: only merges you approve can reach main.';
  }
  if (k === 'backup') {
    const a = backup?.app || {};
    if (st === 'connected') return `<span><svg class="ic"><use href="#i-repo"/></svg>${bkProvider() === 'gitlab' ? 'GitLab ' : ''}${esc(String(a.repo).replace(/^gitlab:/, ''))} (private)</span>${dot}<span>Automatic backups ${backup.enabled ? 'on' : 'off'}</span>${dot}<span>Last backup: ${backup.last_ok ? esc(ago(backup.last_ok)) : 'none yet'}</span>`;
    if (st === 'action') return a.state === 'not_installed' ? 'Install the app on your backup repository to finish.' : esc(a.error || 'A check failed: nothing is uploaded until it is fixed.');
    if (st === 'error') return bkProvider() === 'gitlab' ? "Couldn't check the backup project." : "Couldn't check the backup app.";
    if (bkProvider() === 'gitlab' && a.state === 'not_set') return 'Backups go to GitLab: choose the private project to finish.';
    return 'Optional. Nothing is uploaded until you set it up.';
  }
  return '';
}
const actionLabel = (k) => (k === 'servers' ? 'Add a model server' : k === 'gitlab' ? (conn.gitlab === 'off' ? 'Set up' : conn.gitlab === 'connected' ? 'Manage' : 'Fix') : k === 'model' ? (conn.model === 'connected' ? 'Reconnect' : 'Sign in')
  : conn[k] === 'connected' ? 'Manage' : conn[k] === 'off' ? 'Set up' : conn[k] === 'checking' ? 'Manage' : 'Fix');
let connFilter = 'all';
function renderConnections() {
  if (typeof renderGitlab === 'function') renderGitlab();   // gitlab-ui.js
  setStatus($('#gh-state'), conn.turtle); setStatus($('#mg-state'), conn.merger); setStatus($('#bk-state'), conn.backup);
  for (const [k, sel] of [['turtle', '#gh'], ['merger', '#mg'], ['backup', '#bk']]) {
    $(`${sel}-meta`).innerHTML = conn[k] === 'checking' ? '' : connMeta(k);
    const b = $(`${sel}-manage`);
    b.textContent = actionLabel(k);
    b.classList.toggle('secondary', conn[k] === 'connected' || conn[k] === 'checking');
    b.disabled = k === 'merger' && conn.turtle !== 'connected';
  }
  const gh = [conn.turtle, conn.merger, conn.backup];
  setStatus($('#gh-agg'), gh.includes('checking') ? 'checking' : gh.includes('error') ? 'error' : gh.includes('action') ? 'action' : conn.turtle === 'connected' ? 'connected' : 'off');
  // summary
  const keys = Object.keys(CONNS), done = keys.filter((k) => conn[k] === 'connected').length;
  const checking = keys.some((k) => conn[k] === 'checking');
  $('#sum-active').textContent = checking ? '–' : `${done} of ${keys.length}`;
  $('#sum-active-label').textContent = 'Connected services';
  $('#sum-repos').textContent = conn.turtle === 'connected' ? String(github.repositories.length) : conn.turtle === 'checking' ? '–' : '0';
  const bkey = conn.backup === 'connected' ? (backup.error ? 'action' : 'connected') : conn.backup;
  setStatus($('#sum-backup'), bkey, conn.backup === 'connected' ? (backup.error ? 'Last backup failed' : backup.enabled ? 'On' : 'Off') : null);
  $('#sum-checked').textContent = checking || !connChecked ? 'Checking…' : `Last checked ${ago(connChecked)}`;
  // filter counts, filter and search
  const count = (f) => keys.filter((k) => f === 'all' || (f === 'connected' ? conn[k] === 'connected' : conn[k] === 'off')).length;
  for (const f of ['all', 'connected', 'available']) $(`#cf-${f}`).textContent = checking ? '' : count(f);
  const q = $('#conn-search').value.trim().toLowerCase();
  let shown = 0;
  document.querySelectorAll('#page-connections .provider').forEach((card) => {
    let any = false;
    card.querySelectorAll('.conn[data-conn]').forEach((el) => {
      const k = el.dataset.conn;
      const okFilter = connFilter === 'all' || (connFilter === 'connected' ? conn[k] === 'connected' : conn[k] === 'off');
      const hay = `${el.dataset.search} ${CONNS[k] ? `${CONNS[k].name} ${CONNS[k].provider}` : ''}`.toLowerCase();
      const show = okFilter && (!q || q.split(/\s+/).every((w) => hay.includes(w)));
      el.hidden = !show; any = any || show; shown += show ? 1 : 0;
    });
    card.hidden = !any;
  });
  $('#conn-empty').hidden = shown > 0;
  $('.providers').classList.toggle('single', [...$('.providers').querySelectorAll('.provider')].filter((c) => !c.hidden).length < 2);
  // repository details
  if (github?.state === 'connected') {
    const m = github.merger?.state === 'connected' ? github.merger.repositories : [];
    const repos = [...new Set([...github.repositories, ...m])].sort();
    const bk = backup?.app?.state === 'ready' && bkProvider() === 'github' ? backup.app.repo : null;
    $('#repo-sum').textContent = `${github.account} · ${plural(repos.length, 'repository')}${bk ? ' + backups' : ''}`;
    const yes = (on) => (on ? '<svg class="ic ok" aria-hidden="true"><use href="#i-check"/></svg>Yes' : '<span class="hint">No</span>');
    $('#repo-table').innerHTML = `<table class="repo-table"><thead><tr><th>Repository</th><th>Turtle access</th><th>Approved merges</th></tr></thead><tbody>
      ${repos.map((r) => `<tr><td><code>${esc(r)}</code></td><td>${yes(github.repositories.includes(r))}</td><td>${yes(m.includes(r))}</td></tr>`).join('')}
      ${bk ? `<tr><td><code>${esc(bk)}</code></td><td colspan="2">Backups only (the backup app). Turtles can't reach it.</td></tr>` : ''}</tbody></table>
      <p class="hint">Each profile then chooses which of the turtle repositories it may use, read only or read and write.</p>`;
  } else {
    $('#repo-sum').textContent = '';
    $('#repo-table').innerHTML = '<p class="hint">No repositories yet: set up Turtle access first.</p>';
  }
  // add more connections and the catalog: only what Box Turtle supports
  const avail = keys.filter((k) => conn[k] === 'off' && !(k === 'merger' && conn.turtle !== 'connected'));
  $('#more-grid').innerHTML = avail.length ? avail.map((k) => connCard(k)).join('')
    : (checking ? '' : '<p class="hint">Every connection Box Turtle supports is set up. Other services will appear here once Box Turtle supports them.</p>');
  $('#catalog-list').innerHTML = keys.map((k) => `<li>${connCard(k, true)}</li>`).join('');
  fillChips();
}
function connCard(k, row = false) {
  const c = CONNS[k];
  const disabled = k === 'merger' && conn.turtle !== 'connected';
  return `<div class="${row ? 'cat-row' : 'card more-card'}">
    <span class="conn-ic"><svg class="ic${c.icon === 'i-github' ? ' gh' : ''}"><use href="#${c.icon}"/></svg></span>
    <div class="grow"><b>${esc(c.name)}</b> <span class="hint">${esc(c.provider)}</span><div class="hint">${esc(c.desc)}</div></div>
    <span class="status-slot" data-k="${k}"></span>
    <button type="button" class="${conn[k] === 'connected' ? 'secondary ' : ''}conn-open" data-k="${k}"${disabled ? ' disabled title="Set up Turtle access first"' : ''}>${esc(actionLabel(k))}</button></div>`;
}
const PANEL_TITLE = { turtle: 'Turtle access', merger: 'Approved merges', backup: 'Backups' };
function openPanel(k) {
  if (k === 'model') { $('#conn-catalog').close(); $('#signin-start').click(); return; }
  if (k === 'servers') { openServerPanel(null); return; }   // models-ui.js
  if (k === 'gitlab') { $('#conn-catalog').close(); openGitlabPanel(); return; }   // gitlab-ui.js
  const d = $('#conn-panel');
  $('#panel-title').textContent = k === 'backup' ? 'Backups' : `GitHub: ${PANEL_TITLE[k]}`;   // backups: GitHub or GitLab (#159)
  d.querySelectorAll('.panel-body').forEach((b) => { b.hidden = b.dataset.panel !== k; });
  d.dataset.panel = k;
  if ($('#conn-catalog').open) $('#conn-catalog').close();
  if (!d.open) d.showModal();
  if (k === 'backup') refreshBackup();
  $('#panel-close').focus();
}
// status chips in the catalog and the "add more" cards are filled after the HTML is in place
function fillChips() { document.querySelectorAll('#page-connections .status-slot').forEach((el) => setStatus(el, conn[el.dataset.k])); }
document.addEventListener('click', (e) => {
  const b = e.target.closest('button.conn-manage, button.conn-open');
  if (b && !b.disabled) openPanel(b.dataset.panel || b.dataset.k);
  const f = e.target.closest('button[data-cfilter]');
  if (f) {
    connFilter = f.dataset.cfilter;
    document.querySelectorAll('button[data-cfilter]').forEach((x) => x.setAttribute('aria-pressed', String(x === f)));
    renderConnections();
  }
});
$('#conn-search').addEventListener('input', () => renderConnections());
$('#conn-clear').addEventListener('click', () => {
  $('#conn-search').value = ''; connFilter = 'all';
  document.querySelectorAll('button[data-cfilter]').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.cfilter === 'all')));
  renderConnections();
});
$('#panel-close').addEventListener('click', () => $('#conn-panel').close());
$('#catalog-close').addEventListener('click', () => $('#conn-catalog').close());
for (const id of ['#conn-add', '#conn-all']) $(id).addEventListener('click', () => { renderConnections(); $('#conn-catalog').showModal(); $('#catalog-close').focus(); });
// a click on the dimmed area outside a panel closes it
for (const id of ['#conn-panel', '#conn-catalog']) $(id).addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
async function refreshConnections() {
  setStatus($('#sum-backup'), 'checking'); $('#sum-checked').textContent = 'Checking…';
  await Promise.all([refreshStatus(), refreshGithub(), refreshBackup(), refreshModels(), refreshExts(), typeof refreshGitlab === 'function' ? refreshGitlab() : null]);
  connChecked = Date.now();
  renderConnections();
}
$('#conn-refresh').addEventListener('click', () => refreshConnections());
setInterval(() => { if ($('#page-connections').classList.contains('active') && connChecked) $('#sum-checked').textContent = `Last checked ${ago(connChecked)}`; }, 30000);
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.classList.contains('gh-connect')) {
    b.disabled = true;
    const msg = $(b.dataset.app === 'merger' ? '#gh-merger-msg' : b.dataset.app === 'backup' ? '#bk-app-msg' : '#gh-msg');
    try {
      const r = await api('/api/github/manifest', { app: b.dataset.app });
      const f = document.createElement('form');   // a plain form POST to GitHub, as its manifest flow expects
      f.method = 'post'; f.action = r.post_url;
      const i = document.createElement('input'); i.type = 'hidden'; i.name = 'manifest'; i.value = r.manifest;
      f.appendChild(i); document.body.appendChild(f); f.submit();
    } catch (er) { b.disabled = false; msg.className = 'msg bad'; msg.textContent = er.message; }
  }
  if (b.id === 'gh-recheck') refreshGithub();
  if (b.id === 'bk-recheck') refreshBackup();
  if (b.classList.contains('gh-disconnect')) {
    const app = b.dataset.app, merger = app === 'merger', msg = $(merger ? '#gh-merger-msg' : app === 'backup' ? '#bk-app-msg' : '#gh-msg');
    if (!confirm(merger ? 'Disconnect the merging app? Box Turtle forgets its key on this computer, and you can\'t approve merges until you set it up again. Locked branches stay locked on GitHub.'
      : app === 'backup' ? 'Disconnect the backup app? Box Turtle forgets its key on this computer and can\'t back up or restore until you set it up again. Your backup repository and its backups stay on GitHub.'
      : 'Disconnect GitHub? Box Turtle forgets the app\'s key on this computer. Running turtles keep their current pass (under an hour). The app stays on GitHub until you delete it there.')) return;
    try {
      const r = await api('/api/github/disconnect', { app: ['merger', 'backup'].includes(app) ? app : 'turtle' });
      if (app === 'backup') refreshBackup(); else refreshGithub();
      if (r.delete_url && confirm('Disconnected. Open GitHub to delete the app as well?')) window.open(r.delete_url, '_blank', 'noopener');
    } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
  }
});
// ---------- backups (#14, ADR 0025; GitLab as the destination: #159) ----------
let backup = null;
let bkChoice = null;   // the destination shown: the one backups go to, until the owner picks the other
const bkProvider = () => (backup?.provider === 'gitlab' ? 'gitlab' : 'github');
// Where backups go, as a choice (one at a time). Switching never moves or deletes backups already made.
function backupDestHtml() {
  const cur = bkProvider(), shown = bkChoice || cur;
  const opt = (v, label) => `<label class="inline"><input type="radio" name="bk-dest" id="bk-dest-${v}" value="${v}"${shown === v ? ' checked' : ''}> ${label}${cur === v ? ' <span class="hint">(backups go here now)</span>' : ''}</label>`;
  return `<div class="inline-group" role="radiogroup" aria-label="Where backups go">${opt('github', 'GitHub repository')}${opt('gitlab', 'GitLab project')}</div>`;
}
function backupGitlabForm(value, label, msgId = 'bk-app-msg') {
  return `<label for="bk-gl-path">GitLab project path</label>
    <input id="bk-gl-path" autocomplete="off" spellcheck="false" placeholder="group/box-turtle-backups" value="${esc(value || '')}" aria-describedby="bk-gl-path-hint">
    <p class="hint" id="bk-gl-path-hint">As in the project's address on your GitLab server, such as <code>group/box-turtle-backups</code>. Groups may be nested.</p>
    <div class="card-actions"><button type="button" id="bk-gl-save">${esc(label)}</button><span id="${msgId}" class="msg" role="status"></span></div>`;
}
function backupGitlabHtml(a) {
  const now = bkProvider() === 'gitlab';
  const path = (r) => String(r || '').replace(/^gitlab:/, '');
  if (now && a && a.ok === false) return `<p class="note">Couldn't check the backup project: ${esc(a.error || 'no answer')}</p>
    <div class="card-actions"><button type="button" class="secondary" id="bk-recheck">Check again</button><span id="bk-app-msg" class="msg"></span></div>`;
  if ((now && a?.state === 'not_connected') || (!now && conn.gitlab !== 'connected' && conn.gitlab !== 'action')) {
    return `<p>Connect your GitLab server first: <b>GitLab</b> on this page. Box Turtle then makes its own backup token on the project
      you choose.</p>${now ? '<p class="hint">Nothing is uploaded until GitLab is connected and a backup project is chosen again.</p>' : ''}`;
  }
  const steps = `<ol><li><b>Make a private project</b> in GitLab for backups only. Don't give any profile access to it.</li>
      <li><b>Enter its path</b> and save. Box Turtle checks that it is private, then makes its own backup token on that project
        only (Maintainer, renewed automatically). The setup token never writes backups.</li></ol>`;
  if (!now || a?.state === 'not_set') {
    return `${steps}${!now ? '<p class="hint">Saving switches backups to GitLab. Backups already on GitHub stay there; Restore then reads only the GitLab project.</p>' : ''}
      ${backupGitlabForm(path(backup?.last_gitlab), now ? 'Save' : 'Save and back up to GitLab')}`;
  }
  if (a?.state === 'attention') return `<p class="note">Backups can't use ${esc(path(a.repo))}: ${esc(a.error || '')}</p>
    <p class="hint">Nothing is uploaded until this is fixed. Saving again makes a new backup token.</p>
    ${backupGitlabForm(path(a.repo), 'Save again')}
    <div class="card-actions"><button type="button" class="secondary" id="bk-recheck">Check again</button></div>`;
  const b = a?.backup || {};
  return `<dl class="facts"><dt>Project</dt><dd><a href="${esc(a.repo_url)}" target="_blank" rel="noopener noreferrer">${esc(path(a.repo))} ↗</a> (private)</dd>
      <dt>Token</dt><dd>Box Turtle's backup token, ${esc(b.role || 'Maintainer')} on this project only${b.expires ? `, renewed before ${esc(b.expires)}` : ''}</dd>
      <dt>Checked</dt><dd>Private, turtles have no access</dd></dl>
    <div class="card-actions"><a class="button secondary" href="#settings">Backup settings</a><span id="bk-app-msg" class="msg" role="status"></span></div>
    <details class="bk-other"><summary>Use another project</summary>${backupGitlabForm('', 'Save', 'bk-other-msg')}</details>`;
}
function backupGithubSwitchHtml() {
  return `<p>Backups go to your GitLab project now. Switch to GitHub, then set up the backup app there if it isn't yet.
      Box Turtle revokes its GitLab backup token; backups already in GitLab stay there, and Restore reads only GitHub.</p>
    <div class="card-actions"><button type="button" id="bk-use-github">Back up to GitHub</button><span id="bk-app-msg" class="msg" role="status"></span></div>`;
}
function backupPanelHtml(a) {
  const shown = bkChoice || bkProvider();
  const body = shown === 'gitlab' ? backupGitlabHtml(a) : bkProvider() === 'gitlab' ? backupGithubSwitchHtml() : backupAppHtml(a);
  return backupDestHtml() + body;
}
// The status line beside the button pressed, and after the panel is drawn again the first one a person can see
const bkMsgNear = (btn) => btn?.parentElement.querySelector('.msg') || $('#bk-app-msg');
const bkMsgShown = () => [...document.querySelectorAll('#bk-detail .msg')].find((m) => m.offsetParent !== null);
async function setBackupDest(provider, repo) {
  const btn = $(provider === 'gitlab' ? '#bk-gl-save' : '#bk-use-github'), msg = bkMsgNear(btn);
  if (msg) { msg.className = 'msg'; msg.textContent = provider === 'gitlab' ? 'Checking the project and making the backup token…' : 'Switching…'; }
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/backup/destination', { provider, repo });
    backup = r; bkChoice = null; renderBackup();
    const m = bkMsgShown();
    if (m) { m.className = 'msg ok'; m.textContent = r.not_revoked?.length ? `Saved. Couldn't revoke ${r.not_revoked.join('; ')}: revoke it in GitLab.` : 'Saved.'; }
    $(`#bk-dest-${provider}`)?.focus();
  } catch (er) {
    if (btn) btn.disabled = false;
    if (msg) { msg.className = 'msg bad'; msg.textContent = er.message; }
  }
}
$('#bk-detail').addEventListener('change', (e) => {
  if (e.target.name !== 'bk-dest') return;
  bkChoice = e.target.value === bkProvider() ? null : e.target.value;
  renderBackup();
  $(`#bk-dest-${e.target.value}`)?.focus();
});
$('#bk-detail').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.id === 'bk-gl-save') {
    const v = (b.closest('details, #bk-detail').querySelector('#bk-gl-path') || {}).value || '';
    if (!v.trim()) { const m = bkMsgNear(b); m.className = 'msg bad'; m.textContent = 'Enter the project path.'; b.closest('details, #bk-detail').querySelector('#bk-gl-path').focus(); return; }
    setBackupDest('gitlab', v.trim());
  }
  if (b.id === 'bk-use-github') setBackupDest('github');
});
$('#bk-detail').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.id === 'bk-gl-path') { e.preventDefault(); e.target.closest('details, #bk-detail').querySelector('#bk-gl-save').click(); }
});
function backupAppHtml(a) {
  const msg = '<span id="bk-app-msg" class="msg"></span>';
  if (!a || a.ok === false) return `<p class="note">Couldn't check the backup app: ${esc(a?.error || 'no answer')}</p>
    <div class="card-actions"><button type="button" class="secondary" id="bk-recheck">Check again</button>${msg}</div>`;
  if (a.state === 'not_connected') return `<ol>
      <li><b>Make a private repository</b> on GitHub for backups only (the link fills in a name and <i>Private</i>).</li>
      <li><b>Create the backup app:</b> GitHub opens with its settings filled in (access to code only). Click
        <i>Create GitHub App</i>. Its key stays on this computer.</li>
      <li><b>Install it</b> on <b>only</b> that repository.</li></ol>
    <div class="card-actions"><a class="button secondary" href="${esc(a.new_repo_url)}" target="_blank" rel="noopener noreferrer">Make a private repository ↗</a>
      <button type="button" class="gh-connect" data-app="backup">Set up the backup app</button>${msg}</div>`;
  if (a.state === 'not_installed') return `<p>The backup app <b>${esc(a.app)}</b> exists. Install it on <b>only</b> your private backup repository
      (choose <i>Only select repositories</i>).</p>
    <div class="card-actions"><a class="button" href="${esc(a.install_url)}" target="_blank" rel="noopener noreferrer">Install on GitHub ↗</a>
      <a class="button secondary" href="${esc(a.new_repo_url)}" target="_blank" rel="noopener noreferrer">Make a private repository ↗</a>
      <button type="button" class="secondary" id="bk-recheck">I've installed it</button>
      <button type="button" class="secondary gh-disconnect" data-app="backup">Start over</button>${msg}</div>`;
  if (a.state === 'attention') return `<p class="note">Backups can't use this repository: ${esc(a.error || '')}</p>
    <p class="hint">Nothing is uploaded until this is fixed.</p>
    <div class="card-actions">${a.settings_url ? `<a class="button secondary" href="${esc(a.settings_url)}" target="_blank" rel="noopener noreferrer">Choose the repository on GitHub ↗</a>` : ''}
      <button type="button" class="secondary" id="bk-recheck">Check again</button>
      <button type="button" class="secondary gh-disconnect" data-app="backup">Disconnect</button>${msg}</div>`;
  return `<dl class="facts"><dt>Repository</dt><dd><a href="${esc(a.repo_url)}" target="_blank" rel="noopener noreferrer">${esc(a.repo)} ↗</a> (private)</dd>
      <dt>App</dt><dd>${esc(a.app)}, on this repository only</dd><dt>Checked</dt><dd>Private, turtles have no access</dd></dl>
    <div class="card-actions"><a class="button secondary" href="#settings">Backup settings</a>
      <button type="button" class="secondary gh-disconnect" data-app="backup">Disconnect</button>${msg}</div>`;
}
// The repository check with GitHub takes a few seconds: show the last answer at once (from this page, or central
// command's last check, or with no check yet "Checking…"), then the new one
async function refreshBackup() {
  if (backup) renderBackup();
  else { try { backup = await api('/api/backup?cached=1'); renderBackup(); } catch { /* the full answer follows */ } }
  try { backup = await api('/api/backup'); } catch (e) { backup = { app: { ok: false, error: e.message } }; }
  renderBackup();
}
function renderBackup() {
  const checking = !backup.app;   // this computer's own record only, no repository check yet
  const a = backup.app || {};
  const ready = a.state === 'ready';
  if (!checking) {
    const bad = a.ok === false || a.state === 'attention';
    conn.backup = a.ok === false ? 'error' : ready ? 'connected' : bad || a.state === 'not_installed' ? 'action' : 'off';
    CONNS.backup.provider = bkProvider() === 'gitlab' ? 'GitLab' : 'GitHub';
    const open = $('#bk-detail').contains(document.activeElement) ? document.activeElement.id : null;
    $('#bk-detail').innerHTML = backupPanelHtml(a);
    if (open && $(`#${open}`)) $(`#${open}`).focus();
    renderConnections();
  }
  // Settings card
  const on = !!backup.enabled;
  if (checking) setBadge($('#bk-mode'), on ? 'Checking…' : 'Off', '');
  else setBadge($('#bk-mode'), !on ? 'Off' : backup.error || !ready ? 'Action required' : 'On', !on ? '' : backup.error || !ready ? 'warn' : 'ok');
  $('#bk-enabled').checked = on;
  $('#bk-enabled').disabled = checking || (!on && !ready);
  const gl = bkProvider() === 'gitlab';
  $('#bk-facts').innerHTML = `<dt>${gl ? 'GitLab project' : 'GitHub repository'}</dt><dd>${checking ? 'checking…' : ready ? esc(String(a.repo).replace(/^gitlab:/, '')) : 'not set up: <a href="#connections">Connections</a>, Backups'}</dd>
    <dt>Last backup</dt><dd>${backup.last_ok ? esc(when(backup.last_ok)) : 'none yet'}</dd>`;
  $('#bk-note').innerHTML = backup.error ? `<p class="note">The last backup failed${backup.last_try && !backup.busy ? ` (${esc(when(backup.last_try))})` : ''}: ${esc(backup.error)}</p>` : '';
  $('#bk-now').hidden = $('#bk-restore').hidden = !ready && !checking;   // nothing to do until the repository is set up
  $('#bk-now').disabled = $('#bk-restore').disabled = checking;
  if (!checking) $('#bk-now').disabled = !on || backup.busy;
  $('#bk-undo').hidden = !backup.undo;
  if (backup.undo) $('#bk-undo').title = `Puts back what the restore of ${when(backup.undo)} replaced`;
}
$('#bk-enabled').addEventListener('change', async (e) => {
  const msg = $('#bk-msg'); msg.className = 'msg';
  try { await api('/api/backup/enable', { enabled: e.target.checked }); msg.textContent = e.target.checked ? 'Backups are on. The first one runs within the hour, or press Back up now.' : 'Backups are off. Nothing more is uploaded.'; }
  catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
  refreshBackup();
});
$('#bk-now').addEventListener('click', async () => {
  const msg = $('#bk-msg'), b = $('#bk-now'); msg.className = 'msg'; msg.textContent = 'Backing up…'; b.disabled = true;
  try {
    const r = await api('/api/backup/now', {});
    msg.textContent = r.changed ? 'Backed up.' : 'Nothing changed since the last backup.';
  } catch (er) {
    if (er.status === 429) msg.textContent = er.message;   // the host's half-minute wait after a backup: not a failure
    else { msg.className = 'msg bad'; msg.textContent = `Backup failed: ${er.message}`; }
  }
  await refreshBackup();
  // disabling the button while it worked dropped keyboard focus to the page: put it back
  if (document.activeElement === document.body && !b.disabled && !b.hidden) b.focus();
});
$('#bk-undo').addEventListener('click', async () => {
  if (!confirm('Undo the last restore? Profiles, workflows and settings go back to how they were just before it. Turtles it added stay.')) return;
  const msg = $('#bk-msg'); msg.className = 'msg';
  try { await api('/api/backup/undo', {}); msg.textContent = 'Undone.'; refreshProfiles(); refreshTurtles(); }
  catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
  refreshBackup();
});
const CHANGE = { added: 'Added', replaced: 'Replaced', unchanged: 'Unchanged' };
function planHtml(p) {
  const rows = (xs, extra = () => '') => xs.length ? `<ul>${xs.map((x) => `<li><span class="badge ${x.change === 'unchanged' ? '' : 'warn'}">${CHANGE[x.change]}</span> ${esc(x.name)}${extra(x)}</li>`).join('')}</ul>` : '<p class="hint">None.</p>';
  const gh = (x) => {   // GitLab projects (gitlab:…) named as GitLab (#176)
    const gl = x.github.repos.filter((r) => String(r).startsWith('gitlab:')), hub = x.github.repos.filter((r) => !String(r).startsWith('gitlab:'));
    const part = (name, rs) => (rs.length ? `${name}: ${esc(x.github.access)} access to ${esc(rs.join(', '))}` : '');
    return x.github.repos.length ? `<br><span class="hint">${[part('GitHub', hub), part('GitLab', gl.map((r) => r.slice(7)))].filter(Boolean).join('. ')}</span>` : '';
  };
  const servers = p.servers || [];   // model servers (#44); older answers have none
  const changed = [...p.profiles, ...p.turtles, ...p.workflows, ...servers].filter((x) => x.change !== 'unchanged').length + p.settings.length + p.removed.length;
  const srv = (x) => (x.change === 'unchanged' ? '' : `<br><span class="hint">${x.change === 'added' ? `Added with ${plural(x.models, 'model')}, without a key` : `${plural(x.models, 'model')} added or changed`}${x.key_needed ? '. It had an API key: enter it again on the Connections page (backups never hold keys)' : ''}</span>`);
  const trig = (x) => x.triggers ? `<br><span class="hint">Triggers: ${[x.triggers.added && `${x.triggers.added} added`, x.triggers.changed && `${x.triggers.changed} changed`,
    x.triggers.removed && `${x.triggers.removed} removed`].filter(Boolean).join(', ')}${x.triggers.added || x.triggers.changed ? ' (they come back turned off)' : ''}</span>` : '';
  return `<h3>Profiles</h3>${rows(p.profiles, gh)}<h3>Turtles</h3>${rows(p.turtles)}<h3>Workflows</h3>${rows(p.workflows, trig)}
    ${servers.length ? `<h3>Model servers</h3>${rows(servers, srv)}` : ''}
    <h3>Settings</h3>${p.settings.length ? `<ul>${p.settings.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '<p class="hint">No change.</p>'}
    ${p.removed.length ? `<h3>Removed</h3><ul>${p.removed.map((x) => `<li>${esc(x.type)} ${esc(x.name)}</li>`).join('')}</ul>` : ''}
    ${p.kept.length ? `<p class="hint">Kept (not in this backup): ${p.kept.map((x) => `${esc(x.type)} ${esc(x.name)}${x.why ? ` (${esc(x.why)})` : ''}`).join(', ')}</p>` : ''}
    <p><b>${changed ? `${changed} change${changed === 1 ? '' : 's'}.` : 'Nothing would change.'}</b></p>`;
}
let restorePreviewed = null;
function restoreReset() {
  restorePreviewed = null; $('#restore-plan').innerHTML = ''; $('#restore-go').disabled = true;
  $('#restore-approve').hidden = true; $('#restore-approve-check').checked = false; $('#restore-approve-text').innerHTML = '';
}
// New access in a backup (GitHub access or capabilities this computer's profiles don't have) needs the owner's tick
function restoreReady() { $('#restore-go').disabled = !restorePreviewed || (restorePreviewed.needs && !$('#restore-approve-check').checked); }
$('#restore-approve-check').addEventListener('change', restoreReady);
$('#bk-restore').addEventListener('click', async () => {
  const d = $('#restore-dialog'), sel = $('#restore-version'), msg = $('#restore-msg');
  restoreReset(); sel.innerHTML = ''; msg.className = 'msg'; msg.textContent = 'Reading your backups…';
  d.showModal();
  try {
    const r = await api('/api/backup/versions');
    sel.innerHTML = r.versions.map((v, i) => `<option value="${esc(v.commit)}">${esc(new Date(v.time).toLocaleString())}${i === 0 ? ' (latest)' : ''} · ${esc(v.commit.slice(0, 7))}</option>`).join('');
    msg.textContent = r.versions.length ? '' : `There are no backups in this ${bkProvider() === 'gitlab' ? 'GitLab project' : 'repository'} yet.`;
    $('#restore-from').textContent = `Reading backups from ${bkProvider() === 'gitlab' ? 'the GitLab project' : 'the GitHub repository'} ${String(r.repo || '').replace(/^gitlab:/, '')} only.`;
    $('#restore-preview').disabled = !r.versions.length;
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
  sel.focus();
});
$('#restore-version').addEventListener('change', restoreReset);
$('#restore-remove').addEventListener('change', restoreReset);
$('#restore-preview').addEventListener('click', async () => {
  const msg = $('#restore-msg'); msg.className = 'msg'; msg.textContent = 'Checking this backup…'; restoreReset();
  const commit = $('#restore-version').value, remove = $('#restore-remove').checked;
  try {
    const r = await api('/api/backup/preview', { commit, remove_missing: remove });
    $('#restore-plan').innerHTML = planHtml(r.plan);
    const access = r.plan.access || [];
    msg.textContent = access.length ? 'The backup is complete and valid. It gives turtles more access: approve it below to restore.' : 'The backup is complete and valid.';
    $('#restore-approve-text').innerHTML = access.map((a) => `<p><b>${esc(a.profile)}</b>: ${esc(a.text)}</p>`).join('');
    $('#restore-approve').hidden = !access.length;
    restorePreviewed = { commit, remove, needs: access.length > 0 };
    restoreReady();
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
});
$('#restore-go').addEventListener('click', async () => {
  if (!restorePreviewed) return;
  const msg = $('#restore-msg'); msg.className = 'msg'; msg.textContent = 'Restoring…'; $('#restore-go').disabled = true;
  try {
    await api('/api/backup/restore', { commit: restorePreviewed.commit, remove_missing: restorePreviewed.remove, confirm: true,
      approve_access: restorePreviewed.needs && $('#restore-approve-check').checked });
    $('#restore-dialog').close();
    $('#bk-msg').className = 'msg'; $('#bk-msg').textContent = 'Restored. Nothing was started. Undo last restore puts back what was replaced.';
    refreshProfiles(); refreshTurtles(); refreshBackup();
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; $('#restore-go').disabled = false; }
});
$('#restore-cancel').addEventListener('click', () => $('#restore-dialog').close());


// Start once every script has loaded (the Workflows page is in workflows-ui.js, loaded after this file)
document.addEventListener('DOMContentLoaded', () => {
  showPage(location.hash.slice(1) || 'overview');
  refreshStatus(); refreshRuns(); refreshProfiles(); refreshGithub(); refreshTurtles(); refreshExts();
  setInterval(refreshTurtles, 4000);
  setInterval(refreshGithub, 60000);
  setInterval(refreshStatus, 3000); setInterval(refreshRuns, 4000); setInterval(refreshProfiles, 15000);
});
