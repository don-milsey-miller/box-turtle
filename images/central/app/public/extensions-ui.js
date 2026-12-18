// Box Turtle management UI: extensions (#82, ADR 0034 §4–5). A card per connected service on Connections, guest tools
// under Settings → Tools, and the profile editor's Extensions (what turtles from a profile may use).
// Plain JS, no build step. Loaded after app.js (uses its helpers: $, esc, api, setStatus, conn, renderConnections,
// updateApproval, profiles, renderProfiles).
'use strict';

let exts = null;   // GET /api/extensions: installed extensions with their state, who grants them and who uses them now
const WORKER_TEXT = { running: 'Running', starting: 'Starting', stopped: 'Not running', failed: 'Failed' };

// One state word per extension, the same vocabulary as every connection (plus Disabled)
function extState(e) {
  if (e.error) return 'error';
  if (!e.enabled) return 'disabled';
  if (e.kind !== 'service') return 'connected';
  const w = { running: 'connected', starting: 'checking', failed: 'error', stopped: 'action' }[e.worker] || 'checking';
  if (w !== 'connected' || !e.signin) return w;
  // ADR 0036: a service with a sign-in is Connected only while signed in
  return { signed_in: 'connected', signed_out: 'off', expired: 'action' }[e.signin.state] || 'checking';
}

// ---------- sign-in and settings (ADR 0036) ----------
function settingField(e, c) {
  const id = `ext-set-${e.id}-${c.name}`;
  if (c.type === 'boolean') {
    return `<div class="field"><label class="check"><input type="checkbox" id="${esc(id)}" data-setting="${esc(c.name)}" data-type="boolean"${c.value ? ' checked' : ''}> ${esc(c.text)}</label></div>`;
  }
  const hint = c.secret ? (c.set ? 'Set. Stored on this computer only and never shown again; type a new value to replace it.'
    : 'Stored on this computer only, never shown again.') : '';
  return `<div class="field"><label for="${esc(id)}">${esc(c.text)}</label>
    <input id="${esc(id)}" data-setting="${esc(c.name)}" data-type="${esc(c.type)}" data-secret="${c.secret ? '1' : ''}"
      type="${c.secret ? 'password' : c.type === 'integer' ? 'number' : 'text'}" autocomplete="off" spellcheck="false"
      ${c.secret ? (c.set ? 'placeholder="•••••••• (set)"' : '') : `value="${esc(c.value == null ? '' : String(c.value))}"`}
      ${hint ? `aria-describedby="${esc(id)}-hint"` : ''}>
    ${hint ? `<p class="hint" id="${esc(id)}-hint">${hint}</p>` : ''}</div>`;
}
function signinHtml(e) {
  const si = e.signin, cfg = e.config || [];
  const form = cfg.length ? `<form class="ext-settings" data-id="${esc(e.id)}">${cfg.map((c) => settingField(e, c)).join('')}
      <p><button type="submit" class="secondary">Save settings</button> <span class="msg" role="status"></span></p></form>` : '';
  if (!si) return cfg.length ? `<details><summary>Settings</summary>${form}</details>` : '';
  const running = e.enabled && e.worker === 'running';
  const state = si.state;
  const head = state === 'signed_in' ? `<p>Signed in as <b>${esc(si.account || 'an account')}</b>.</p>`
    : state === 'expired' ? `<p class="note">Its sign-in${si.account ? ` (${esc(si.account)})` : ''} no longer works: it was revoked or expired. Sign in again.</p>`
    : !e.enabled ? '<p class="hint">Enable it to set it up and sign in.</p>'
    : !running ? "<p class=\"hint\">Its worker isn't running, so it can't sign in now.</p>"
    : state === 'unknown' ? "<p class=\"hint\">Its worker didn't say whether it is signed in.</p>"
    : `<p>Not signed in. ${si.missing.length ? 'Fill in its settings, then sign in.' : `Sign in to ${esc(si.account)}.`}</p>`;
  const where = `<p class="hint">Its sign-in and settings are stored on this computer only, in this extension's credentials folder
    (<code>~/.config/box-turtle/credentials/${esc(e.id)}/</code>); its data stays in <code>~/.local/share/box-turtle/${esc(e.id)}/</code>.
    Turtles never receive them.</p>`;
  const go = running && state !== 'signed_in' && !si.missing.length
    ? `<button type="button" class="go ext-signin-go" data-id="${esc(e.id)}">${state === 'expired' ? 'Sign in again' : esc(si.title)}</button>` : '';
  const out = running && state === 'signed_in' ? `<button type="button" class="secondary ext-signout" data-id="${esc(e.id)}">Sign out</button>` : '';
  const settingsPart = state === 'signed_in' ? (form ? `<details><summary>Settings</summary>${form}</details>` : '') : form;
  return `<section class="ext-signin" aria-labelledby="ext-${esc(e.id)}-si"><h3 id="ext-${esc(e.id)}-si">Sign-in</h3>${head}
    ${settingsPart}${go || out ? `<p class="card-actions">${go}${out} <span class="msg" role="status" id="ext-si-msg-${esc(e.id)}"></span></p>` : ''}${where}</section>`;
}
const extById = (id) => (exts || []).find((e) => e.id === id) || null;

async function refreshExts() {
  try { exts = (await api('/api/extensions')).extensions; }
  catch (e) {
    exts = null;
    $('#tools-list').innerHTML = `<p class="note">Couldn't read the installed extensions: ${esc(e.message)}</p>`;
    $('#ext-cards').innerHTML = '';
    return;
  }
  renderExtCards(); renderToolsList();
  if (typeof profiles !== 'undefined' && profiles) renderProfiles();
}
async function ensureExts() { if (!exts) await refreshExts(); return exts || []; }

const linkList = (xs, href, none) => (xs.length ? xs.map((x) => `<a href="${href(x)}">${esc(x.name)}</a>`).join(', ') : `<span class="hint">${none}</span>`);
const profLinks = (e) => linkList(e.profiles || [], () => '#turtles', 'No profile yet. A profile grants it in its Extensions.');
const turtleLinks = (e) => linkList(e.turtles || [], (t) => `#turtle/${encodeURIComponent(t.id)}`, 'none now');
function toggleButton(e) {
  return `<button type="button" class="${e.enabled ? 'secondary ' : ''}ext-toggle" data-id="${esc(e.id)}" data-on="${e.enabled ? '0' : '1'}"
    ${e.error ? 'disabled' : ''}>${e.enabled ? 'Disable' : 'Enable'}</button>`;
}
const actionsOf = (e, pid) => (e.actions || []).filter((a) => a.permission === pid);
function actionText(a) {
  return `${esc(a.title)} <code>${esc(a.id)}</code>: ${a.effect === 'write' ? 'changes things' : 'reads'}${a.approval === 'each_call' ? ', asks you each time' : ''}`;
}

// ---------- Connections: a card per connected service ----------
function renderExtCards() {
  const services = (exts || []).filter((e) => e.kind === 'service' || (e.error && !e.kind));
  for (const k of Object.keys(conn)) if (k.startsWith('ext:')) delete conn[k];
  $('#ext-cards').innerHTML = services.map((e) => {
    const st = extState(e);
    conn[`ext:${e.id}`] = st;
    const note = e.error ? `Its installed files can't be read (${esc(e.error)}). Remove it, then install it again on this computer.`
      : st === 'action' && e.worker !== 'running' ? `It's enabled, but its worker isn't running. Disable and enable it to start it again; its log is <code>journalctl --user-unit bt-ext-${esc(e.id)}</code>.`
      : st === 'error' ? `Its worker failed. Disable and enable it to start it again; its log is <code>journalctl --user-unit bt-ext-${esc(e.id)}</code>.`
      : !e.enabled ? "Disabled: turtles can't use it, and automatic runs that need it are skipped." : '';
    const perms = (e.permissions || []).map((p) => `<li><b>${esc(p.text)}</b> <code>${esc(p.id)}</code>${p.no_internet ? ' <span class="hint">(turtles granted it have no internet)</span>' : ''}
      ${actionsOf(e, p.id).length ? `<ul>${actionsOf(e, p.id).map((a) => `<li>${actionText(a)}</li>`).join('')}</ul>` : ''}</li>`).join('');
    const search = [e.id, e.title, e.description, ...(e.permissions || []).map((p) => `${p.id} ${p.text}`), 'extension service'].join(' ');
    return `<article class="card provider" data-provider="ext-${esc(e.id)}" aria-labelledby="ext-${esc(e.id)}-h">
      <div class="prov-head">
        <span class="logo"><svg class="ic"><use href="#i-plug"/></svg></span>
        <div class="grow"><h2 id="ext-${esc(e.id)}-h">${esc(e.title || e.id)}</h2><div class="hint">Extension <code>${esc(e.id)}</code>${e.release ? `, release ${esc(e.release)}` : ''}</div></div>
        <span class="status ext-status" data-st="${st}"></span>
      </div>
      <div class="conn" data-conn="ext:${esc(e.id)}" data-search="${esc(search)}">
        ${e.description ? `<p class="hint">${esc(e.description)}</p>` : ''}
        ${note ? `<p class="${st === 'disabled' ? 'hint' : 'note'}">${note}</p>` : ''}
        ${signinHtml(e)}
        <dl class="ext-detail">
          <dt>Worker</dt><dd>${e.enabled ? esc(WORKER_TEXT[e.worker] || 'Checking…') : 'Stopped (disabled)'}</dd>
          ${(e.permissions || []).length ? `<dt>Granted to</dt><dd>${profLinks(e)}</dd>
          <dt>Turtles using it</dt><dd>${turtleLinks(e)}</dd>` : `<dt>Turtles</dt><dd><span class="hint">Nothing to grant yet: this release gives turtles no access.</span></dd>`}
          <dt>Triggers</dt><dd>${(e.triggers || []).length ? e.triggers.map((t) => {
            const wf = (t.workflows || []).map((w) => `<a href="#workflow/${encodeURIComponent(w.id)}/triggers">${esc(w.name)}</a>${w.enabled ? '' : ' (off)'}`);
            return `${esc(t.title || t.type)}: ${wf.length ? wf.join(', ') : '<span class="hint">no workflow uses it</span>'}`;
          }).join('<br>') : '<span class="hint">none</span>'}</dd>
        </dl>
        ${perms ? `<details><summary>Permissions and what they allow</summary>
          <ul class="ext-perms">${perms}</ul>
          <p class="hint">Enabling it gives no turtle anything: a profile grants each permission, with your approval.</p></details>` : ''}
        <details><summary>Update</summary>
          <p class="hint">Updating is done on this computer: <code>python3 -I ~/.local/share/box-turtle/host/bt-supervisor.py ext install FOLDER</code>.
          An update that gives turtles more than before (a new permission, reading to changing, or no longer asking you) needs
          your approval there, and grants you gave never cover a new permission.</p></details>
        <div class="card-actions">${toggleButton(e)}
          <button type="button" class="secondary ext-remove" data-id="${esc(e.id)}">Remove…</button>
          <span class="msg" role="status" id="ext-msg-${esc(e.id)}"></span></div>
      </div></article>`;
  }).join('');
  document.querySelectorAll('#ext-cards .ext-status').forEach((el) => setStatus(el, el.dataset.st));
  renderConnections();
}

// ---------- Settings → Tools: guest tools ----------
function renderToolsList() {
  const tools = (exts || []).filter((e) => e.kind === 'guest');
  $('#tools-list').innerHTML = tools.length ? tools.map((e) => {
    const st = extState(e);
    return `<div class="tool-row" data-tool="${esc(e.id)}">
      <span class="conn-ic"><svg class="ic"><use href="#i-plug"/></svg></span>
      <div class="grow"><h3>${esc(e.title || e.id)}</h3>
        <p class="hint"><code>${esc(e.id)}</code>, release ${esc(e.release || '?')}. ${esc(e.description || '')}</p>
        <dl class="ext-detail"><dt>Used by</dt><dd>${profLinks(e)}</dd><dt>Turtles that have it</dt><dd>${turtleLinks(e)}</dd>
          <dt>What it can do</dt><dd>${(e.actions || []).map((a) => `${esc(a.title)} <code>${esc(a.id)}</code>`).join(', ') || '<span class="hint">nothing declared</span>'}.
            It runs inside the turtle and reaches nothing on this computer.</dd></dl>
        ${e.enabled ? '' : `<p class="hint">Disabled: new turtles don't get it. A turtle that already has it keeps it until it stops.</p>`}</div>
      <div class="conn-side"><span class="status tool-status" data-st="${st}"></span>
        <span class="card-actions">${toggleButton(e)}<button type="button" class="secondary ext-remove" data-id="${esc(e.id)}">Remove…</button></span>
        <span class="msg" role="status" id="ext-msg-${esc(e.id)}"></span></div></div>`;
  }).join('') : '<p class="hint">No tools installed.</p>';
  document.querySelectorAll('#tools-list .tool-status').forEach((el) => setStatus(el, el.dataset.st, el.dataset.st === 'connected' ? 'Enabled' : null));
}

// ---------- enable, disable, remove ----------
let removing = null, removeOpener = null;
document.addEventListener('click', async (ev) => {
  const t = ev.target.closest('button.ext-toggle');
  if (t && !t.disabled) {
    const id = t.dataset.id, on = t.dataset.on === '1';
    t.disabled = true; t.textContent = on ? 'Enabling…' : 'Disabling…';
    try {
      await api(`/api/extensions/${encodeURIComponent(id)}`, { enabled: on });
      await refreshExts();
    } catch (er) {
      t.disabled = false; t.textContent = on ? 'Enable' : 'Disable';
      const m = $(`#ext-msg-${id}`); if (m) { m.className = 'msg bad'; m.textContent = er.message; }
      return;
    }
    // the button was drawn again: keep the focus on it
    const again = document.querySelector(`button.ext-toggle[data-id="${CSS.escape(id)}"]`);
    if (again) again.focus();
    return;
  }
  const r = ev.target.closest('button.ext-remove');
  if (r) openRemove(r.dataset.id, r);
  // Sign in: the host gives the provider's address; this tab goes there and comes back to Box Turtle's callback page
  const g = ev.target.closest('button.ext-signin-go, button.ext-signout');
  if (g && !g.disabled) {
    const id = g.dataset.id, out = g.classList.contains('ext-signout'), m = $(`#ext-si-msg-${id}`);
    g.disabled = true; if (m) { m.className = 'msg'; m.textContent = out ? 'Signing out…' : 'Opening the sign-in…'; }
    try {
      const res = await api(`/api/extensions/${encodeURIComponent(id)}/${out ? 'signout' : 'signin'}`, {});
      if (!out) { location.href = res.url; return; }
      await refreshExts();
      const again = document.querySelector(`button.ext-signin-go[data-id="${CSS.escape(id)}"]`) || document.querySelector(`#ext-${CSS.escape(id)}-si`);
      if (again) { if (!again.matches('button')) again.tabIndex = -1; again.focus(); }
    } catch (er) { g.disabled = false; if (m) { m.className = 'msg bad'; m.textContent = er.message; } }
  }
});
document.addEventListener('submit', async (ev) => {
  const f = ev.target.closest('form.ext-settings');
  if (!f) return;
  ev.preventDefault();
  const values = {};
  for (const el of f.querySelectorAll('[data-setting]')) {
    const n = el.dataset.setting, t = el.dataset.type;
    if (t === 'boolean') { values[n] = el.checked; continue; }
    if (el.dataset.secret) { if (el.value) values[n] = el.value; continue; }   // empty: keep what is stored
    values[n] = el.value === '' ? null : t === 'integer' ? Number(el.value) : el.value;
  }
  const m = f.querySelector('.msg'), b = f.querySelector('button[type=submit]');
  if (!Object.keys(values).length) { m.className = 'msg'; m.textContent = 'Nothing to save.'; return; }
  b.disabled = true; m.className = 'msg'; m.textContent = 'Saving…';
  try {
    await api(`/api/extensions/${encodeURIComponent(f.dataset.id)}/settings`, { values });
    await refreshExts();
    const msg = document.querySelector(`#ext-si-msg-${CSS.escape(f.dataset.id)}`) || document.querySelector(`form.ext-settings[data-id="${CSS.escape(f.dataset.id)}"] .msg`);
    if (msg) { msg.className = 'msg'; msg.textContent = 'Saved on this computer.'; }
    const next = document.querySelector(`button.ext-signin-go[data-id="${CSS.escape(f.dataset.id)}"]`);
    if (next) next.focus();
  } catch (er) { b.disabled = false; m.className = 'msg bad'; m.textContent = er.message; }
});
function openRemove(id, opener) {
  const e = extById(id);
  if (!e) return;
  removing = id; removeOpener = opener;
  const d = $('#ext-remove-dialog');
  $('#ext-remove-title').textContent = `Remove ${e.title || e.id}`;
  const profs = (e.profiles || []).map((p) => p.name);
  $('#ext-remove-text').textContent = `It is disabled and its files are deleted from this computer.${profs.length
    ? ` Its access is taken from ${profs.length === 1 ? 'the profile' : 'the profiles'} ${profs.join(', ')}; installing it again grants nothing until you approve it in a profile.` : ''}`
    + ((e.turtles || []).length ? ` Turtles using it now can't call it any more.` : '');
  $('#ext-remove-data').hidden = e.kind !== 'service';
  d.querySelector('input[value="keep"]').checked = true;
  $('#ext-remove-msg').textContent = ''; $('#ext-remove-go').disabled = false;
  d.showModal();
  $('#ext-remove-cancel').focus();
}
$('#ext-remove-cancel').addEventListener('click', () => $('#ext-remove-dialog').close());
$('#ext-remove-dialog').addEventListener('close', () => {
  removing = null;
  // focus goes back to what opened it, or (it is gone) to the page's heading
  if (removeOpener && removeOpener.isConnected) removeOpener.focus();
  else {
    const h = $('#page-settings').classList.contains('active') ? $('#set-tools-h') : $('#h-connections');
    if (h) { h.tabIndex = -1; h.focus(); }
  }
});
$('#ext-remove-go').addEventListener('click', async () => {
  const id = removing, b = $('#ext-remove-go'), m = $('#ext-remove-msg');
  if (!id) return;
  b.disabled = true; m.className = 'msg'; m.textContent = 'Removing…';
  try {
    await api(`/api/extensions/${encodeURIComponent(id)}/remove`, { forget: $('#ext-remove-dialog').querySelector('input[value="forget"]').checked });
  } catch (er) { b.disabled = false; m.className = 'msg bad'; m.textContent = er.message; return; }
  removeOpener = null;
  $('#ext-remove-dialog').close();
  await refreshExts();
  if (typeof refreshProfiles === 'function') refreshProfiles();
});

// ---------- the profile editor's Extensions ----------
// The same rules as the server (profiles.js): a grant is wider unless the saved one has the same permission and every
// param it set, with the same value (a list: a subset of it). The server checks again.
const capCanon = (v) => (Array.isArray(v) ? v.map(capCanon) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, capCanon(v[k])])) : v);
const capSame = (a, b) => JSON.stringify(capCanon(a)) === JSON.stringify(capCanon(b));
const capKey = (c) => `${c.extension}|${c.permission || ''}`;
function capNarrower(old = {}, nw = {}) {
  return Object.entries(old || {}).every(([k, v]) => {
    const n = (nw || {})[k];
    if (n === undefined) return false;
    if (Array.isArray(v) && Array.isArray(n)) return n.every((x) => v.some((y) => capSame(x, y)));
    return capSame(v, n);
  });
}
function capsWiderThan(before, caps) {
  return caps.filter((c) => !before.some((w) => capKey(w) === capKey(c) && capNarrower(w.params, c.params)));
}
function capLabel(c) {
  const e = extById(c.extension);
  if (!c.permission) return `the ${e ? e.title : c.extension} tool (it runs inside the turtle)`;
  const p = e && (e.permissions || []).find((x) => x.id === c.permission);
  const lim = Object.entries(c.params || {}).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`).join('; ');
  return `${p ? p.text : c.permission} (${e ? e.title : c.extension})${lim ? `, limited to ${lim}` : ''}`;
}

let capsOrig = [];   // the grants as the editor opened them: a grant this computer can't show is kept as it was
function limitInput(pid, name, schema, value) {
  const id = `cap-lim-${pid.replace(/[^a-z0-9]/gi, '-')}-${name.replace(/[^a-z0-9]/gi, '-')}`;
  const type = schema && schema.type;
  const isList = type === 'array' && schema.items && ['string', 'integer', 'number'].includes(schema.items.type);
  const shown = value === undefined ? '' : isList ? value.join(', ') : typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (type === 'boolean') {
    return `<label for="${id}">${esc(name)} <select data-lim="${esc(name)}" data-type="boolean" id="${id}">
      <option value=""${value === undefined ? ' selected' : ''}>any</option>
      <option value="true"${value === true ? ' selected' : ''}>yes</option>
      <option value="false"${value === false ? ' selected' : ''}>no</option></select></label>`;
  }
  const hint = isList ? 'comma-separated; empty: any' : type === 'string' || type === 'integer' || type === 'number' ? 'empty: any' : 'JSON; empty: any';
  return `<label for="${id}">${esc(name)} <input id="${id}" data-lim="${esc(name)}" data-type="${isList ? `list-${schema.items.type}` : esc(type || 'json')}"
    ${type === 'integer' || type === 'number' ? 'type="number"' : ''} value="${esc(shown)}" autocomplete="off" spellcheck="false"
    placeholder="${hint}"></label>`;
}
function openCaps(caps) { capsOrig = caps; renderCaps(caps); }
function renderCaps(caps) {
  const box = $('#cap-list');
  const all = exts || [];
  const held = new Map(caps.map((c) => [capKey(c), c]));
  const shownKeys = new Set();
  const row = (e, c, text, extra = '') => {
    const k = capKey(c); shownKeys.add(k);
    const on = held.has(k);
    const perm = c.permission && (e.permissions || []).find((p) => p.id === c.permission);
    const lims = on && perm && Object.keys(perm.params || {}).length
      ? `<div class="cap-limits" role="group" aria-label="Limits for ${esc(perm.text)}">${Object.entries(perm.params).map(([n, s]) =>
        limitInput(c.permission, n, s, (held.get(k).params || {})[n])).join('')}</div>` : '';
    return `<label class="inline"><input type="checkbox" class="cap-check" data-ext="${esc(c.extension)}" data-perm="${esc(c.permission || '')}"${on ? ' checked' : ''}> ${text}${extra}</label>${lims}`;
  };
  const parts = all.slice().sort((a, b) => (a.title || a.id).localeCompare(b.title || b.id)).map((e) => {
    const off = !e.enabled ? ' <span class="hint">(disabled: turtles get it once it is enabled)</span>' : '';
    if (e.kind === 'guest') {
      return `<div class="cap-ext">${row(e, { extension: e.id }, `<b>${esc(e.title || e.id)}</b> <span class="hint">a tool that runs inside the turtle</span>`, off)}</div>`;
    }
    const perms = (e.permissions || []).map((p) => row(e, { extension: e.id, permission: p.id }, `${esc(p.text)} <code>${esc(p.id)}</code>`,
      p.no_internet ? ' <span class="hint">No internet: turtles granted this reach only Box Turtle (their model and your connected services), so they can\'t also use GitHub</span>' : '')).join('');
    return `<div class="cap-ext"><b>${esc(e.title || e.id)}</b>${off}${perms || '<span class="hint">no permissions</span>'}</div>`;
  });
  // grants this computer can't show: the extension isn't installed, or doesn't declare the permission (any more)
  const missing = [...caps, ...capsOrig.filter((o) => !caps.some((c) => capKey(c) === capKey(o)))].filter((c) => !shownKeys.has(capKey(c)));
  for (const c of missing) {
    const e = extById(c.extension);
    const why = e ? `${esc(e.title || e.id)} doesn't have this permission` : `needs ${esc(c.extension)}: not installed on this computer`;
    parts.push(`<div class="cap-ext"><label class="inline"><input type="checkbox" class="cap-check" data-ext="${esc(c.extension)}" data-perm="${esc(c.permission || '')}" data-held="1"${held.has(capKey(c)) ? ' checked' : ''}>
      <code>${esc(c.permission || c.extension)}</code></label> <span class="badge warn">${why}</span>
      <div class="hint">Kept, but turtles get nothing from it until ${e ? 'it does' : 'it is installed and enabled'}. Untick it to drop it.</div></div>`);
  }
  box.innerHTML = parts.length ? parts.join('') : '<p class="hint">No extensions installed. Tools are listed in <a href="#settings">Settings</a>, connected services on <a href="#connections">Connections</a>.</p>';
}
// What the editor would save; throws a message for a limit it can't read
function collectCaps() {
  const out = [];
  document.querySelectorAll('#cap-list input.cap-check:checked').forEach((cb) => {
    const c = { extension: cb.dataset.ext, ...(cb.dataset.perm ? { permission: cb.dataset.perm } : {}) };
    if (cb.dataset.held) {
      const was = capsOrig.find((x) => capKey(x) === capKey(c));
      out.push(was || c); return;
    }
    const lims = cb.closest('label').nextElementSibling;
    const params = {};
    if (lims && lims.classList.contains('cap-limits')) {
      lims.querySelectorAll('[data-lim]').forEach((el) => {
        const v = el.value.trim(), name = el.dataset.lim, type = el.dataset.type;
        if (v === '') return;
        let val;
        if (type === 'boolean') val = v === 'true';
        else if (type.startsWith('list-')) {
          val = v.split(',').map((x) => x.trim()).filter(Boolean);
          if (type !== 'list-string') val = val.map(Number);
          if (val.some((x) => typeof x === 'number' && !Number.isFinite(x))) throw new Error(`${c.permission} ${name}: numbers only.`);
        } else if (type === 'integer' || type === 'number') {
          val = Number(v);
          if (!Number.isFinite(val) || (type === 'integer' && !Number.isInteger(val))) throw new Error(`${c.permission} ${name}: ${type === 'integer' ? 'a whole number' : 'a number'}.`);
        } else if (type === 'string') val = v;
        else { try { val = JSON.parse(v); } catch { throw new Error(`${c.permission} ${name}: not valid JSON.`); } }
        params[name] = val;
      });
    }
    out.push({ ...c, ...(Object.keys(params).length ? { params } : {}) });
  });
  return out;
}
// The grants a save would add or widen, as text for the approval box ([] when none, or when a limit can't be read)
function capsNewText(before) {
  let caps;
  try { caps = collectCaps(); } catch { return []; }
  return capsWiderThan(before || [], caps).map(capLabel);
}
document.addEventListener('change', (e) => {
  if (!e.target.closest('#cap-list')) return;
  const cb = e.target;
  if (cb.classList.contains('cap-check') && !cb.dataset.held) {
    // draw the limits of a ticked permission (or take them away); a permission ticked again gets back its saved limits
    let caps;
    try { caps = collectCaps(); } catch { updateApproval(); return; }
    const key = capKey({ extension: cb.dataset.ext, permission: cb.dataset.perm || undefined });
    const was = capsOrig.find((o) => capKey(o) === key);
    caps = caps.map((c) => (capKey(c) === key && !c.params && was && was.params ? { ...c, params: was.params } : c));
    renderCaps(caps);
    const again = document.querySelector(`#cap-list input.cap-check[data-ext="${CSS.escape(cb.dataset.ext)}"][data-perm="${CSS.escape(cb.dataset.perm)}"]`);
    if (again) again.focus();
  }
  updateApproval();
});
document.addEventListener('input', (e) => { if (e.target.closest('#cap-list .cap-limits')) updateApproval(); });

// The profile list's note: grants that need an extension this computer doesn't have (or has disabled)
function capsNote(p) {
  let caps = [];
  try { caps = p.capabilities ? JSON.parse(p.capabilities) : []; } catch { caps = []; }
  if (!caps.length) return '';
  const ids = [...new Set(caps.map((c) => c.extension))];
  if (!exts) return `; ${ids.join(', ')}`;
  return `; ${ids.map((id) => {
    const e = extById(id);
    return !e ? `needs ${id}` : !e.enabled ? `${e.title || id} (disabled)` : (e.title || id);
  }).join(', ')}`;
}
