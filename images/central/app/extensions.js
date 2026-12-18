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

  // Sign-in (ADR 0036): the host asks each signed-in service's worker for its status (at most once a minute). A service
  // whose provider refused the stored sign-in needs the person once ("Action required"), until it is signed in again.
  const signinSeen = new Map();   // id -> last state seen
  function noteSignin(e) {
    if (!e.signin || !e.enabled) return;
    const was = signinSeen.get(e.id), now = e.signin.state;
    if (now === 'unknown') return;
    signinSeen.set(e.id, now);
    if (now === 'expired' && was !== 'expired') {
      ev('connection', `${e.title} needs you: its sign-in${e.signin.account ? ` (${e.signin.account})` : ''} no longer works. Sign in again on the Connections page.`,
        { level: 'attention', ref: `ext:${e.id}` });
    }
  }
  const needsYou = (eid) => signinSeen.get(eid) === 'expired';

  async function list() {
    const exts = await hostList();
    exts.forEach(noteSignin);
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

  // #94 (ADR 0037 A1): a permission marked no_internet launches its turtles without a network device, so a profile
  // can't also give them GitHub (which needs the internet). The host refuses such a launch too.
  async function checkOffline(caps, repos) {
    if (!(repos || []).length || !caps.some((c) => c.permission)) return;
    let installed;
    try { installed = await hostList(); } catch { return; }
    const cut = caps.map((c) => {
      const e = installed.find((x) => x.id === c.extension);
      const perm = e && (e.permissions || []).find((p) => p.id === c.permission);
      return perm && perm.no_internet ? perm.text : null;
    }).filter(Boolean);
    if (cut.length) {
      throw new P.InputError(`"${cut[0]}" keeps these turtles off the internet, so they can't also use GitHub. Remove the GitHub repositories, or untick it.`);
    }
  }

  // Settings: values go to the host, which keeps them in the extension's credentials folder; secret ones are never
  // kept here or sent back (the host answers only which are set)
  async function setSettings(eid, values) {
    if (!ID_RE.test(eid)) throw new ExtError('No such extension.', 404);
    if (!values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length) throw new ExtError('Nothing to save.');
    const r = await sup({ op: 'ext_config_set', id: eid, values });
    if (!r.ok) throw new ExtError(r.error || "Couldn't save the settings.", /not an installed/.test(r.error || '') ? 404 : 400);
    ev('connection', `You changed the settings of the extension ${eid} (${(r.changed || []).join(', ')}); its worker restarts to use them`);
    return { ok: true, changed: r.changed || [] };
  }
  async function signinStart(eid) {
    if (!ID_RE.test(eid)) throw new ExtError('No such extension.', 404);
    const r = await sup({ op: 'ext_signin_start', id: eid });
    if (!r.ok) throw new ExtError(r.error || "Couldn't start the sign-in.", 409);
    return { ok: true, url: r.url };
  }
  // The browser came back from the provider: the host checks the state it issued and hands the code to that worker
  async function signinFinish(state, code, denied) {
    const r = await sup({ op: 'ext_signin_finish', state, code, denied: !!denied }, 150000).catch((e) => ({ ok: false, error: String(e.message || e) }));
    if (r.ok) {
      signinSeen.set(r.id, 'signed_in');
      ev('connection', `${r.title} is signed in as ${r.account}; its sign-in is stored on this computer only`);
    } else if (r.id) {
      ev('connection', `The sign-in to ${r.title} didn't finish: ${r.error}`, { level: 'problem' });
    }
    return r;
  }
  async function signOut(eid) {
    if (!ID_RE.test(eid)) throw new ExtError('No such extension.', 404);
    const r = await sup({ op: 'ext_sign_out', id: eid }, 90000);
    if (!r.ok) throw new ExtError(r.error || "Couldn't sign out.", 502);
    signinSeen.set(eid, r.state);
    ev('connection', `You signed out of the extension ${eid}; its data is kept on this computer`);
    return { ok: true, state: r.state };
  }

  return { ExtError, list, enabledIds, setEnabled, remove, checkGrants, checkOffline, setSettings, signinStart, signinFinish, signOut, needsYou };
};
