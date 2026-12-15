// Workflow graph rules and layout (ADR 0031). One plain file, loaded by the browser (window.BTGraph) and by central
// command (require), so both apply exactly the same rules. No dependencies, no DOM.
//
// A step's `after` lists the keys of the steps it waits for ([] = a start step). A missing `after` means "after the
// step before it in the list", so old workflows, old runs and version 1 files are lines without any conversion.
// Send-back lines (rework_to) are not part of the graph.
(function (root) {
  'use strict';
  const GRID = 20;
  const MAX_POS = 4000;
  const MAX_PARALLEL = 4;   // steps working at the same time, at most (owner, 2026-12-14)
  const COL = 270, ROW = 180, MARGIN = 40;   // automatic layout: a column per layer, a row per step in it

  const snap = (v) => Math.max(0, Math.min(MAX_POS, Math.round((Number(v) || 0) / GRID) * GRID));
  const hasPos = (st) => Number.isFinite(st.x) && Number.isFinite(st.y);

  // The steps with `after` filled in (copies; other fields untouched)
  function normalize(steps) {
    return steps.map((st, i) => ({ ...st, after: Array.isArray(st.after) ? st.after.map(String) : (i ? [String(steps[i - 1].key)] : []) }));
  }

  // Keys of the steps after each step
  function nextOf(steps) {
    const m = new Map(steps.map((st) => [st.key, []]));
    for (const st of steps) for (const k of st.after || []) if (m.has(k)) m.get(k).push(st.key);
    return m;
  }

  // Run order (Kahn's algorithm; ties keep list order), or null when there is a loop
  function order(steps) {
    const pos = new Map(steps.map((st, i) => [st.key, i]));
    const need = new Map(steps.map((st) => [st.key, (st.after || []).filter((k) => pos.has(k)).length]));
    const next = nextOf(steps), out = [];
    let ready = steps.filter((st) => !need.get(st.key)).map((st) => st.key);
    while (ready.length) {
      ready.sort((a, b) => pos.get(a) - pos.get(b));
      const k = ready.shift();
      out.push(k);
      for (const n of next.get(k)) { need.set(n, need.get(n) - 1); if (!need.get(n)) ready.push(n); }
    }
    return out.length === steps.length ? out : null;
  }

  function walk(start, edges) {
    const seen = new Set(), todo = [start];
    while (todo.length) for (const k of edges(todo.pop()) || []) if (!seen.has(k)) { seen.add(k); todo.push(k); }
    return seen;
  }
  // Every step after `key` (directly or not) / every step before it
  function descendants(steps, key) { const next = nextOf(steps); return walk(key, (k) => next.get(k)); }
  function ancestors(steps, key) { const by = new Map(steps.map((st) => [st.key, st.after || []])); return walk(key, (k) => by.get(k)); }
  // Would making `to` wait for `from` close a loop? (it would if `from` already comes after `to`, or is `to`)
  function wouldLoop(steps, from, to) { return from === to || descendants(steps, to).has(from); }
  // Steps on any path from `a` to `b`, both included (empty when b isn't after a)
  function between(steps, a, b) {
    if (a === b) return new Set([a]);
    const d = descendants(steps, a), u = ancestors(steps, b);
    if (!d.has(b)) return new Set();
    return new Set([a, b, ...[...d].filter((k) => u.has(k))]);
  }

  // The most steps that could be working at once: the largest set of steps none of which comes after another.
  // Brute force over every subset: at most 8 steps, so 256 sets.
  function width(steps) {
    const keys = steps.map((st) => st.key), n = keys.length;
    const desc = new Map(keys.map((k) => [k, descendants(steps, k)]));
    const related = (a, b) => desc.get(a).has(b) || desc.get(b).has(a);
    let best = [];
    if (n > 16) return { n: 0, keys: [] };
    for (let m = 1; m < (1 << n); m++) {
      const set = keys.filter((_, i) => m & (1 << i));
      if (set.length <= best.length) continue;
      let ok = true;
      for (let i = 0; ok && i < set.length; i++) for (let j = i + 1; ok && j < set.length; j++) if (related(set[i], set[j])) ok = false;
      if (ok) best = set;
    }
    return { n: best.length, keys: best };
  }

  // Automatic layout ("Tidy up"): columns by longest path from a start, rows ordered by the steps before them
  function layout(steps) {
    const keys = order(steps) || steps.map((st) => st.key);
    const by = new Map(steps.map((st) => [st.key, st]));
    const layer = new Map();
    for (const k of keys) layer.set(k, Math.max(0, ...(by.get(k).after || []).filter((p) => layer.has(p)).map((p) => layer.get(p) + 1)));
    const cols = [];
    for (const k of keys) (cols[layer.get(k)] = cols[layer.get(k)] || []).push(k);
    const row = new Map(), pos = {};
    cols.forEach((col, c) => {
      if (c > 0) {   // barycenter of the steps before, so wires cross as little as they can
        const bary = (k) => { const ps = (by.get(k).after || []).filter((p) => row.has(p)); return ps.length ? ps.reduce((s, p) => s + row.get(p), 0) / ps.length : 0; };
        col.sort((a, b) => bary(a) - bary(b));
      }
      const offset = col.length < Math.max(...cols.map((x) => x.length)) ? (Math.max(...cols.map((x) => x.length)) - col.length) / 2 : 0;
      col.forEach((k, r) => { row.set(k, r + offset); pos[k] = { x: snap(MARGIN + c * COL), y: snap(MARGIN + (r + offset) * ROW) }; });
    });
    return pos;
  }

  // Fill in places for steps that have none (all of them laid out together when none has one)
  function place(steps) {
    if (steps.every(hasPos)) return steps;
    const pos = layout(steps), none = !steps.some(hasPos);
    return steps.map((st) => (hasPos(st) && !none ? st : { ...st, ...pos[st.key] }));
  }

  // Problems with the shape, in plain words, keyed by step (null key: the whole workflow). `name(key)` names a step.
  function problems(steps, name = (k) => k) {
    const out = [], keys = new Set(steps.map((st) => st.key));
    for (const st of steps) {
      const seen = new Set();
      for (const k of st.after || []) {
        if (k === st.key) out.push({ key: st.key, text: "it can't come after itself" });
        else if (!keys.has(k)) out.push({ key: st.key, text: `it comes after ${k}, which isn't a step` });
        else if (seen.has(k)) out.push({ key: st.key, text: `it comes after ${name(k)} twice` });
        seen.add(k);
      }
      if (st.kind === 'approval' && !(st.after || []).length) out.push({ key: st.key, text: 'an approval needs a step before it' });
    }
    if (out.length) return out;
    if (!order(steps)) return [{ key: null, text: 'the steps go round in a loop; to repeat work, use "send back" instead' }];
    for (const st of steps) {
      if (!st.rework_to) continue;
      if (!descendants(steps, st.rework_to).has(st.key)) out.push({ key: st.key, text: `work can only be sent back to an earlier step it comes after, not to ${name(st.rework_to)}` });
    }
    const w = width(steps);
    if (w.n > MAX_PARALLEL) out.push({ key: null, text: `${w.n} steps could work at the same time (${w.keys.map(name).join(', ')}); at most ${MAX_PARALLEL}` });
    return out;
  }

  const G = { GRID, MAX_POS, MAX_PARALLEL, snap, hasPos, normalize, nextOf, order, descendants, ancestors, wouldLoop, between, width, layout, place, problems };
  if (typeof module !== 'undefined' && module.exports) module.exports = G; else root.BTGraph = G;
})(typeof window !== 'undefined' ? window : this);
