// Box Turtle management UI: model servers (OpenAI-compatible connections) and which model a turtle uses (#44, ADR 0033).
// Plain JS, no build step. Loaded after app.js (uses its helpers: $, esc, api, setStatus, conn, renderConnections).
'use strict';

let models = null;            // GET /api/models: default, connections with their models, ChatGPT's model ids and users
const SRC_TEXT = { turtle: 'its own choice', profile: 'from its profile', default: 'the default' };

async function refreshModels() {
  try { models = await api('/api/models'); }
  catch (e) { models = null; conn.servers = 'error'; $('#srv-list').innerHTML = `<p class="note">${esc(e.message)}</p>`; return; }
  renderServers();
  if ($('#server-panel').open && $('#srv-form').id.value) renderServerModels();
}
async function ensureModels() { if (!models) await refreshModels(); return models; }

// ---------- one list for every model choice ----------
const selValue = (c, m) => JSON.stringify([c, m || '']);
function modelLabel(c, m) {
  if (c === 'openai') return `ChatGPT, ${m || 'automatic'}`;
  const s = (models?.connections || []).find((x) => x.id === c);
  return `${m} on ${s ? s.name : 'a removed server'}`;
}
// inherit: the first option's text ("Use the default model (now: …)"), or null for none. value: {conn, model} or null.
function modelOptions(inherit, value) {
  const out = [];
  let found = !value;
  if (inherit != null) out.push(`<option value="">${esc(inherit)}</option>`);
  const opt = (c, m, text) => {
    const sel = value && value.conn === c && (value.model || '') === (m || '');
    if (sel) found = true;
    return `<option value="${esc(selValue(c, m))}"${sel ? ' selected' : ''}>${esc(text)}</option>`;
  };
  const oa = [...new Set(models?.openai_models || [])];
  if (value && value.conn === 'openai' && value.model && !oa.includes(value.model)) oa.unshift(value.model);
  out.push(`<optgroup label="ChatGPT">${opt('openai', '', 'Automatic (Pi chooses)')}${oa.map((m) => opt('openai', m, m)).join('')}</optgroup>`);
  for (const s of models?.connections || []) {
    if (!s.models.length) continue;
    out.push(`<optgroup label="${esc(s.name)}">${s.models.map((m) => opt(s.id, m.id, `${m.id}${m.listed || m.source === 'manual' ? '' : ' (no longer listed)'}${m.status === 'incompatible' ? ' (failed Check model)' : ''}`)).join('')}</optgroup>`);
  }
  if (!found) out.push(`<option value="${esc(selValue(value.conn, value.model))}" selected>Missing: ${esc(modelLabel(value.conn, value.model))}</option>`);
  return out.join('');
}
function readChoice(select) {
  if (!select.value) return null;
  const v = JSON.parse(select.value);
  if (v[0] === '@want') return { ref: { connection: v[1], id: v[2] } };
  return { conn: v[0], model: v[1] };
}

// ---------- the Connections page: the Model servers card ----------
function serverState(s) { return s.refresh_error || !s.models.length || (s.key_needed && !s.key_set) ? 'action' : 'connected'; }
const usedText = (u) => (u && u.length ? u.slice(0, 3).map((x) => (x.kind === 'default' ? 'the default' : `${x.kind} ${x.name}`)).join(', ') + (u.length > 3 ? ` and ${u.length - 3} more` : '') : 'nothing yet');
function renderServers() {
  const list = models?.connections || [];
  conn.servers = !list.length ? 'off' : list.some((s) => serverState(s) !== 'connected') ? 'action' : 'connected';
  setStatus($('#srv-agg'), conn.servers, list.length ? null : 'Not set up');
  const dot = '<span aria-hidden="true">·</span>';
  $('#srv-list').innerHTML = list.length ? list.map((s) => {
    const st = serverState(s);
    const meta = st === 'connected'
      ? `<span>${plural(s.models.length, 'model')}</span>${dot}<span>${s.key_set ? 'Key set' : 'No key'}</span>${dot}<span>${s.max_streams ? `${plural(s.max_streams, 'stream')} at once` : 'No stream limit'}</span>${dot}<span>Used by ${esc(usedText(s.used_by))}</span>`
      : s.key_needed && !s.key_set ? 'Enter its API key: it had one in the backup you restored, and backups never hold keys.'
      : s.refresh_error ? `Refreshing its models failed: ${esc(s.refresh_error)}` : 'No models yet: refresh its models or add a model id.';
    return `<div class="conn sub" data-search="${esc(s.name)} ${esc(s.base_url)}">
      <span class="conn-ic"><svg class="ic"><use href="#i-server"/></svg></span>
      <div class="grow"><h3>${esc(s.name)}</h3><p class="hint"><code>${esc(s.base_url)}</code></p><div class="conn-meta">${meta}</div></div>
      <div class="conn-side"><span class="status srv-status" data-st="${st}"></span>
        <button type="button" class="${st === 'connected' ? 'secondary ' : ''}srv-manage" data-id="${esc(s.id)}">${st === 'connected' ? 'Manage' : 'Fix'}</button></div></div>`;
  }).join('') : '<p class="hint">None yet. Add one to use your own or a hosted model.</p>';
  document.querySelectorAll('#srv-list .srv-status').forEach((el) => setStatus(el, el.dataset.st));
  if (typeof renderModel === 'function' && lastStatus) renderModel(lastStatus.cred || {});
  renderConnections();
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('button.srv-manage');
  if (b) openServerPanel(b.dataset.id);
});
$('#srv-add').addEventListener('click', () => openServerPanel(null));
$('#srv-close').addEventListener('click', () => $('#server-panel').close());
$('#server-panel').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
$('#server-panel').addEventListener('close', () => { if ($('#page-connections').classList.contains('active')) refreshModels(); });

// ---------- the side panel of one model server ----------
const sform = $('#srv-form');
function currentServer() { return (models?.connections || []).find((x) => x.id === sform.id.value) || null; }
async function openServerPanel(id) {
  await ensureModels();
  if ($('#conn-catalog').open) $('#conn-catalog').close();
  const s = id ? (models.connections || []).find((x) => x.id === id) : null;
  sform.reset();
  for (const m of ['#srv-msg', '#srv-refresh-msg', '#srv-add-msg', '#srv-delete-msg']) { $(m).textContent = ''; $(m).className = 'msg'; }
  sform.id.value = s ? s.id : '';
  sform.name.value = s ? s.name : '';
  sform.base_url.value = s ? s.base_url : '';
  sform.max_streams.value = s ? s.max_streams : '';
  $('#srv-title').textContent = s ? `Model server: ${s.name}` : 'Add a model server';
  showServerParts(s);
  if (!$('#server-panel').open) $('#server-panel').showModal();
  sform.name.focus();
}
function showServerParts(s) {
  sform.key.placeholder = s && s.key_set ? 'A key is set: leave empty to keep it' : '';
  $('#srv-key-remove-box').hidden = !(s && s.key_set);
  $('#srv-models-box').hidden = !s;
  $('#srv-danger').hidden = !s;
  $('#srv-save').textContent = s ? 'Save' : 'Add server';
  if (s) renderServerModels();
}
const tokens = (n) => (n ? Number(n).toLocaleString() : '');
// ---------- Check model (#44): a short-lived turtle tries the model with Pi ----------
function checkBadge(m) {
  if (m.checking) return '<span class="badge">Checking…</span>';
  if (m.status === 'compatible') return '<span class="badge ok">Works</span>';
  if (m.status === 'incompatible') return '<span class="badge bad">Doesn\'t work</span>';
  return '<span class="hint">Not checked</span>';
}
function checkResult(m) {
  if (m.checking) return '<p class="hint check-result" role="status">Checking: a short-lived turtle asks the model to read a file with a tool and say what it says (up to 3 minutes).</p>';
  if (m.check_error) return `<p class="msg bad check-result">The check couldn't run: ${esc(m.check_error)}</p>`;
  if (!m.check || m.status === 'untested') return '';
  const when = m.checked_at ? new Date(m.checked_at).toLocaleString() : '';
  const steps = (m.check.steps || []).map((x) => `<li>${x.pass === true ? '✓' : x.pass === false ? '✗' : '–'} ${esc(x.name)}${x.pass === false ? `: ${esc(x.detail)}` : ''}</li>`).join('');
  return `<div class="check-result"><p class="hint">${m.status === 'compatible' ? 'Works with Pi' : 'Doesn\'t work with Pi'}${when ? `, checked ${esc(when)}` : ''}:</p><ul class="check-steps">${steps}</ul></div>`;
}
let anyChecking = false, checkTimer = null;
function pollChecks() {
  clearTimeout(checkTimer);
  if (anyChecking && $('#server-panel').open) checkTimer = setTimeout(async () => { await refreshModels(); }, 3000);
}
function renderServerModels() {
  const s = currentServer();
  if (!s) return;
  anyChecking = (models?.connections || []).some((c) => c.models.some((m) => m.checking));
  pollChecks();
  const open = new Set([...document.querySelectorAll('#srv-models details[open]')].map((d) => d.dataset.model));
  $('#srv-models').innerHTML = s.models.length ? `<table class="model-table"><thead><tr><th>Model</th><th>Context / output</th><th>With Pi</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody>
    ${s.models.map((m) => {
      const from = m.source === 'manual' ? 'Added by you' : m.listed ? 'Listed by the server' : 'No longer listed';
      const sizes = m.meta.contextWindow || m.meta.maxTokens ? `${tokens(m.meta.contextWindow) || 'default'} / ${tokens(m.meta.maxTokens) || 'default'}` : '<span class="hint">Pi\'s defaults</span>';
      return `<tr><td><code>${esc(m.id)}</code>${m.meta.reasoning ? ' <span class="badge">reasons</span>' : ''}<br><span class="hint model-from">${esc(from)}</span></td><td>${sizes}</td>
        <td>${checkBadge(m)}</td>
        <td class="row-actions"><button type="button" class="small secondary srv-model-check" data-model="${esc(m.id)}" aria-label="Check ${esc(m.id)}"${anyChecking ? ' disabled' : ''}>${m.status === 'untested' ? 'Check' : 'Check again'}</button>
          <button type="button" class="small secondary srv-model-del" data-model="${esc(m.id)}" aria-label="Remove ${esc(m.id)}">Remove</button></td></tr>
        <tr class="model-settings-row"><td colspan="4">${checkResult(m)}<details data-model="${esc(m.id)}"${open.has(m.id) ? ' open' : ''}><summary>Settings for ${esc(m.id)}</summary>
          <form class="model-meta" data-model="${esc(m.id)}" novalidate>
            <label>Context window (tokens) <input name="contextWindow" type="number" min="1024" step="1" value="${esc(m.meta.contextWindow ?? '')}" placeholder="${m.reported_context ? `${m.reported_context} (server says)` : '128000 (Pi\'s default)'}">
              ${m.reported_context && !m.meta.contextWindow ? `<span class="hint">The server reports ${tokens(m.reported_context)}. <button type="button" class="linkish use-reported" data-v="${esc(m.reported_context)}">Use it</button></span>` : ''}</label>
            <label>Max output (tokens) <input name="maxTokens" type="number" min="256" step="1" value="${esc(m.meta.maxTokens ?? '')}" placeholder="16384 (Pi's default)"></label>
            <label class="inline"><input type="checkbox" name="reasoning"${m.meta.reasoning ? ' checked' : ''}> It can reason (thinking)</label>
            <details><summary>Compatibility (advanced)</summary>
              <label>Pi's <code>compat</code> settings as JSON, only where this server differs
                <textarea name="compat" rows="3" spellcheck="false" placeholder='{"maxTokensField": "max_tokens"}'>${m.meta.compat ? esc(JSON.stringify(m.meta.compat)) : ''}</textarea></label></details>
            <div class="card-actions"><button type="submit" class="small go">Save settings</button><span class="msg" role="status"></span></div>
          </form></details></td></tr>`;
    }).join('')}</tbody></table>` : '<p class="hint">No models yet. Refresh models, or add a model id if the server can\'t list them.</p>';
}
sform.addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#srv-msg'); msg.className = 'msg'; msg.textContent = 'Saving…';
  const id = sform.id.value;
  const body = { name: sform.name.value.trim(), base_url: sform.base_url.value.trim(), max_streams: sform.max_streams.value === '' ? null : Number(sform.max_streams.value) };
  if (sform.key_remove.checked) body.key = '';
  else if (sform.key.value) body.key = sform.key.value;
  try {
    const r = await api(id ? `/api/connections/${encodeURIComponent(id)}/update` : '/api/connections', body);
    sform.key.value = ''; sform.key_remove.checked = false;
    sform.id.value = r.connection.id;
    $('#srv-title').textContent = `Model server: ${r.connection.name}`;
    msg.textContent = id ? 'Saved.' : 'Added. Asking it for its models…';
    await refreshModels();
    showServerParts(currentServer());
    if (!id) await refreshServerModels();
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
});
async function refreshServerModels() {
  const msg = $('#srv-refresh-msg'); msg.className = 'msg'; msg.textContent = 'Asking the server…';
  const b = $('#srv-refresh'); b.disabled = true;
  try {
    const r = await fetch(`/api/connections/${encodeURIComponent(sform.id.value)}/discover`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((x) => x.json());
    if (!r.ok) throw new Error(`${r.error}${r.kind === 'not_found' || r.kind === 'bad_response' ? '. You can still add a model id by hand.' : ''}`);
    msg.textContent = `The server lists ${plural(r.models.filter((m) => m.listed).length, 'model')}.`;
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
  finally { b.disabled = false; await refreshModels(); }
}
$('#srv-refresh').addEventListener('click', refreshServerModels);
$('#srv-add-model').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.currentTarget, msg = $('#srv-add-msg'); msg.className = 'msg'; msg.textContent = '';
  try {
    await api(`/api/connections/${encodeURIComponent(sform.id.value)}/models`, { model: f.model.value.trim() });
    msg.textContent = `Added ${f.model.value.trim()}.`; f.model.value = '';
    await refreshModels();
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
});
$('#srv-models').addEventListener('click', async (e) => {
  const use = e.target.closest('button.use-reported');
  if (use) { use.closest('form').contextWindow.value = use.dataset.v; return; }
  const chk = e.target.closest('button.srv-model-check');
  if (chk) {
    const msg = $('#srv-refresh-msg'); msg.className = 'msg'; msg.textContent = '';
    try { await api(`/api/connections/${encodeURIComponent(sform.id.value)}/check`, { model: chk.dataset.model }); }
    catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
    await refreshModels();
    const again = document.querySelector(`#srv-models button.srv-model-check[data-model="${CSS.escape(chk.dataset.model)}"]`);
    if (again) again.closest('tr').querySelector('td:first-child code')?.scrollIntoView({ block: 'nearest' });
    return;
  }
  const del = e.target.closest('button.srv-model-del');
  if (!del) return;
  if (!confirm(`Remove the model ${del.dataset.model} from this server's list in Box Turtle? (Nothing changes on the server.)`)) return;
  try { await api(`/api/connections/${encodeURIComponent(sform.id.value)}/model-delete`, { model: del.dataset.model }); await refreshModels(); }
  catch (er) { const msg = $('#srv-refresh-msg'); msg.className = 'msg bad'; msg.textContent = er.message; }
});
$('#srv-models').addEventListener('submit', async (e) => {
  const f = e.target.closest('form.model-meta');
  if (!f) return;
  e.preventDefault();
  const msg = f.querySelector('.msg'); msg.className = 'msg'; msg.textContent = '';
  const meta = { reasoning: f.reasoning.checked };
  if (f.contextWindow.value) meta.contextWindow = Number(f.contextWindow.value);
  if (f.maxTokens.value) meta.maxTokens = Number(f.maxTokens.value);
  if (f.compat.value.trim()) {
    try { meta.compat = JSON.parse(f.compat.value); } catch { msg.className = 'msg bad'; msg.textContent = 'Compatibility settings: that isn\'t valid JSON.'; f.compat.focus(); return; }
  }
  try {
    await api(`/api/connections/${encodeURIComponent(sform.id.value)}/model-settings`, { model: f.dataset.model, meta });
    msg.textContent = 'Saved. Turtles use it from their next task.';
    await refreshModels();
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
});
$('#srv-delete').addEventListener('click', async () => {
  const s = currentServer(), msg = $('#srv-delete-msg'); msg.className = 'msg'; msg.textContent = '';
  if (!s || !confirm(`Remove the model server ${s.name}? Box Turtle forgets its address, key and models. Nothing changes on the server itself.`)) return;
  try { await api(`/api/connections/${encodeURIComponent(s.id)}/delete`, {}); $('#server-panel').close(); }
  catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
});

// ---------- Settings: the default model ----------
async function loadDefaultModel() {
  if ($('#def-model-form').contains(document.activeElement)) return;
  await refreshModels();
  if (!models) return;
  $('#def-model').innerHTML = modelOptions(null, models.default);
}
$('#def-model-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#def-model-msg'); msg.className = 'msg'; msg.textContent = '';
  try {
    const r = await api('/api/models/default', readChoice($('#def-model')));
    msg.textContent = `Saved: ${r.default.label}.`;
    await refreshModels();
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
});

// ---------- the profile editor ----------
async function fillProfileModel(prof) {
  await refreshModels();
  const def = models ? models.default.label : 'the default';
  const value = prof && prof.model_conn ? { conn: prof.model_conn, model: prof.model || '' } : null;
  let html = modelOptions(`Use the default model (now: ${def})`, value);
  // A model on a server that isn't set up here (from a file or a backup): kept as it is until you choose another
  let want = null;
  try { want = prof && !prof.model_conn && prof.model_wanted ? JSON.parse(prof.model_wanted) : null; } catch { want = null; }
  if (want) {
    html = html.replace(' selected', '') + `<option value="${esc(JSON.stringify(['@want', want.connection, want.id]))}" selected>Not set up here: ${esc(want.id)} on ${esc(want.connection)}</option>`;
  }
  $('#pf-model').innerHTML = html;
}
function profileModelBody() {
  const c = readChoice($('#pf-model'));
  if (c && c.ref) return { model_conn: null, model: '', model_ref: c.ref };
  return c ? { model_conn: c.conn, model: c.model } : { model_conn: null, model: '' };
}

// ---------- the turtle page ----------
function turtleModelFacts(d) {
  if (!d.model) return '';
  return `<dt>Model</dt><dd>${esc(d.model.label)} <span class="hint">(${esc(SRC_TEXT[d.model.source] || '')})</span></dd>`;
}
function taskModelLine(k) { return k && k.model ? `<p class="hint">Model: ${esc(k.model.label)}${['queued', 'starting', 'working', 'blocked', 'interrupted'].includes(k.state) ? ' (kept until this task ends)' : ''}</p>` : ''; }
$('#td-model-box').addEventListener('toggle', async (e) => {
  if (!e.currentTarget.open || !detail) return;
  $('#td-model-msg').textContent = '';
  await refreshModels();
  $('#td-model').innerHTML = modelOptions(`Use its profile's model (now: ${detail.model_inherited ? detail.model_inherited.label : 'the default'})`, detail.model_own);
});
$('#td-model-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#td-model-msg'); msg.className = 'msg'; msg.textContent = '';
  try {
    const r = await api(`/api/turtles/${encodeURIComponent(currentTurtle)}/model`, readChoice($('#td-model')) || { conn: null });
    msg.textContent = `Saved: ${r.model.label} (${SRC_TEXT[r.model.source]}).`;
    refreshTurtleDetail();
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
});
