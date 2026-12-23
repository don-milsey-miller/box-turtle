// Workflow files: import (with review) and export, format box-turtle-workflow version 4 (#12, dev ADR 0026, 0031, 0034,
// docs/workflow-format.md). Version 1 files still import: they have no `after`, so their steps are a line. A file
// holds a workflow and, optionally, the profiles its steps use, so a person's own coding agent can draft a whole
// proposal. Box Turtle runs no AI for this.
//
// - Strict: every field is known, or the file is refused naming the field. Box Turtle's own rules aren't in the format.
// - Same rules as by hand: profiles go through P.parseProfile, workflows through W.save (a step can only narrow its
//   profile's access), turtles through T.create.
// - Preview runs the whole import in a transaction that is rolled back; apply runs the same code and commits.
// - New GitHub access or capabilities in a file's profiles are only a proposal: nothing is saved until the person
//   approves them. A step's capabilities only narrow its profile's.
'use strict';

const FORMAT = 'box-turtle-workflow';
// 3: a profile's "model" may name a model server (#44); 4: capabilities (ADR 0034); 5: profiles may hold GitLab
// projects (profile format 4, ADR 0045). Written at the lowest version that holds it
const FORMAT_VERSION = 5;
const READS = [1, 2, 3, 4, 5];
const MAX_PROFILES = 8;
const KEY_RE = /^s[0-9]{1,3}$/;
const TOP_KEYS = ['format', 'version', 'workflow', 'profiles'];
const WF_KEYS = ['name', 'description', 'steps'];
const TURTLE_STEP_KEYS = ['key', 'kind', 'profile', 'turtle', 'title', 'instructions', 'repos', 'read_only', 'tools',
  'rework_to', 'max_rounds', 'talk_to'];
const APPROVAL_STEP_KEYS = ['key', 'kind', 'title', 'instructions'];
const V2_STEP_KEYS = ['after', 'x', 'y'];   // ADR 0031: what a step comes after, and its place on the canvas
const V4_STEP_KEYS = ['capabilities'];      // ADR 0034: absent means all of the profile's, [] none

module.exports = function importer({ db, P, q, T, W, E, uniqueName, insertProfile, insertFiles, refuseBackupRepo }) {
  const tt = T.internals.t;
  const wfByName = db.prepare('SELECT id FROM workflows WHERE lower(name) = lower(?)');
  const profByNameRow = db.prepare('SELECT * FROM profiles WHERE lower(name) = lower(?)');
  const bad = (msg) => new P.InputError(msg);
  const lc = (x) => String(x).trim().toLowerCase();

  // ---------- reading a file ----------
  function strings(v, where) {
    if (v == null) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw bad(`${where}: a list of text values.`);
    return v;
  }
  function textOr(v, where) {
    if (v != null && typeof v !== 'string') throw bad(`${where}: text.`);
    return v == null ? '' : v;
  }

  function parse(d) {
    if (!d || typeof d !== 'object' || d.format !== FORMAT) throw bad(`Not a Box Turtle workflow (expected "format": "${FORMAT}").`);
    if (!READS.includes(d.version)) throw bad(`Unsupported workflow version ${d.version} (this Box Turtle reads versions ${READS.join(', ')}).`);
    P.onlyKeys(d, TOP_KEYS, 'Workflow file');
    P.onlyKeys(d.workflow, WF_KEYS, 'Workflow');
    const rawProfiles = d.profiles == null ? [] : d.profiles;
    if (!Array.isArray(rawProfiles)) throw bad('"profiles": a list of profiles.');
    if (rawProfiles.length > MAX_PROFILES) throw bad(`At most ${MAX_PROFILES} profiles in one file.`);
    const profiles = rawProfiles.map((p, i) => P.parseProfile(p, `Profile ${i + 1}`, d.version >= 5 ? 4 : d.version >= 4 ? 3 : d.version >= 3 ? 2 : 1));
    const seen = new Set();
    for (const p of profiles) {
      if (seen.has(lc(p.fields.name))) throw bad(`Two profiles in the file are called "${p.fields.name}".`);
      seen.add(lc(p.fields.name));
    }
    const rawSteps = d.workflow.steps;
    if (!Array.isArray(rawSteps) || !rawSteps.length) throw bad('Workflow: "steps" is a list of at least one step.');
    const keys = new Set();
    const steps = rawSteps.map((x, i) => {
      const n = i + 1, where = `Step ${n}`;
      const kind = x && x.kind != null ? x.kind : 'turtle';
      if (kind !== 'turtle' && kind !== 'approval') throw bad(`${where}: "kind" is "turtle" or "approval".`);
      P.onlyKeys(x, (kind === 'approval' ? APPROVAL_STEP_KEYS : TURTLE_STEP_KEYS).concat(d.version >= 2 ? V2_STEP_KEYS : [],
        d.version >= 4 && kind !== 'approval' ? V4_STEP_KEYS : []), where);
      const key = x.key == null ? `s${n}` : x.key;
      if (typeof key !== 'string' || !KEY_RE.test(key)) throw bad(`${where}: "key" is like s1, s2 (s and up to 3 digits).`);
      if (keys.has(key)) throw bad(`${where}: another step already has the key ${key}.`);
      keys.add(key);
      const common = { key, kind, title: textOr(x.title, `${where} title`), instructions: textOr(x.instructions, `${where} instructions`) };
      if (x.after != null) common.after = strings(x.after, `${where} after`);
      for (const c of ['x', 'y']) {
        if (x[c] == null) continue;
        if (!Number.isFinite(x[c]) || x[c] < 0 || x[c] > 4000) throw bad(`${where}: "${c}" is a number from 0 to 4000.`);
        common[c] = x[c];
      }
      if (kind === 'approval') return common;
      if (typeof x.profile !== 'string' || !x.profile.trim()) throw bad(`${where}: "profile" names the profile this step's turtle uses.`);
      if (x.read_only != null && typeof x.read_only !== 'boolean') throw bad(`${where}: "read_only" is true or false.`);
      if (x.rework_to != null && typeof x.rework_to !== 'string') throw bad(`${where}: "rework_to" is the key of an earlier step.`);
      if (x.max_rounds != null && !Number.isInteger(x.max_rounds)) throw bad(`${where}: "max_rounds" is a whole number.`);
      return { ...common, profile: x.profile.trim(), turtle: textOr(x.turtle, `${where} turtle`).trim(),
        repos: strings(x.repos, `${where} repos`), read_only: x.read_only === true, tools: strings(x.tools, `${where} tools`),
        rework_to: x.rework_to || null, max_rounds: x.max_rounds == null ? undefined : x.max_rounds,
        talk_to: strings(x.talk_to, `${where} talk_to`), ...(x.capabilities != null ? { capabilities: P.checkCaps(x.capabilities, `${where} capabilities`) } : {}) };
    });
    for (const st of steps) for (const k of st.talk_to || []) if (!keys.has(k)) throw bad(`Step ${st.key}: "talk_to" names ${k}, which isn't a step key.`);
    for (const st of steps) for (const k of st.after || []) if (!keys.has(k)) throw bad(`Step ${st.key}: "after" names ${k}, which isn't a step key.`);
    return { name: textOr(d.workflow.name, 'Workflow name').trim(), description: textOr(d.workflow.description, 'Workflow description'), steps, profiles };
  }

  // ---------- applying (inside a transaction) ----------
  // An existing profile with the same name and the same contents is reused; otherwise the file's profile is added.
  function sameProfile(row, fields, files) {
    const have = P.check({ ...row, ...P.settingsOf(row), mem_mb: row.mem_mb, workspace_gb: row.workspace_gb,
      github_repos: P.reposOf(row), github_access: row.github_access, capabilities: P.capsOf(row) });
    const strip = ({ name, ...rest }) => rest;
    if (JSON.stringify(strip(have)) !== JSON.stringify(strip(fields))) return false;
    const f1 = q.filesData.all(row.id).map((f) => `${f.name}:${Buffer.from(f.data).toString('base64')}`).sort();
    const f2 = files.map((f) => `${f.name}:${f.data.toString('base64')}`).sort();
    return JSON.stringify(f1) === JSON.stringify(f2);
  }
  const freeTurtleName = (base) => {
    let n = base.slice(0, 60);
    for (let i = 2; tt.byName.get(n); i++) n = `${base.slice(0, 54)} ${i}`;
    return n;
  };
  const freeWorkflowName = (base) => {
    let n = base.slice(0, 60);
    for (let i = 2; wfByName.get(n); i++) n = `${base.slice(0, 54)} (${i})`;
    return n;
  };

  function apply(f) {
    const plan = { profiles: [], turtles: [], access: [], workflow: null };
    const byFileName = new Map();
    for (const { fields, files } of f.profiles) {
      const from = fields.name;
      const existing = profByNameRow.get(from);
      if (existing && sameProfile(existing, fields, files)) {
        byFileName.set(lc(from), existing.id);
        plan.profiles.push({ name: existing.name, action: 'reuse' });
        continue;
      }
      refuseBackupRepo(fields);
      fields.name = uniqueName(fields.name);
      const id = insertProfile(fields);
      insertFiles(id, files);
      byFileName.set(lc(from), id);
      const e = P.expansion(null, fields);
      if (e.any) plan.access.push({ profile: fields.name, repos: fields.github_repos, access: fields.github_access, capabilities: e.caps, text: P.describeExpansion(e, fields.github_access) });
      plan.profiles.push({ name: fields.name, action: 'create', renamed_from: fields.name !== from ? from : null,
        repos: fields.github_repos, access: fields.github_access, tools: fields.tools, capabilities: fields.capabilities,
        model_missing: (fields.model_wanted ? (() => { const w = JSON.parse(fields.model_wanted); return `${w.id} on ${w.connection}`; })() : null) });   // its model server isn't set up here (#44)
    }
    const usedHere = new Set();
    const steps = f.steps.map((st, i) => {
      if (st.kind === 'approval') return st;
      const pid = byFileName.get(lc(st.profile)) || (profByNameRow.get(st.profile) || {}).id;
      if (!pid) throw bad(`Step ${i + 1}: no profile called "${st.profile}" in the file or in Box Turtle.`);
      let turtleId = null;
      if (st.turtle) {
        const t = tt.byName.get(st.turtle) && tt.get.get(tt.byName.get(st.turtle).id);
        if (t && t.profile_id === pid && !usedHere.has(t.id) && !W.usedBy(t.id).length) turtleId = t.id;
      }
      if (turtleId) plan.turtles.push({ name: tt.get.get(turtleId).name, action: 'reuse' });
      else {
        const prof = q.profGet.get(pid);
        turtleId = T.create(pid, freeTurtleName(st.turtle || prof.name));
        plan.turtles.push({ name: tt.get.get(turtleId).name, profile: prof.name, action: 'create' });
      }
      usedHere.add(turtleId);
      const { profile, turtle, ...rest } = st;
      return { ...rest, turtle_id: turtleId };
    });
    const name = freeWorkflowName(f.name || 'Imported workflow');
    const id = W.save({ name, description: f.description, steps });
    const w = W.get(id);
    plan.workflow = { id, name: w.name, renamed_from: w.name !== f.name ? f.name : null, description: w.description,
      steps: w.steps.map((st) => {
        const after = st.after.map((k) => w.steps.find((x) => x.key === k).n);
        if (st.kind === 'approval') return { n: st.n, kind: 'approval', title: st.title, after };
        const prof = q.profGet.get(tt.get.get(st.turtle_id).profile_id);
        const allowed = P.reposOf(prof), tools = P.settingsOf(prof).tools;
        return { n: st.n, kind: 'turtle', title: st.title, turtle: st.turtle_name, profile: prof.name,
          repos: st.repos.length ? allowed.filter((r) => st.repos.includes(r)) : allowed,
          access: allowed.length ? (st.read_only ? 'read' : prof.github_access || 'write') : '',
          tools: st.tools.length ? tools.filter((t) => st.tools.includes(t)) : tools,
          capabilities: P.intersectCaps(P.capsOf(prof), st.capabilities == null ? null : st.capabilities),
          rework_to: st.rework_to ? w.steps.find((x) => x.key === st.rework_to).n : null, max_rounds: st.max_rounds, after };
      }) };
    return plan;
  }

  function inTransaction(fn, keep) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = E.quietly(fn);
      db.exec(keep(r) ? 'COMMIT' : 'ROLLBACK');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  // What importing the file would do. Nothing is saved.
  function preview(data) {
    const f = parse(data);
    const plan = inTransaction(() => apply(f), () => false);
    delete plan.workflow.id;
    return { ok: true, ...plan, needs_approval: plan.access.length > 0 };
  }

  // Import it. New GitHub access needs approve === true (else 409, nothing saved).
  function importFile(data, approve) {
    const f = parse(data);
    const plan = inTransaction(() => apply(f), (p) => !p.access.length || approve === true);
    if (plan.access.length && approve !== true) {
      return { status: 409, body: { ok: false, needs_approval: true, access: plan.access,
        error: plan.access.map((a) => `${a.profile}: ${a.text}`).join(' ') } };
    }
    const made = plan.profiles.filter((p) => p.action === 'create').map((p) => p.name);
    const turtles = plan.turtles.filter((t) => t.action === 'create').map((t) => t.name);
    E.ev('workflow', `Imported the workflow ${plan.workflow.name}` +
      (made.length ? `; new profiles: ${made.join(', ')}` : '') + (turtles.length ? `; new turtles: ${turtles.join(', ')}` : '') +
      (plan.access.length ? `; you approved: ${plan.access.map((a) => `${a.text.replace(/^This gives turtles from this profile /, '')} (${a.profile})`).join('; ')}` : ''));
    return { status: 200, body: { ok: true, id: plan.workflow.id, name: plan.workflow.name } };
  }

  // ---------- export ----------
  function exportFile(id) {
    const w = W.get(id);
    const profiles = new Map();
    const steps = w.steps.map((st) => {
      const place = { after: st.after, x: st.x, y: st.y };
      if (st.kind === 'approval') return { key: st.key, kind: 'approval', title: st.title, instructions: st.instructions, ...place };
      const tu = tt.get.get(st.turtle_id), prof = q.profGet.get(tu.profile_id);
      if (!profiles.has(prof.id)) profiles.set(prof.id, P.toExport(prof, q.filesData.all(prof.id)).profile);
      return { key: st.key, kind: 'turtle', profile: prof.name, turtle: tu.name, title: st.title, instructions: st.instructions,
        repos: st.repos, read_only: st.read_only, tools: st.tools, rework_to: st.rework_to, max_rounds: st.max_rounds, talk_to: st.talk_to,
        ...(st.capabilities != null ? { capabilities: st.capabilities } : {}), ...place };
    });
    const servers = [...profiles.values()].some((p) => p.model && typeof p.model === 'object');
    const caps = [...profiles.values()].some((p) => p.capabilities) || steps.some((st) => st.capabilities);
    const gitlab = [...profiles.values()].some((p) => p.repositories);
    return { format: FORMAT, version: gitlab ? 5 : caps ? 4 : servers ? 3 : 2, workflow: { name: w.name, description: w.description || '', steps }, profiles: [...profiles.values()] };
  }

  return { parse, preview, importFile, exportFile, FORMAT, FORMAT_VERSION };
};
