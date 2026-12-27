// Opt-in backup and restore (#14, dev ADR 0025). Central command builds the backup (format box-turtle-backup v1);
// the host supervisor checks the private repository, scans for secrets and commits it with the backup app.
// Never included: credentials, tasks, runs, messages, events, sessions, workspaces, shared files.
// Workflows carry their triggers' settings (#25, ADR 0030); a restored trigger comes back turned off.
// Restore: preview (validated in a transaction that is rolled back), apply (one transaction), undo the last restore.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FORMAT = 'box-turtle-backup';
// 2: profiles may hold GitLab projects (profile format 4, ADR 0045). Written at the lowest version that holds it
const VERSION = 2;
const READS = [1, 2];
const DAY = 24 * 3600 * 1000;
const RETRY = 3600 * 1000;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;   // profile and turtle ids (as the dashboard's routes accept them)
const WF_RE = /^w-[0-9a-f]{8}$/;
const R = require('./repoid.js');
const README = `# Box Turtle backup

This private repository holds backups of a Box Turtle installation: profiles (with their files), turtles (names
only), workflows (with their triggers' settings), model servers (addresses and models, never their keys) and settings. Each commit is one backup. Box Turtle writes it with its own backup credential (the backup app on GitHub, a
backup token on GitLab); turtles can't reach it.

Not in here: sign-ins, tokens or keys; task and run history; turtles' workspaces; shared files. This is a backup of
what you built in Box Turtle, not of the computer.

To restore: on the dashboard, Connections, Backups (choose this repository or project as the destination), then
Restore. See docs/backup.md in Box Turtle.

Keep this repository private. If it was ever public, treat what it held as seen by others.
`;

class BackupError extends Error {
  constructor(msg, status = 400) { super(msg); this.status = status; }
}

module.exports = function backup({ db, sup, P, q, T, W, TR, M, ev, setting, dataDir }) {
  const UNDO = path.join(dataDir, 'restore-undo.json');
  const meta = (k, d = null) => { const r = q.metaGet.get(k); return r ? r.value : d; };
  const num = (k) => Number(meta(k, 0)) || 0;
  // Where backups go (#159): GitHub (the backup app, as before) or a private GitLab project. One at a time.
  const provider = () => (meta('backup_provider') === 'gitlab' ? 'gitlab' : 'github');
  const where = () => (provider() === 'gitlab' ? 'GitLab project' : 'GitHub repository');
  const json = (o) => Buffer.from(JSON.stringify(o, null, 2) + '\n');
  const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const s = {
    profiles: db.prepare('SELECT * FROM profiles ORDER BY id'),
    turtles: db.prepare('SELECT id, name, profile_id FROM turtles ORDER BY id'),
    workflows: db.prepare('SELECT id, name, description, steps FROM workflows ORDER BY id'),
    turtleGet: db.prepare('SELECT * FROM turtles WHERE id = ?'),
    turtleByName: db.prepare('SELECT id FROM turtles WHERE lower(name) = lower(?)'),
    turtleInsert: db.prepare('INSERT INTO turtles (id, name, profile_id, grp, created) VALUES (?, ?, ?, ?, ?)'),
    turtleUpdate: db.prepare('UPDATE turtles SET name = ?, profile_id = ? WHERE id = ?'),
    turtlesOf: db.prepare('SELECT count(*) AS n FROM turtles WHERE profile_id = ?'),
    wfGet: db.prepare('SELECT * FROM workflows WHERE id = ?'),
    wfByName: db.prepare('SELECT id FROM workflows WHERE lower(name) = lower(?)'),
    wfInsert: db.prepare('INSERT INTO workflows (id, name, description, steps, created, updated) VALUES (?, ?, ?, ?, ?, ?)'),
    wfUpdate: db.prepare('UPDATE workflows SET name = ?, description = ?, steps = ?, updated = ? WHERE id = ?'),
    wfDel: db.prepare('DELETE FROM workflows WHERE id = ?'),
    wfLive: db.prepare(`SELECT count(*) AS n FROM wf_runs WHERE workflow_id = ? AND state IN (${W.LIVE.map(() => '?').join(',')})`),
    anyLive: db.prepare(`SELECT count(*) AS n FROM wf_runs WHERE state IN (${W.LIVE.map(() => '?').join(',')})`),
    anyTask: db.prepare(`SELECT count(*) AS n FROM tasks WHERE state IN (${T.ACTIVE.map(() => '?').join(',')})`),
    profInsert: db.prepare(`INSERT INTO profiles (id, name, description, role, responsibilities, instructions, info_sources,
      agents_md, mem_mb, workspace_gb, model, thinking, tools, github_repos, github_access, kind, example_id, created, updated, model_conn, model_wanted, capabilities)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  };

  // ---------- what a backup holds ----------
  function profileDoc(row) {
    return { ...P.toExport(row, q.filesData.all(row.id)), id: row.id, kind: row.kind === 'example' ? 'example' : 'custom', example_id: row.example_id || null };
  }
  function workflowDoc(w) {
    return { id: w.id, name: w.name, description: w.description || '', steps: JSON.parse(w.steps), triggers: TR.docOf(w.id) };
  }
  async function settingsDoc() {
    const manual = meta('limits_manual') === '1';
    let limits = null;
    if (manual) {
      const l = await sup({ op: 'list' }).catch(() => null);
      if (!l || !l.limits) throw new BackupError("couldn't read the resource limits from the host; try again", 502);
      limits = l.limits;
    }
    return { notify: { enabled: setting('notify_enabled', true), sound: setting('notify_sound', true) }, limits };
  }
  // The files of a backup (path -> Buffer). Deterministic: the same setup gives the same files (no times inside).
  async function build() {
    const files = {};
    for (const row of s.profiles.all()) files[`profiles/${row.id}.json`] = json(profileDoc(row));
    for (const w of s.workflows.all()) files[`workflows/${w.id}.json`] = json(workflowDoc(w));
    files['turtles.json'] = json({ turtles: s.turtles.all() });
    files['settings.json'] = json(await settingsDoc());
    try { files['models.json'] = json(await M.backupDoc()); }   // model servers, the default, turtles' own models (#44)
    catch (e) { throw new BackupError(e.message, 502); }
    files['README.md'] = Buffer.from(README);
    const listed = Object.keys(files).sort();
    const manifest = {
      format: FORMAT, version: s.profiles.all().some(P.hasGitLab) ? 2 : 1,
      counts: { profiles: s.profiles.all().length, turtles: s.turtles.all().length, workflows: s.workflows.all().length },
      files: Object.fromEntries(listed.map((p) => [p, { sha256: sha256(files[p]), size: files[p].length }])),
    };
    files['box-turtle-backup.json'] = json(manifest);
    return { files, hash: sha256(files['box-turtle-backup.json']), counts: manifest.counts };
  }

  // ---------- backing up ----------
  let busy = false;
  async function backupNow(reason = 'manual') {
    if (busy) throw new BackupError('A backup is already being made.', 409);
    if (meta('backup_enabled') !== '1') throw new BackupError('Backups are off. Turn them on in Settings first.', 409);
    busy = true;
    q.metaSet.run('backup_last_try', String(Date.now()));
    try {
      const b = await build();
      if (reason !== 'manual' && b.hash === meta('backup_hash')) {
        q.metaSet.run('backup_last_ok', String(Date.now()));
        return { ok: true, changed: false };
      }
      const n = (k, word) => `${b.counts[k]} ${word}${b.counts[k] === 1 ? '' : 's'}`;
      const msg = `Box Turtle backup: ${n('profiles', 'profile')}, ${n('turtles', 'turtle')}, ${n('workflows', 'workflow')}`;
      const r = await sup({ op: 'backup_push', provider: provider(), message: msg,
        files: Object.fromEntries(Object.entries(b.files).map(([k, v]) => [k, v.toString('base64')])) }, 300000);
      // The host's 30 s spacing (a second click right after a backup) is not a failure: say so, record nothing
      if (!r.ok && r.wait) throw Object.assign(new BackupError('A backup was just made. Try again in half a minute.', 429), { wait: true });
      if (!r.ok) throw new BackupError(r.error || 'the backup failed', 502);
      const hadError = !!meta('backup_error');
      for (const [k, v] of [['backup_last_ok', String(Date.now())], ['backup_hash', b.hash], ['backup_error', ''],
        ['backup_commit', r.commit || ''], ['backup_repo', r.repo || ''], [`backup_repo_${provider()}`, r.repo || '']]) q.metaSet.run(k, v);
      if (r.changed || hadError || reason === 'manual') {
        ev('system', r.changed ? `Backed up to ${R.label(r.repo)} (${msg.replace('Box Turtle backup: ', '')})` : `Backup checked: nothing changed since the last backup in ${R.label(r.repo)}`);
      }
      return { ok: true, changed: !!r.changed, commit: r.commit, repo: r.repo };
    } catch (e) {
      if (e.wait) throw e;
      const first = !meta('backup_error');
      q.metaSet.run('backup_error', String(e.message || e).slice(0, 500));
      // A failure after a success needs you (notified once per streak of failures)
      ev('system', `Backup failed: ${String(e.message || e).slice(0, 300)}`, { level: first ? 'attention' : 'problem', ref: 'backup' });
      throw e instanceof BackupError ? e : new BackupError(String(e.message || e), 502);
    } finally {
      busy = false;
    }
  }

  // Setting up the backup repository is the opt-in (owner, 2026-12-11): once it is ready, automatic backups turn on,
  // unless the owner turned them off (disconnecting the backup app forgets that choice)
  function autoEnable(app) {
    if (app && app.ok && app.state === 'ready' && meta('backup_enabled') == null) setEnabled(true, 'the backup repository is ready');
  }

  // Hourly: back up when enabled, the last success is a day old and something changed; wait an hour after a failure
  async function tick() {
    if (meta('backup_enabled') == null) autoEnable(await sup({ op: 'backup_status', provider: provider() }, 60000).catch(() => null));
    if (meta('backup_enabled') !== '1' || busy) return;
    const now = Date.now();
    if (now - num('backup_last_ok') < DAY || now - num('backup_last_try') < RETRY) return;
    await backupNow('scheduled').catch(() => {});
  }

  function setEnabled(on, why = null) {
    const was = meta('backup_enabled') === '1';
    q.metaSet.run('backup_enabled', on ? '1' : '0');
    if (on && !was) { q.metaSet.run('backup_last_ok', '0'); q.metaSet.run('backup_hash', ''); }
    if (on !== was) ev('system', on ? `Turned on backups to your private ${where()}${why ? ` (${why})` : ''}` : 'Turned off backups (nothing more is uploaded)');
  }
  // The destination's credential was removed (the backup app, or GitLab disconnected): the next destination set up
  // turns backups on again. Only for the provider backups go to now.
  function forgetChoice(prov = 'github') {
    if (prov !== provider()) return;
    db.prepare("DELETE FROM meta WHERE key = 'backup_enabled'").run();   // the backup_repo keys stay: profiles still can't name them
  }

  // Choose where backups go (#159). GitLab: a private project for backups only; the host checks it and makes its own
  // backup token. Switching never moves or deletes backups: those already made stay where they are, and Restore reads
  // only the current destination. Switching away from GitLab revokes its backup token.
  async function setDestination(prov, repo) {
    if (!['github', 'gitlab'].includes(prov)) throw new BackupError('Choose GitHub or GitLab.');
    if (busy) throw new BackupError('A backup is being made. Try again when it has finished.', 409);
    const was = provider();
    let id = null, notes = [];
    if (prov === 'gitlab') {
      const path = String(repo || '').trim().replace(/^gitlab:/, '').replace(/\.git$/, '').replace(/^\/+|\/+$/g, '');
      id = `gitlab:${path}`;
      if (!R.valid(id)) throw new BackupError(`"${path.slice(0, 120)}" isn't a GitLab project path (group/project; groups may be nested).`);
      const user = s.profiles.all().find((p) => (p.github_repos || '').split('\n').some((r) => r.toLowerCase() === id.toLowerCase()));
      if (user) throw new BackupError(`Profile "${user.name}" gives turtles access to ${path}, so it can't hold your backups. Make a project for backups only.`);
      const r = await sup({ op: 'backup_gitlab_set', repo: id }, 120000).catch((e) => ({ ok: false, error: e.message }));
      if (!r.ok) throw new BackupError(r.error || "couldn't set the backup project", r.kind === 'not_connected' ? 409 : 400);
      id = r.backup.repo;
      notes = r.not_revoked || [];
    } else if (was === 'gitlab') {
      const r = await sup({ op: 'backup_gitlab_clear' }, 60000).catch((e) => ({ ok: false, error: e.message }));
      notes = r.ok ? r.not_revoked || [] : [`the GitLab backup token: ${r.error}`];
    }
    q.metaSet.run('backup_provider', prov);
    if (id) q.metaSet.run('backup_repo_gitlab', id);
    const now = prov === 'gitlab' ? id : meta('backup_repo_github') || '';
    if (prov !== was || (id && id !== meta('backup_repo'))) {
      for (const k of ['backup_hash', 'backup_error', 'backup_commit']) q.metaSet.run(k, '');
      q.metaSet.run('backup_last_ok', '0');
      q.metaSet.run('backup_repo', now);
      ev('system', prov === 'gitlab' ? `Backups now go to the private GitLab project ${R.label(id).replace(/^GitLab /, '')}. Earlier backups stay where they are.`
        : 'Backups now go to your private GitHub repository (the backup app). Earlier backups on GitLab stay there.');
    }
    if (notes.length) ev('system', `Couldn't revoke ${notes.join('; ').slice(0, 300)}: revoke it in GitLab`, { level: 'problem' });
    lastApp = null;
    const st = await status();
    return { ...st, not_revoked: notes };
  }

  // cached: the last repository check (null before the first) instead of a new one, which takes GitHub a few seconds;
  // the dashboard shows it at once, then asks again. Only for showing: every backup and restore checks afresh
  let lastApp = null;
  async function status(cached = false) {
    let app = lastApp;
    if (!cached) {
      // The destination asked about, fixed before the wait: if it changes meanwhile (#173), the answer is about the
      // old one, so it is neither kept nor stored, and the new destination is asked about instead
      const asked = provider();
      app = await sup({ op: 'backup_status', provider: asked }, 60000).catch((e) => ({ ok: false, error: String(e.message || e) }));
      if (asked !== provider()) return status();
      lastApp = app;
      if (app.ok && app.state === 'ready' && app.repo) {   // profiles can't name it
        q.metaSet.run('backup_repo', app.repo);
        q.metaSet.run(`backup_repo_${asked}`, app.repo);
      }
      autoEnable(app);
    }
    return {
      provider: provider(), last_gitlab: meta('backup_repo_gitlab') || null, enabled: meta('backup_enabled') === '1', busy, last_ok: num('backup_last_ok') || null, last_try: num('backup_last_try') || null,
      last_commit: meta('backup_commit') || null, last_repo: meta('backup_repo') || null, error: meta('backup_error') || null,
      undo: fs.existsSync(UNDO) ? (() => { try { return JSON.parse(fs.readFileSync(UNDO, 'utf8')).time; } catch { return null; } })() : null,
      app,
    };
  }

  // ---------- reading a backup ----------
  // Validate the files of one version: manifest, checksums, every item (as import does). Returns plain items.
  function parse(files) {
    const get = (p) => { if (!(p in files)) throw new BackupError(`This backup has no ${p}.`); return files[p]; };
    let manifest;
    try { manifest = JSON.parse(get('box-turtle-backup.json').toString('utf8')); } catch (e) { throw e instanceof BackupError ? e : new BackupError('The backup manifest is not valid JSON.'); }
    if (manifest.format !== FORMAT) throw new BackupError(`Not a Box Turtle backup (expected "format": "${FORMAT}").`);
    if (!READS.includes(manifest.version)) throw new BackupError(`Unsupported backup version ${manifest.version} (this Box Turtle reads versions ${READS.join(', ')}).`);
    const listed = manifest.files && typeof manifest.files === 'object' ? manifest.files : {};
    for (const [p, m] of Object.entries(listed)) {
      const data = get(p);
      if (!m || data.length !== m.size || sha256(data) !== m.sha256) throw new BackupError(`${p} doesn't match the backup's manifest (changed or damaged).`);
    }
    for (const p of Object.keys(files)) {
      if (p !== 'box-turtle-backup.json' && !(p in listed)) throw new BackupError(`${p} isn't listed in the backup's manifest.`);
    }
    const doc = (p) => { try { return JSON.parse(files[p].toString('utf8')); } catch { throw new BackupError(`${p} is not valid JSON.`); } };
    const profiles = Object.keys(listed).filter((p) => p.startsWith('profiles/')).map((p) => {
      const d = doc(p);
      if (!ID_RE.test(String(d.id || '')) || `profiles/${d.id}.json` !== p) throw new BackupError(`${p}: bad profile id.`);
      let parsed;
      // A backup's profile file is the profile format plus where it came from (id, kind, example_id)
      const { id: _id, kind: _kind, example_id: _ex, ...file } = d;
      try { parsed = P.parseExport(file); } catch (e) { throw new BackupError(`${p}: ${e.message}`); }
      if (manifest.version < 2 && file.version >= 4) throw new BackupError(`${p}: profile format ${file.version} needs backup version 2.`);
      return { id: d.id, kind: d.kind === 'example' ? 'example' : 'custom', example_id: typeof d.example_id === 'string' ? d.example_id.slice(0, 80) : null, ...parsed };
    });
    const pids = new Set(profiles.map((x) => x.id));
    const tdoc = doc('turtles.json');
    const turtles = (Array.isArray(tdoc.turtles) ? tdoc.turtles : []).map((x, i) => {
      if (!x || !ID_RE.test(String(x.id || '')) || !pids.has(x.profile_id)) throw new BackupError(`turtles.json: turtle ${i + 1} is invalid or its profile isn't in the backup.`);
      const name = String(x.name || '').trim();
      if (!name || name.length > 60) throw new BackupError(`turtles.json: turtle ${i + 1} has a bad name.`);
      return { id: x.id, name, profile_id: x.profile_id };
    });
    const workflows = Object.keys(listed).filter((p) => p.startsWith('workflows/')).map((p) => {
      const d = doc(p);
      if (!WF_RE.test(String(d.id || '')) || `workflows/${d.id}.json` !== p) throw new BackupError(`${p}: bad workflow id.`);
      let triggers;
      try { triggers = TR.parseDoc(d.triggers, p); } catch (e) { throw new BackupError(e.message); }
      return { id: d.id, name: d.name, description: d.description, steps: d.steps, triggers };
    });
    const st = doc('settings.json');
    const notify = st.notify && typeof st.notify === 'object' ? st.notify : {};
    const settings = { notify: { enabled: notify.enabled !== false, sound: notify.sound !== false },
      limits: st.limits && typeof st.limits === 'object' ? st.limits : null };
    let models = null;
    try { models = 'models.json' in listed ? M.parseBackupDoc(doc('models.json'), ID_RE) : null; }
    catch (e) { throw new BackupError(e.message); }
    return { profiles, turtles, workflows, settings, models };
  }

  // ---------- restoring ----------
  const free = (taken, base, max = 60) => {   // a name nobody else has: "Name", "Name (restored)", "Name (restored 2)"
    if (!taken(base)) return base;
    for (let i = 1; ; i++) {
      const suffix = i === 1 ? ' (restored)' : ` (restored ${i})`;
      const n = base.slice(0, max - suffix.length) + suffix;
      if (!taken(n)) return n;
    }
  };
  // Apply items to the database (the caller holds a transaction). Returns what changed, for review or the event.
  function applyItems(it, removeMissing, serversAdded = []) {
    // access: what the restore would give turtles that this computer's profiles don't have now (GitHub access,
    // capabilities). It needs the owner's approval, as it does in the editor and on import (ADR 0034 §5).
    const plan = { profiles: [], turtles: [], workflows: [], servers: [], settings: [], kept: [], removed: [], access: [] };
    const now = Date.now();
    for (const p of it.profiles) {
      const f = p.fields, local = q.profGet.get(p.id);
      const b = f.github_repos.find((r) => R.isBackupRepo(meta, r));
      if (b) {
        throw new BackupError(`Profile "${f.name}" lists ${R.label(b)}, your backup ${R.isGitLab(b) ? 'project' : 'repository'}; turtles can't be given access to it. Restore another version.`);
      }
      const access = { repos: f.github_repos, access: f.github_access };
      const name = free((n) => { const o = q.profByName.get(n); return o && o.id !== p.id; }, f.name);
      const caps = f.capabilities.length ? JSON.stringify(f.capabilities) : null;
      const wider = P.expansion(local || null, f);
      if (wider.any) plan.access.push({ profile: name, repos: wider.added.concat(wider.toWrite), capabilities: wider.caps, text: P.describeExpansion(wider, f.github_access) });
      if (local) {
        const same = JSON.stringify(P.toExport(local, q.filesData.all(p.id))) === JSON.stringify(P.toExport(
          { ...local, name, role: f.role, responsibilities: f.responsibilities, instructions: f.instructions, info_sources: f.info_sources,
            agents_md: f.agents_md, mem_mb: f.mem, workspace_gb: f.workspace_gb, model: f.model, model_conn: f.model_conn, model_wanted: f.model_wanted, thinking: f.thinking, tools: JSON.stringify(f.tools),
            github_repos: f.github_repos.join('\n'), github_access: f.github_access, capabilities: caps }, p.files));
        if (same) { plan.profiles.push({ id: p.id, name, change: 'unchanged', github: access }); continue; }
        q.profUpdate.run(name, f.role, f.role, f.responsibilities, f.instructions, f.info_sources, f.agents_md, f.mem, f.workspace_gb,
          f.model, f.thinking, JSON.stringify(f.tools), f.github_repos.join('\n'), f.github_access, now, f.model_conn, f.model_wanted, caps, p.id);
        q.filesDeleteAll.run(p.id);
        P.stampGitlab(db, p.id);
        plan.profiles.push({ id: p.id, name, change: 'replaced', github: access, was: { github: { repos: P.reposOf(local), access: local.github_access || '' } } });
      } else {
        s.profInsert.run(p.id, name, f.role, f.role, f.responsibilities, f.instructions, f.info_sources, f.agents_md, f.mem, f.workspace_gb,
          f.model, f.thinking, JSON.stringify(f.tools), f.github_repos.join('\n'), f.github_access, p.kind, p.example_id, now, now, f.model_conn, f.model_wanted, caps);
        P.stampGitlab(db, p.id);
        plan.profiles.push({ id: p.id, name, change: 'added', github: access });
      }
      for (const file of p.files) q.fileUpsert.run(p.id, file.name, file.data, file.data.length);
    }
    for (const t of it.turtles) {
      const local = s.turtleGet.get(t.id);
      const name = free((n) => { const o = s.turtleByName.get(n); return o && o.id !== t.id; }, t.name);
      if (local) {
        if (local.name === name && local.profile_id === t.profile_id) { plan.turtles.push({ id: t.id, name, change: 'unchanged' }); continue; }
        s.turtleUpdate.run(name, t.profile_id, t.id);
        plan.turtles.push({ id: t.id, name, change: 'replaced' });
      } else {
        s.turtleInsert.run(t.id, name, t.profile_id, 'g-' + t.id.slice(0, 38), now);
        plan.turtles.push({ id: t.id, name, change: 'added' });
      }
    }
    // Model servers (by name; keys never travel), the default model and turtles' own models (#44). Servers this
    // computer lacks were added on the host before this transaction; in a preview they are listed as to be added.
    M.applyBackup(it.models, plan, it.turtles.map((t) => t.id), serversAdded);
    // Steps compared as Box Turtle reads them (ADR 0031 fills in `after` and places for older rows), keys in any order
    const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
    const sameSteps = (row, steps) => JSON.stringify(canon(W.stepsOf(row))) === JSON.stringify(canon(steps));
    for (const w of it.workflows) {
      const local = s.wfGet.get(w.id);
      const name = free((n) => { const o = s.wfByName.get(n); return o && o.id !== w.id; }, String(w.name || '').trim());
      let clean;
      try { clean = W.check({ name, description: w.description, steps: w.steps }, w.id); } catch (e) { throw new BackupError(`Workflow "${w.name}": ${e.message}`); }
      const steps = JSON.stringify(clean.steps);
      let entry;
      if (local) {
        if (local.name === clean.name && (local.description || '') === clean.description && sameSteps(local, clean.steps)) entry = { id: w.id, name: clean.name, change: 'unchanged' };
        else {
          if (s.wfLive.get(w.id, ...W.LIVE).n) throw new BackupError(`Workflow "${local.name}" has a run in progress.`, 409);
          s.wfUpdate.run(clean.name, clean.description, steps, now, w.id);
          entry = { id: w.id, name: clean.name, change: 'replaced' };
        }
      } else {
        s.wfInsert.run(w.id, clean.name, clean.description, steps, now, now);
        entry = { id: w.id, name: clean.name, change: 'added' };
      }
      // Its triggers (#25): an older backup without them leaves this workflow's triggers as they are
      if (w.triggers) {
        let t;
        try { t = TR.restoreFor(w.id, w.triggers); } catch (e) { throw new BackupError(`Workflow "${clean.name}": ${e.message}`); }
        if (t.added || t.changed || t.removed) {
          entry.triggers = t;
          if (entry.change === 'unchanged') entry.change = 'replaced';
        }
      }
      plan.workflows.push(entry);
    }
    // Not in the backup: kept, unless the owner asked to remove profiles and workflows (never turtles or workspaces)
    const inBackup = { p: new Set(it.profiles.map((x) => x.id)), w: new Set(it.workflows.map((x) => x.id)) };
    for (const w of s.workflows.all().filter((x) => !inBackup.w.has(x.id))) {
      if (removeMissing && !s.wfLive.get(w.id, ...W.LIVE).n && !W.automation().queue.some((r) => r.workflow_id === w.id)) {
        s.wfDel.run(w.id); TR.removeOfWorkflow(w.id); plan.removed.push({ type: 'workflow', name: w.name });
      }
      else plan.kept.push({ type: 'workflow', name: w.name });
    }
    for (const p of s.profiles.all().filter((x) => !inBackup.p.has(x.id))) {
      if (removeMissing && !s.turtlesOf.get(p.id).n) { q.filesDeleteAll.run(p.id); q.profDelete.run(p.id); P.gitlabChanged(); plan.removed.push({ type: 'profile', name: p.name }); }
      else plan.kept.push({ type: 'profile', name: p.name, why: removeMissing ? 'a turtle uses it' : null });
    }
    for (const t of s.turtles.all().filter((x) => !it.turtles.some((y) => y.id === x.id))) plan.kept.push({ type: 'turtle', name: t.name });
    const n = it.settings.notify;
    if (n.enabled !== setting('notify_enabled', true)) { q.metaSet.run('notify_enabled', n.enabled ? '1' : '0'); plan.settings.push(`Notifications ${n.enabled ? 'on' : 'off'}`); }
    if (n.sound !== setting('notify_sound', true)) { q.metaSet.run('notify_sound', n.sound ? '1' : '0'); plan.settings.push(`Notification sound ${n.sound ? 'on' : 'off'}`); }
    if (it.settings.limits) plan.settings.push(`Resource limits set by hand: ${Object.entries(it.settings.limits).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    return plan;
  }

  function inTransaction(fn, keep) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      db.exec(keep ? 'COMMIT' : 'ROLLBACK');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  async function idleOrThrow() {
    const list = await sup({ op: 'list' });
    const running = (list.vms || []).length;
    if (running || s.anyTask.get(...T.ACTIVE).n || s.anyLive.get(...W.LIVE).n) {
      throw new BackupError('Stop all turtles and finish or cancel workflow runs first: restore changes what they use.', 409);
    }
  }

  async function fetchVersion(commit) {
    if (!/^[0-9a-f]{40}$/.test(String(commit || ''))) throw new BackupError('Choose a backup version.');
    const r = await sup({ op: 'backup_fetch', provider: provider(), commit }, 300000);
    if (!r.ok) throw new BackupError(r.error || "couldn't read that backup", 502);
    return { time: r.time, repo: r.repo, files: Object.fromEntries(Object.entries(r.files).map(([k, v]) => [k, Buffer.from(v, 'base64')])) };
  }

  async function versions() {
    const r = await sup({ op: 'backup_versions', provider: provider() }, 120000);
    if (!r.ok) throw new BackupError(r.error || "couldn't list the backups", 502);
    return { repo: r.repo, versions: r.versions };
  }

  async function preview(commit, removeMissing) {
    const v = await fetchVersion(commit);
    const it = parse(v.files);
    return { commit, time: v.time, repo: v.repo, plan: inTransaction(() => applyItems(it, removeMissing === true), false) };
  }

  async function restoreItems(it, removeMissing, label) {
    await idleOrThrow();
    const before = await build();   // what is replaced, kept for Undo last restore
    // Model servers this computer doesn't have: added on the host first, without keys (Undo doesn't remove them)
    let added;
    try { added = await M.restoreServers(it.models); } catch (e) { throw new BackupError(e.message, e.status || 502); }
    const plan = inTransaction(() => applyItems(it, removeMissing === true, added), true);
    fs.writeFileSync(UNDO + '.tmp', JSON.stringify({ time: Date.now(), label,
      files: Object.fromEntries(Object.entries(before.files).map(([k, b]) => [k, b.toString('base64')])) }), { mode: 0o600 });
    fs.renameSync(UNDO + '.tmp', UNDO);
    if (it.settings.limits) {
      const r = await sup({ op: 'set_limits', limits: it.settings.limits }).catch((e) => ({ ok: false, error: e.message }));
      if (r.ok) q.metaSet.run('limits_manual', '1');
      else plan.settings.push(`Resource limits not restored: ${r.error}`);
    }
    const count = (xs, c) => xs.filter((x) => x.change === c).length;
    ev('system', `Restored ${label}: profiles ${count(plan.profiles, 'added')} added, ${count(plan.profiles, 'replaced')} replaced; `
      + `turtles ${count(plan.turtles, 'added')} added; workflows ${count(plan.workflows, 'added')} added, ${count(plan.workflows, 'replaced')} replaced`
      + (plan.servers.some((x) => x.change === 'added') ? `; model servers ${count(plan.servers, 'added')} added` : '')
      + (plan.removed.length ? `; ${plan.removed.length} removed` : '')
      + (plan.access.length ? `; you approved: ${plan.access.map((a) => `${a.text.replace(/^This gives turtles from this profile /, '')} (${a.profile})`).join('; ')}` : '')
      + '. Nothing was started.', { detail: plan });
    return plan;
  }

  // New access in a backup (GitHub access or capabilities this computer's profiles don't have) needs approve === true:
  // otherwise 409 with what it would give, and nothing changes, not even on the host (ADR 0034 §5)
  async function restore(commit, removeMissing, approve) {
    const v = await fetchVersion(commit);
    const it = parse(v.files);
    const check = inTransaction(() => applyItems(it, removeMissing === true), false);
    if (check.access.length && approve !== true) {
      return { status: 409, body: { ok: false, needs_approval: true, access: check.access,
        error: `This backup gives turtles access they don't have now. ${check.access.map((a) => `${a.profile}: ${a.text}`).join(' ')}` } };
    }
    const plan = await restoreItems(it, removeMissing, `the backup of ${v.time || commit.slice(0, 12)} from ${v.repo}`);
    return { status: 200, body: { ok: true, plan } };
  }

  // Put back what the last restore replaced (profiles and workflows it added are removed again if unused)
  async function undo() {
    let d;
    try { d = JSON.parse(fs.readFileSync(UNDO, 'utf8')); } catch { throw new BackupError('There is no restore to undo.', 404); }
    const it = parse(Object.fromEntries(Object.entries(d.files).map(([k, v]) => [k, Buffer.from(v, 'base64')])));
    const plan = await restoreItems(it, true, 'the state from before the last restore');
    fs.rmSync(UNDO, { force: true });
    return { ok: true, plan };
  }

  return { BackupError, build, backupNow, tick, setEnabled, forgetChoice, setDestination, status, versions, preview, restore, undo, parse };
};
module.exports.BackupError = BackupError;
