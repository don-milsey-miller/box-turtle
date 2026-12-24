// Box Turtle management UI: the GitLab CE connection (ADR 0045, #155). Plain JS, no build step. Loaded after app.js
// (uses its helpers: $, esc, api, setStatus, conn, connState, renderConnections, renderAttention, ago).
'use strict';

let gitlab = null;            // GET /api/gitlab: the connection (never a token), the last token sync, and what uses each provider
let providerUse = null;       // { github: {profiles, triggers, backup}, gitlab: {...} }: warnings only for a provider in use

async function refreshGitlab() {
  try {
    gitlab = await fetch('/api/gitlab').then((r) => r.json());
    if (!gitlab.ok) throw new Error(gitlab.error || 'unknown error');
    providerUse = gitlab.uses || null;
    if (typeof pdialog !== 'undefined' && pdialog.open) renderGlPicker(selectedRepos());   // keep the editor's ticks
    const s = gitlab.state;
    const syncErr = gitlab.sync && gitlab.sync.errors && Object.keys(gitlab.sync.errors).length;
    connState.gitlab = s === 'connected' ? (syncErr ? 'tokens' : 'ok') : s === 'attention' ? 'attention' : s === 'unfinished' ? 'unfinished' : 'off';
    conn.gitlab = s === 'connected' ? (syncErr ? 'action' : 'connected') : s === 'attention' || s === 'unfinished' ? 'action' : 'off';
  } catch (e) {
    gitlab = { ok: false, error: e.message };
    connState.gitlab = 'attention'; conn.gitlab = 'error';
  }
  renderGitlab();
  renderAttention();
  if (typeof renderConnections === 'function' && connChecked) renderConnections();
}

const projLabel = (repo) => String(repo).replace(/^gitlab:/, '');
function glProjectsHtml() {
  const list = gitlab?.projects || [];
  const errs = gitlab?.sync?.errors || {};
  const rows = list.map((p) => {
    const t = p.tokens || {};
    const tok = (r) => (t[r] ? `${esc(t[r].role || '')}, until ${esc(t[r].expires || '?')}` : '<span class="hint">none</span>');
    return `<tr><td><code>${esc(projLabel(p.repo))}</code>${p.error || errs[p.repo] ? `<br><span class="note-inline">${esc(p.error || errs[p.repo])}</span>` : ''}</td>
      <td>${tok('turtle')}</td><td>${tok('merger')}</td></tr>`;
  });
  for (const [repo, err] of Object.entries(errs)) {
    if (!list.some((p) => p.repo === repo)) rows.push(`<tr><td><code>${esc(projLabel(repo))}</code><br><span class="note-inline">${esc(err)}</span></td><td colspan="2"><span class="hint">none</span></td></tr>`);
  }
  if (!rows.length) return '<p class="hint">No project tokens yet. Box Turtle makes them when you approve a profile that uses a GitLab project.</p>';
  return `<table class="repo-table"><thead><tr><th>Project</th><th>Turtle token</th><th>Merging token</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
}

function renderGitlab() {
  const g = gitlab || {};
  const body = $('#gl-body');
  if (!body) return;
  setStatus($('#gl-agg'), conn.gitlab || 'checking', conn.gitlab === 'off' ? 'Not set up' : null);
  const btn = $('#gl-manage');
  if (!g.ok) {
    body.innerHTML = `<p class="note">Box Turtle couldn't check GitLab: ${esc(g.error || '')}</p>`;
    btn.textContent = 'Manage'; btn.classList.add('secondary');
    return;
  }
  const dot = '<span aria-hidden="true">·</span>';
  if (g.state === 'not_connected') {
    body.innerHTML = '<p class="hint">Optional. Set it up if your turtles work on a GitLab server you run.</p>';
    btn.textContent = 'Set up GitLab'; btn.classList.remove('secondary');
    return;
  }
  const n = (g.projects || []).length;
  const errs = Object.keys(g.sync?.errors || {}).length;
  body.innerHTML = `<div class="conn-meta"><span><svg class="ic"><use href="#i-server"/></svg>${esc(g.url)}</span>${dot}
      <span>GitLab ${esc(g.version || '?')}</span>${dot}<span>Setup token of ${esc(g.setup_user || '?')}${g.setup_expires ? `, until ${esc(g.setup_expires)}` : ''}</span>${dot}
      <span><svg class="ic"><use href="#i-repo"/></svg>${n} ${n === 1 ? 'project' : 'projects'} with tokens</span></div>
    ${g.setup_is_admin ? '<p class="note">The setup token belongs to an administrator, so a copy of it could change anything on the server. A group Owner\'s token reaches only that group.</p>' : ''}
    ${g.problem ? `<p class="note">${esc(g.problem)}</p>` : ''}
    ${errs ? `<p class="note">Box Turtle couldn't make the tokens for ${errs} ${errs === 1 ? 'project' : 'projects'}: open Manage to see why.</p>` : ''}`;
  btn.textContent = conn.gitlab === 'connected' ? 'Manage' : 'Fix';
  btn.classList.toggle('secondary', conn.gitlab === 'connected');
}

function openGitlabPanel() {
  const g = gitlab || {};
  const f = $('#gl-form');
  const on = g.ok && g.state !== 'not_connected';
  f.url.value = on ? g.url : '';
  f.ca.value = '';
  f.ca.placeholder = on && g.ca_set ? 'A private CA is set. Paste a new one to replace it, or leave this empty to keep it.' : '-----BEGIN CERTIFICATE-----';
  f.ip.value = on ? g.ip || '' : '';
  f.setup_token.value = '';
  $('#gl-token-hint').textContent = on && g.state !== 'unfinished'
    ? 'Set. Leave it empty to keep it, or paste a new one to replace it. Changing the address needs a new one.'
    : 'A personal access token with the api scope. Kept on this computer only; never shown again.';
  $('#gl-save').textContent = on ? 'Save' : 'Connect';
  $('#gl-save-msg').textContent = ''; $('#gl-save-msg').className = 'msg';
  $('#gl-projects-box').hidden = !on;
  $('#gl-danger').hidden = !on;
  $('#gl-projects').innerHTML = on ? glProjectsHtml() : '';
  $('#gl-sync-msg').textContent = '';
  if (!$('#gl-panel').open) $('#gl-panel').showModal();
  f.url.focus();
}

$('#gl-manage').addEventListener('click', openGitlabPanel);
$('#gl-close').addEventListener('click', () => $('#gl-panel').close());
$('#gl-panel').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
$('#gl-panel').addEventListener('close', () => { if ($('#page-connections').classList.contains('active')) refreshGitlab(); });

$('#gl-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target, msg = $('#gl-save-msg'), g = gitlab || {};
  const url = f.url.value.trim();
  if (!url) { msg.className = 'msg bad'; msg.textContent = 'Enter the GitLab address.'; f.url.focus(); return; }
  const changing = g.ok && g.url && g.url !== url.replace(/\/+$/, '');
  if (changing) {
    if (!f.setup_token.value.trim()) { msg.className = 'msg bad'; msg.textContent = 'A new address needs a setup token for that server.'; f.setup_token.focus(); return; }
    if (!confirm(`Change the GitLab address to ${url}? Box Turtle revokes the tokens it made on ${g.url} and forgets them, and every profile's GitLab access needs your approval again.`)) return;
  }
  const b = $('#gl-save');
  b.disabled = true; msg.className = 'msg'; msg.textContent = 'Checking the server and the token…';
  try {
    const body = { url, ip: f.ip.value.trim(), setup_token: f.setup_token.value.trim() };
    body.ca = f.ca.value.trim() || (g.ok && g.ca_set && !changing ? null : '');
    if (body.ca === null) delete body.ca;
    const r = await api('/api/gitlab/connect', body);
    f.setup_token.value = '';
    const done = r.suspended && r.suspended.length
      ? `Connected. GitLab access of ${r.suspended.join(', ')} needs your approval again: open each profile and save it.`
      : 'Connected.';
    await refreshGitlab();
    openGitlabPanel();   // now shows the project tokens and Disconnect; it clears the message, so set it after
    msg.className = 'msg ok'; msg.textContent = done;
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
  b.disabled = false;
});

$('#gl-sync').addEventListener('click', async () => {
  const msg = $('#gl-sync-msg'), b = $('#gl-sync');
  b.disabled = true; msg.className = 'msg'; msg.textContent = 'Making tokens…';
  try {
    const r = await api('/api/gitlab/sync', {});
    msg.className = r.ok ? 'msg ok' : 'msg bad';
    msg.textContent = r.ok ? 'Every project has its tokens.' : 'Some projects have no tokens: see below.';
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
  await refreshGitlab();
  $('#gl-projects').innerHTML = glProjectsHtml();
  b.disabled = false;
});

$('#gl-disconnect').addEventListener('click', async () => {
  if (!confirm('Disconnect GitLab? Box Turtle revokes every token it made and forgets the setup token. Profiles keep their GitLab projects.')) return;
  const msg = $('#gl-dis-msg');
  msg.className = 'msg'; msg.textContent = 'Revoking…';
  try {
    const r = await api('/api/gitlab/disconnect', {});
    msg.className = r.not_revoked && r.not_revoked.length ? 'msg bad' : 'msg ok';
    msg.textContent = r.not_revoked && r.not_revoked.length ? `Disconnected, but some tokens couldn't be revoked: ${r.not_revoked.join('; ')}. Revoke them in GitLab.` : 'Disconnected.';
    await refreshGitlab();
    if (!(r.not_revoked && r.not_revoked.length)) $('#gl-panel').close();
  } catch (er) { msg.className = 'msg bad'; msg.textContent = er.message; }
});

refreshGitlab();
setInterval(refreshGitlab, 60000);
