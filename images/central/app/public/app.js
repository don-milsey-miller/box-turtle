// Box Turtle management UI. Plain JS, no build step.
'use strict';
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const when = (ms) => (ms ? new Date(ms).toLocaleString() : '');
async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const j = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
  if (!j.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

// ---------- pages (left navigation, #hash routing) ----------
const PAGES = ['overview', 'turtles', 'workflows', 'connections', 'activity', 'settings', 'terminal'];
function showPage(name, focus = false) {
  if (!PAGES.includes(name)) name = 'overview';
  document.querySelectorAll('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${name}`));
  // Moving between pages puts keyboard and screen-reader focus on the new page's heading (not on first load)
  if (focus) { const h = document.querySelector(`#h-${name}`); if (h) h.focus(); }
  document.querySelectorAll('.sidenav a[data-page]').forEach((a) => {
    if (a.dataset.page === name) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  if (location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
  if (name === 'terminal') setTimeout(fitTerm, 0);
  if (name === 'connections') refreshGithub();
}
window.addEventListener('hashchange', () => showPage(location.hash.slice(1), true));

// ---------- terminal ----------
const term = new Terminal({ cursorBlink: true, fontSize: 14, scrollback: 5000, convertEol: false });
const fit = new FitAddon.FitAddon();
term.loadAddon(fit);
term.open($('#term'));
function fitTerm() { try { fit.fit(); } catch { /* hidden */ } }
window.addEventListener('resize', fitTerm);
let ws = null;
term.onData((d) => { if (ws && ws.readyState === 1) ws.send(d); });
function termSize() { showPage('terminal'); fitTerm(); return { rows: term.rows, cols: term.cols }; }
function attach(id, label) {
  if (ws) ws.close();
  term.reset();
  $('#term-title').textContent = `${label} (${id})`;
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/attach?id=${encodeURIComponent(id)}`);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (e) => term.write(typeof e.data === 'string' ? e.data : new Uint8Array(e.data));
  ws.onclose = (e) => { $('#term-title').textContent = `${label} (${id}): ${e.reason || 'disconnected'}`; term.write('\r\n\x1b[2m[disconnected]\x1b[0m\r\n'); };
  term.focus();
}

// ---------- status ----------
let lastStatus = null;
async function refreshStatus() {
  try {
    const s = await api('/api/status');
    lastStatus = s;
    const c = s.capacity;
    $('#slots').textContent = `(${s.slots?.free ?? '?'} of ${s.slots?.total ?? '?'} slots free` +
      (c ? ` · memory ${c.committed_mb} of ${c.budget_mb} MB in use · ${c.disk_free_gb} GB disk free` : '') + ')' +
      (c?.more_slots_would_fit ? ` · launches waited for a slot today; memory allows about ${c.memory_fits}: run ./onboard.sh --slots ${c.memory_fits}` : '');
    $('#vm-rows').innerHTML = s.vms.length ? s.vms.map((v) => `<tr>
      <td>${esc(v.id)}</td><td>${v.profile_name ? `<b>${esc(v.profile_name)}</b>` : esc(v.turtle)}</td><td>${esc(v.profile ? 'profile' : v.mode)}</td><td>${esc(v.slot)}</td><td>${esc(when(v.started))}</td>
      <td>${v.mode !== 'job' ? `<button class="small go attach" data-id="${esc(v.id)}" data-label="${esc(v.profile_name || v.turtle)}">Open terminal</button> ` : ''}
          <button class="small stop" data-id="${esc(v.id)}">Stop</button></td></tr>`).join('')
      : '<tr><td colspan="6">No turtles running.</td></tr>';
    renderProfiles();
    renderOverview(s);
    const sel = $('#turtle-select');
    if (!sel.options.length) sel.innerHTML = s.turtles.map((t) => `<option>${esc(t)}</option>`).join('');
    renderModel(s.cred || {});
  } catch (e) {
    $('#vm-rows').innerHTML = `<tr><td colspan="6" class="msg bad">${esc(e.message)}</td></tr>`;
  }
}
function renderOverview(s) {
  const vms = s.vms || [];
  $('#ov-turtles').innerHTML = vms.length ? vms.map((v) => `<div class="row">
      <span class="grow"><b>${esc(v.profile_name || v.turtle)}</b><br><span class="hint">${esc(v.profile ? 'profile' : v.mode)}, started ${esc(new Date(v.started).toLocaleTimeString())}</span></span>
      <span class="badge ok">${esc(v.state || 'running')}</span>
      <span>${v.mode !== 'job' ? `<button class="small go attach" data-id="${esc(v.id)}" data-label="${esc(v.profile_name || v.turtle)}">Open terminal</button> ` : ''}<button class="small stop" data-id="${esc(v.id)}">Stop</button></span>
    </div>`).join('') : '<p class="hint">No turtles running. Start one from <a href="#turtles">Turtles</a>.</p>';
  const c = s.capacity;
  $('#sys-turtles').textContent = `${vms.length} of ${s.slots?.total ?? '?'} turtles running`;
  $('#sys-mem').textContent = c ? `Memory ${(c.committed_mb / 1024).toFixed(1)} of ${(c.budget_mb / 1024).toFixed(1)} GB in use` : '';
  if (c) {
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
function renderAttention() {
  const items = [];
  if (connState.model === 'attention') items.push(`ChatGPT sign-in stopped working: turtles can't start. <a href="#connections">Sign in again</a>`);
  if (connState.model === 'off') items.push(`ChatGPT isn't connected yet: turtles can't think without it. <a href="#connections">Connect</a>`);
  if (connState.github === 'attention') items.push(`GitHub needs attention. <a href="#connections">See Connections</a>`);
  if (connState.github === 'off' || connState.github === 'not_installed') items.push(`GitHub setup isn't finished. <a href="#connections">Finish it</a>`);
  $('#ov-attention').innerHTML = items.length ? `<section class="card attention"><h2>Needs your attention (${items.length})</h2>
    ${items.map((i) => `<p>${i}</p>`).join('')}</section>` : '';
  const bad = items.length > 0;
  $('#nav-conn').hidden = !bad;
  $('#sys-state').textContent = bad ? 'System: needs attention' : 'System: OK';
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.classList.contains('stop')) { b.disabled = true; await api('/api/stop', { id: b.dataset.id }).catch((er) => alert(er.message)); refreshStatus(); }
  if (b.classList.contains('attach')) attach(b.dataset.id, b.dataset.label);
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
  const f = e.target, msg = $('#launch-msg');
  msg.className = 'msg'; msg.textContent = 'Launching…';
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
});

// ---------- sign-in ----------
$('#signin-start').addEventListener('click', async () => {
  const msg = $('#signin-msg'); msg.className = 'msg'; msg.textContent = 'Starting sign-in VM…';
  try { const r = await api('/api/login-start', termSize()); msg.textContent = ''; attach(r.id, 'sign-in'); }
  catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; showPage('connections'); }
});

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

// ---------- profiles ----------
let profiles = [];
function runningFor(pid) { return (lastStatus?.vms || []).find((v) => v.profile === pid); }
function renderProfiles() {
  $('#profile-rows').innerHTML = profiles.length ? profiles.map((p) => {
    const run = runningFor(p.id);
    return `<tr>
      <td><b>${esc(p.name)}</b></td><td>${esc(p.description)}</td><td>${esc(p.file_count)}</td>
      <td>${run ? `<span class="running">${esc(run.state || 'running')}</span> (slot ${esc(run.slot)}, since ${esc(new Date(run.started).toLocaleTimeString())})`
                : p.queued ? `queued <span class="hint">(${p.queued === 'memory' ? 'waiting for memory' : 'waiting for a free slot'})</span>` : 'stopped'}</td>
      <td>${run ? `<button class="small go attach" data-id="${esc(run.id)}" data-label="${esc(p.name)}">Open terminal</button>
                   <button class="small stop" data-id="${esc(run.id)}">Stop</button>`
                : p.queued ? `<button class="small secondary profile-dequeue" data-pid="${esc(p.id)}">Cancel</button>`
                : `<button class="small go profile-start" data-pid="${esc(p.id)}" data-label="${esc(p.name)}">Start</button>`}
          <button class="small secondary profile-edit" data-pid="${esc(p.id)}">Edit</button></td></tr>`;
  }).join('') : '<tr><td colspan="5">No profiles yet. Create one with "New profile".</td></tr>';
}
async function refreshProfiles() {
  try { profiles = (await api('/api/profiles')).profiles; renderProfiles(); } catch (e) { $('#profile-rows').innerHTML = `<tr><td colspan="5" class="msg bad">${esc(e.message)}</td></tr>`; }
}
const pform = $('#profile-form');
const pdialog = $('#profile-dialog');
function renderProfileFiles(files) {
  $('#profile-files').innerHTML = files.length ? files.map((f) => `<li>${esc(f.name)} <span class="hint">(${Math.ceil(f.size / 1024)} KB)</span>
    <button type="button" class="small profile-file-del" data-name="${esc(f.name)}">remove</button></li>`).join('') : '<li class="hint">none</li>';
}
async function openProfile(pid) {
  pform.reset(); $('#profile-msg').textContent = '';
  if (pid) {
    const { profile } = await api(`/api/profiles/${encodeURIComponent(pid)}`);
    for (const k of ['id', 'name', 'description', 'append_system', 'agents_md', 'mem_mb', 'github_repos']) pform[k].value = profile[k] ?? '';
    pform.github_access.value = profile.github_access || 'write';
    renderProfileFiles(profile.files);
    $('#profile-dialog-title').textContent = `Edit profile: ${profile.name}`;
  } else { pform.id.value = ''; renderProfileFiles([]); $('#profile-dialog-title').textContent = 'New profile'; }
  $('#profile-files-box').hidden = !pid;
  renderGithubSuggest();
  $('#profile-delete').hidden = !pid;
  if (!pdialog.open) pdialog.showModal();
  pform.name.focus();
}
$('#profile-new').addEventListener('click', () => openProfile(null));
$('#profile-cancel').addEventListener('click', () => pdialog.close());
pform.addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#profile-msg'); msg.className = 'msg';
  try {
    const body = { name: pform.name.value, description: pform.description.value, append_system: pform.append_system.value,
      agents_md: pform.agents_md.value, mem_mb: Number(pform.mem_mb.value),
      github_repos: pform.github_repos.value, github_access: pform.github_access.value };
    if (pform.id.value) body.id = pform.id.value;
    const r = await api('/api/profiles', body);
    const isNew = !pform.id.value;
    pform.id.value = r.id;
    refreshProfiles();
    if (!isNew) { pdialog.close(); return; }
    msg.textContent = 'Created. You can add input files now.';
    $('#profile-dialog-title').textContent = `Edit profile: ${pform.name.value}`;
    $('#profile-files-box').hidden = false; $('#profile-delete').hidden = false;
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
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
  if (!confirm(`Delete the profile "${pform.name.value}" and its files? This cannot be undone.`)) return;
  try { await api(`/api/profiles/${encodeURIComponent(pform.id.value)}/delete`, {}); }
  catch (er) { const msg = $('#profile-msg'); msg.className = 'msg bad'; msg.textContent = er.message; return; }
  pdialog.close(); refreshProfiles();
});
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.classList.contains('profile-edit')) openProfile(b.dataset.pid);
  if (b.classList.contains('profile-file-del')) {
    const r = await api(`/api/profiles/${encodeURIComponent(pform.id.value)}/files/delete`, { name: b.dataset.name });
    renderProfileFiles(r.files); refreshProfiles();
  }
  if (b.classList.contains('profile-start')) {
    b.disabled = true;
    try {
      const r = await api(`/api/profiles/${encodeURIComponent(b.dataset.pid)}/start`, termSize());
      if (r.queued) alert(`Queued: ${r.message}`); else attach(r.id, b.dataset.label);
    } catch (er) { showPage('turtles'); alert(er.message); }
    refreshStatus(); refreshProfiles();
  }
  if (b.classList.contains('profile-dequeue')) {
    try { await api(`/api/profiles/${encodeURIComponent(b.dataset.pid)}/dequeue`, {}); } catch (er) { alert(er.message); }
    refreshProfiles();
  }
});

// ---------- GitHub ----------
let github = null;
const PROVIDERS = { openai: 'OpenAI (ChatGPT subscription)', 'openai-codex': 'OpenAI Codex', anthropic: 'Anthropic' };
function setBadge(el, text, kind) { el.textContent = text; el.className = `badge ${kind}`; }
const connState = { model: null, github: null };
function renderModel(c) {
  const p = (c.providers || [])[0];
  const state = $('#model-state'), facts = $('#model-facts'), ov = $('#ov-model'), att = $('#model-attention');
  if (c.ok && c.stored && p && c.needs_attention) {
    connState.model = 'attention';
    setBadge(state, 'Needs attention', 'warn'); setBadge(ov, 'Needs attention', 'warn');
    att.innerHTML = `<p class="note">The sign-in stopped working (for example after signing out of ChatGPT everywhere), so turtles
      can't start. Sign in again.<br><span class="hint">${esc(c.needs_attention)}</span></p>`;
  } else if (c.ok && c.stored && p) {
    connState.model = 'ok';
    setBadge(state, 'Connected', 'ok'); setBadge(ov, 'Connected', 'ok'); att.innerHTML = '';
  } else {
    connState.model = c.ok ? 'off' : 'attention';
    setBadge(state, c.ok ? 'Not connected' : 'Needs attention', c.ok ? '' : 'warn');
    setBadge(ov, c.ok ? 'Not connected' : 'Needs attention', c.ok ? '' : 'warn');
    att.innerHTML = c.ok ? '' : `<p class="note">${esc(c.error || 'Could not read the sign-in status.')}</p>`;
  }
  if (c.ok && c.stored && p) {
    const left = p.minutes_left > 0 ? `valid ${p.minutes_left} more min, then renewed automatically` : 'renewed at the next start';
    facts.innerHTML = `<dt>Account</dt><dd>${esc(PROVIDERS[p.name] || p.name)}</dd>
      <dt>Pass for turtles</dt><dd>${esc(left)}</dd>
      <dt>Used by</dt><dd>All profiles</dd>`;
    $('#signin-start').textContent = 'Sign in again';
    $('#model-disconnect').hidden = false;
  } else {
    facts.innerHTML = `<dt>Status</dt><dd>No sign-in stored. Turtles can't start until you sign in.</dd>`;
    $('#signin-start').textContent = 'Sign in';
    $('#model-disconnect').hidden = true;
  }
  renderAttention();
}
$('#model-disconnect').addEventListener('click', async () => {
  if (!confirm('Disconnect ChatGPT? Box Turtle forgets the sign-in on this computer. Running turtles keep working until their pass expires (under an hour); new turtles can\'t start until you sign in again.')) return;
  const msg = $('#signin-msg'); msg.className = 'msg';
  try { await api('/api/cred/disconnect', {}); msg.textContent = 'Disconnected.'; refreshStatus(); }
  catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
});
async function refreshGithub() {
  const box = $('#github-detail'), state = $('#gh-state'), ov = $('#ov-github');
  try {
    github = await fetch('/api/github').then((r) => r.json());
    if (!github.ok) throw new Error(github.error || 'unknown error');
    if (github.state === 'not_connected') {
      connState.github = 'off';
      setBadge(state, 'Not connected', ''); setBadge(ov, 'Not connected', '');
      box.innerHTML = `<ol>
          <li><b>Create the app:</b> GitHub opens with the Box Turtle app's settings filled in (no webhooks; access to code,
            pull requests and issues). Click <i>Create GitHub App</i>. Its key comes back to this computer only.</li>
          <li><b>Install it</b> on only the repositories turtles may use.</li>
        </ol>
        <div class="card-actions"><button type="button" id="gh-connect">Connect GitHub</button><span id="gh-msg" class="msg"></span></div>
        <details><summary>Prefer the command line?</summary><p class="hint">Create the app on github.com yourself, then run
          <code>python3 -I ~/.local/share/box-turtle/host/bt-github.py setup --app-id &lt;ID&gt; --key &lt;file&gt;.pem</code>.</p></details>`;
    } else if (github.state === 'not_installed') {
      connState.github = 'not_installed';
      setBadge(state, 'Install the app', 'warn'); setBadge(ov, 'Not finished', 'warn');
      box.innerHTML = `<p>The app <b>${esc(github.app)}</b> exists. Install it on the repositories turtles may use; choose
          <i>Only select repositories</i> to set a hard limit.</p>
        <div class="card-actions"><a class="button" href="${esc(github.install_url)}" target="_blank" rel="noopener noreferrer">Install on GitHub ↗</a>
          <button type="button" class="secondary" id="gh-recheck">I've installed it</button>
          <button type="button" class="secondary" id="gh-disconnect">Start over</button><span id="gh-msg" class="msg"></span></div>`;
    } else {
      connState.github = 'ok';
      setBadge(state, 'Connected', 'ok'); setBadge(ov, 'Connected', 'ok');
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
        <div class="card-actions"><a class="button secondary" href="${esc(github.settings_url)}" target="_blank" rel="noopener noreferrer">Choose repositories on GitHub ↗</a>
          <button type="button" class="secondary" id="gh-disconnect">Disconnect</button><span id="gh-msg" class="msg"></span></div>
        <details><summary>Show ${n} repositories</summary>
          <ul class="repo-list">${github.repositories.map((r) => `<li><code>${esc(r.split('/')[1])}</code></li>`).join('')}</ul>
        </details>
        <p class="hint">Give a profile access in <a href="#turtles">Turtles</a> → Edit → GitHub repositories.</p>`;
    }
  } catch (e) {
    connState.github = 'attention';
    setBadge(state, 'Needs attention', 'warn'); setBadge(ov, 'Needs attention', 'warn');
    box.innerHTML = `<p class="note">Box Turtle couldn't use the GitHub App: ${esc(e.message)}</p>
      <p class="hint">If the app or its key was deleted on GitHub, disconnect and connect again.</p>
      <div class="card-actions"><button type="button" id="gh-disconnect" class="secondary">Disconnect</button><span id="gh-msg" class="msg"></span></div>`;
    github = null;
  }
  renderGithubSuggest();
  renderAttention();
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.id === 'gh-connect') {
    b.disabled = true;
    try {
      const r = await api('/api/github/manifest', {});
      const f = document.createElement('form');   // a plain form POST to GitHub, as its manifest flow expects
      f.method = 'post'; f.action = r.post_url;
      const i = document.createElement('input'); i.type = 'hidden'; i.name = 'manifest'; i.value = r.manifest;
      f.appendChild(i); document.body.appendChild(f); f.submit();
    } catch (er) { b.disabled = false; $('#gh-msg').className = 'msg bad'; $('#gh-msg').textContent = er.message; }
  }
  if (b.id === 'gh-recheck') refreshGithub();
  if (b.id === 'gh-disconnect') {
    if (!confirm('Disconnect GitHub? Box Turtle forgets the app\'s key on this computer. Running turtles keep their current pass (under an hour). The app stays on GitHub until you delete it there.')) return;
    try {
      const r = await api('/api/github/disconnect', {});
      refreshGithub();
      if (r.delete_url && confirm('Disconnected. Open GitHub to delete the app as well?')) window.open(r.delete_url, '_blank', 'noopener');
    } catch (er) { $('#gh-msg').className = 'msg bad'; $('#gh-msg').textContent = er.message; }
  }
});
function renderGithubSuggest() {
  const el = $('#github-suggest');
  if (!github || !github.ok) { el.textContent = ''; return; }
  if (github.state !== 'connected') { el.textContent = 'GitHub isn\'t connected yet (see Connections).'; return; }
  el.innerHTML = 'Installed: ' + github.repositories.map((r) => `<button type="button" class="small secondary gh-add" data-repo="${esc(r)}">${esc(r)}</button>`).join(' ');
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('button.gh-add');
  if (!b) return;
  const cur = pform.github_repos.value.split(/[\s,]+/).filter(Boolean);
  if (!cur.includes(b.dataset.repo)) pform.github_repos.value = [...cur, b.dataset.repo].join('\n');
});

showPage(location.hash.slice(1) || 'overview');
refreshStatus(); refreshRuns(); refreshProfiles(); refreshGithub();
setInterval(refreshGithub, 60000);
setInterval(refreshStatus, 3000); setInterval(refreshRuns, 4000); setInterval(refreshProfiles, 15000);
