'use strict';
// Installed extensions as the dashboard sees them (ADR 0034 §4, #82). Installing and updating are host commands
// (bt-supervisor.py ext install); central command lists them, enables or disables them, and removes them.
// - Disabling refuses running turtles' next calls at once (the host reads the state on every call) and stops the
//   worker. Automatic runs that need it are skipped at the front of the line (workflows.js).
// - Removing drops the extension's grants from every profile (ADR 0034 §4), and narrows their running turtles.

module.exports = function extensions({ sup, P, q, T, ev = () => {} }) {
  class ExtError extends Error { constructor(m, status = 400) { super(m); this.status = status; } }
  const ID_RE = /^[a-z][a-z0-9-]{1,39}$/;

  async function hostList() {
    const r = await sup({ op: 'ext_list' });
    if (!r.ok) throw new ExtError(r.error || "Couldn't list the extensions.", 502);
    return r.extensions || [];
  }
  // Which profiles grant what of an extension: [{ id, name, grants: [permission or null] }]
  function profilesUsing(eid) {
    return q.profList.all().map((p) => ({ id: p.id, name: p.name, grants: P.capsOf(p).filter((c) => c.extension === eid) }))
      .filter((p) => p.grants.length).map((p) => ({ id: p.id, name: p.name, grants: p.grants.map((c) => c.permission || null) }));
  }

  async function list() {
    const exts = await hostList();
    return exts.map((e) => ({
      ...e,
      turtles: (e.turtles || []).map((x) => T.nameForInstance(x.instance)).filter(Boolean),
      profiles: profilesUsing(e.id),
    }));
  }
  // The ids of enabled extensions, or null when the host can't say
  async function enabledIds() {
    try { return new Set((await hostList()).filter((e) => e.enabled && !e.error).map((e) => e.id)); } catch { return null; }
  }

  async function setEnabled(eid, on) {
    if (!ID_RE.test(eid)) throw new ExtError('No such extension.', 404);
    if (typeof on !== 'boolean') throw new ExtError('enabled: true or false.');
    const r = await sup({ op: 'ext_set', id: eid, enabled: on });
    if (!r.ok) throw new ExtError(r.error || "Couldn't change it.", /not installed/.test(r.error || '') ? 404 : 502);
    ev('connection', on ? `You turned on the extension ${eid}${r.worker ? ` (${r.worker})` : ''}`
      : `You turned off the extension ${eid}: running turtles' next calls to it are refused, and automatic runs that need it are skipped`);
    return { ok: true, enabled: r.enabled, worker: r.worker || null };
  }

  async function remove(eid, forget) {
    if (!ID_RE.test(eid)) throw new ExtError('No such extension.', 404);
    const r = await sup({ op: 'ext_remove', id: eid, forget: forget === true });
    if (!r.ok) throw new ExtError(r.error || "Couldn't remove it.", /not installed/.test(r.error || '') ? 404 : 502);
    // Its grants go from every profile, so reinstalling it later grants nothing until the owner approves again
    const changed = [];
    for (const p of q.profList.all()) {
      const caps = P.capsOf(p);
      const keep = caps.filter((c) => c.extension !== eid);
      if (keep.length === caps.length) continue;
      q.profCaps.run(keep.length ? JSON.stringify(keep) : null, Date.now(), p.id);
      changed.push(p.name);
      const n = await T.narrowRunning(p.id);
      for (const x of n.filter((y) => !y.ok)) ev('profile', `Couldn't narrow a running turtle of ${p.name} at once (${x.error}); stop it to be sure`);
    }
    ev('connection', `You removed the extension ${eid}${r.forgot ? ', and its data and credentials' : ' (its data and credentials are kept on this computer)'}`
      + (changed.length ? `. Its access was taken from ${changed.join(', ')}` : ''));
    return { ok: true, forgot: !!r.forgot, profiles: changed };
  }

  // A profile's grants against what the installed extensions declare: a limit (param) the permission doesn't have, or
  // of the wrong kind, would make every launch fail on the host, so it is refused here. Grants for an extension that
  // isn't installed, or a permission it doesn't declare, are kept (inactive) as they are. Unreachable host: no check.
  const KIND = { string: (v) => typeof v === 'string', integer: Number.isInteger, number: (v) => typeof v === 'number' && Number.isFinite(v),
    boolean: (v) => typeof v === 'boolean', array: Array.isArray, object: (v) => v && typeof v === 'object' && !Array.isArray(v) };
  async function checkGrants(caps) {
    if (!caps.some((c) => c.params)) return;
    let installed;
    try { installed = await hostList(); } catch { return; }
    for (const c of caps) {
      const e = installed.find((x) => x.id === c.extension);
      const perm = e && (e.permissions || []).find((p) => p.id === c.permission);
      if (!perm || !c.params) continue;
      for (const [k, v] of Object.entries(c.params)) {
        const s = (perm.params || {})[k];
        if (!s) throw new P.InputError(`${perm.text}: "${k}" isn't a limit ${e.title || e.id} has (it has ${Object.keys(perm.params || {}).join(', ') || 'none'}).`);
        const ok = KIND[s.type] ? KIND[s.type](v) : true;
        const items = ok && s.type === 'array' && s.items && KIND[s.items.type] ? v.every(KIND[s.items.type]) : true;
        if (!ok || !items) throw new P.InputError(`${perm.text}: "${k}" should be ${s.type === 'array' ? `a list${s.items && s.items.type ? ` of ${s.items.type}s` : ''}` : `a ${s.type}`}.`);
      }
    }
  }

  return { ExtError, list, enabledIds, setEnabled, remove, checkGrants };
};
