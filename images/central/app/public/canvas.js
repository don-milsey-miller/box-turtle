// The workflow canvas (ADR 0031): steps as boxes placed freely, wires for "comes after" and dashed send-back lines.
// Plain JS, no build step, no dependencies. It knows nothing about the API: the page gives it steps and is told what
// the person did (selected, moved, connected). Steps are plain objects { key, kind, after[], x, y, rework_to, ... };
// moving a step changes its x/y in place.
//
// Mouse: drag a box to move it; drag empty space to pan; the wheel zooms around the pointer; drag from a box's
// right-hand dot onto another box to connect them; click a wire to select it. Keyboard (on a focused box): arrow keys
// move it (Shift: further), Enter selects it, Delete asks the page to remove it. The page adds the rest.
'use strict';
const GraphView = (() => {
  const NODE_W = 200, PORT_Y = 46, ZMIN = 0.4, ZMAX = 1.5, FIT_MIN = 0.6;   // Fit never goes below a readable size
  const G = window.BTGraph;
  const escH = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let seq = 0;

  function mount(el, opts) {
    const o = { readOnly: false, selectable: false, topInset: 0, label: 'Steps', nodeHtml: () => '', nodeClass: () => '', canConnect: () => null,
      onSelect() {}, onMove() {}, onConnect() {}, onDelete() {}, onMessage() {}, ...opts };
    const id = `gv${++seq}`;
    el.classList.add('gv');
    el.classList.toggle('gv-ro', o.readOnly);
    el.classList.toggle('gv-pick', o.readOnly && o.selectable);
    el.innerHTML = `<div class="gv-world"><svg class="gv-wires" aria-hidden="true"></svg><div class="gv-nodes" role="list" aria-label="${escH(o.label)}"></div></div>
      <div class="gv-zoom" role="group" aria-label="Zoom"><button type="button" class="gv-zout" aria-label="Zoom out">−</button>
        <span class="gv-pct" aria-live="polite">100%</span><button type="button" class="gv-zin" aria-label="Zoom in">+</button>
        <button type="button" class="gv-fit">Fit</button></div>`;
    const world = el.querySelector('.gv-world'), svg = el.querySelector('.gv-wires'), layer = el.querySelector('.gv-nodes');
    let steps = [], sel = null, view = { x: 24, y: 24, z: 1 }, problems = new Map(), fitted = false;
    let armed = null;   // a step whose dot was clicked: the next step clicked comes after it
    const arm = (key) => { armed = key; el.classList.toggle('arming', !!key); render(); o.onMessage(key ? 'Now click the step that comes next. Escape cancels.' : ''); };

    const apply = () => {
      world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.z})`;
      el.style.setProperty('--gv-z', view.z);
      el.querySelector('.gv-pct').textContent = `${Math.round(view.z * 100)}%`;
    };
    const zoomAt = (z, cx, cy) => {
      z = Math.max(ZMIN, Math.min(ZMAX, z));
      view.x = cx - (cx - view.x) * (z / view.z); view.y = cy - (cy - view.y) * (z / view.z); view.z = z; apply();
    };
    const nodeEl = (k) => layer.querySelector(`.gv-node[data-key="${CSS.escape(k)}"]`);
    const sizeOf = (k) => { const n = nodeEl(k); return { w: NODE_W, h: n ? n.offsetHeight : 120 }; };

    function render() {
      layer.innerHTML = steps.map((st, i) => {
        const cls = ['gv-node', st.kind === 'approval' ? 'approval' : '', sel && sel.type === 'node' && sel.key === st.key ? 'selected' : '',
          problems.has(st.key) ? 'invalid' : '', o.nodeClass(st, i)].filter(Boolean).join(' ');
        const body = o.readOnly && !o.selectable ? `<div class="gv-body">${o.nodeHtml(st, i)}</div>`
          : o.readOnly ? `<button type="button" class="gv-body" aria-pressed="${!!(sel && sel.key === st.key)}">${o.nodeHtml(st, i)}</button>`
          : `<button type="button" class="gv-body" aria-pressed="${!!(sel && sel.key === st.key && sel.type === 'node')}"
              aria-describedby="${id}-help">${o.nodeHtml(st, i)}</button>`;
        const ports = o.readOnly ? '' : `<span class="gv-in" aria-hidden="true"></span>
          <span class="gv-out${armed === st.key ? ' armed' : ''}" data-key="${escH(st.key)}" title="Drag onto the next step, or click here and then click the next step" aria-hidden="true"><span></span></span>`;
        return `<div class="${cls}" role="listitem" data-key="${escH(st.key)}" style="left:${st.x}px;top:${st.y}px">${body}${ports}</div>`;
      }).join('') + (o.readOnly ? '' : `<p id="${id}-help" class="sr-only">Arrow keys move the step; Delete removes it; set "Comes after" in the panel to connect it.</p>`);
      if (o.readOnly) spread();
      wires();
    }
    // Read only (a run): boxes show reports and hand-offs, so they are taller than in the editor. Move a box down
    // when it would cover the one above it in the same column (on screen only; nothing is saved).
    function spread() {
      steps = steps.map((st) => ({ ...st }));
      const placed = [];
      for (const st of [...steps].sort((a, b) => a.y - b.y || a.x - b.x)) {
        for (const p of placed) {
          if (Math.abs(p.x - st.x) < NODE_W + 20 && st.y < p.y + sizeOf(p.key).h + 20 && st.y + 20 > p.y) st.y = p.y + sizeOf(p.key).h + 20;
        }
        placed.push(st);
        const n = nodeEl(st.key); if (n) n.style.top = `${st.y}px`;
      }
    }

    // Wires: "after" as solid arrows (output on the right → input on the left); send-back as dashed curves underneath
    function wires(temp = '') {
      const byKey = new Map(steps.map((st) => [st.key, st]));
      const marker = (mid, color) => `<marker id="${mid}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" style="fill: var(${color}); stroke: none"/></marker>`;
      let d = `<defs>${marker(`${id}a`, '--muted')}${marker(`${id}s`, '--accent')}${marker(`${id}b`, '--warn')}</defs>`;
      let maxX = 0, maxY = 0;
      for (const st of steps) {
        const sz = sizeOf(st.key);
        maxX = Math.max(maxX, st.x + sz.w); maxY = Math.max(maxY, st.y + sz.h);
        for (const k of st.after || []) {
          const a = byKey.get(k); if (!a) continue;
          const x1 = a.x + NODE_W + 7, y1 = a.y + PORT_Y, x2 = st.x - 5, y2 = st.y + PORT_Y, dx = Math.max(40, Math.abs(x2 - x1) / 2);
          const on = sel && sel.type === 'edge' && sel.from === k && sel.to === st.key;
          const path = `M${x1} ${y1} C${x1 + dx} ${y1} ${x2 - dx} ${y2} ${x2} ${y2}`;
          d += `<path class="wire${on ? ' selected' : ''}" d="${path}" marker-end="url(#${id}${on ? 's' : 'a'})"/>`;
          if (!o.readOnly) d += `<path class="hit" d="${path}" data-from="${escH(k)}" data-to="${escH(st.key)}"><title>${escH(a.title || k)} → ${escH(st.title || st.key)} (click, then Delete to remove)</title></path>`;
        }
      }
      let level = 0;
      for (const st of steps) {
        const t = st.rework_to && byKey.get(st.rework_to);
        if (!t) continue;
        const s1 = sizeOf(st.key), s2 = sizeOf(t.key);
        const x1 = st.x + NODE_W / 2, y1 = st.y + s1.h + 2, x2 = t.x + NODE_W / 2, y2 = t.y + s2.h + 4;
        const low = Math.max(y1, y2) + 34 + 22 * level++;
        // The words are on the sender's box (a label here would hide behind the boxes in between)
        d += `<path class="back" d="M${x1} ${y1} C${x1} ${low} ${x2} ${low} ${x2} ${y2}" marker-end="url(#${id}b)"><title>${escH(st.title || 'This step')} can send work back to ${escH(t.title || 'an earlier step')}, at most ${escH(st.max_rounds)} rounds</title></path>`;
        maxY = Math.max(maxY, low + 10);
      }
      svg.setAttribute('width', maxX + 400); svg.setAttribute('height', maxY + 200);
      svg.innerHTML = d + temp;
    }

    function fit() {
      if (!steps.length || !el.clientWidth) return;
      const xs = steps.map((st) => st.x), ys = steps.map((st) => st.y);
      const x0 = Math.min(...xs), y0 = Math.min(...ys);
      const x1 = Math.max(...steps.map((st) => st.x + NODE_W)), y1 = Math.max(...steps.map((st) => st.y + sizeOf(st.key).h)) + (steps.some((st) => st.rework_to) ? 70 : 0);
      const pad = 32, z = Math.max(FIT_MIN, Math.min(o.fitMax || 1, (el.clientWidth - 2 * pad) / (x1 - x0), (el.clientHeight - 2 * pad - 40 - o.topInset) / (y1 - y0)));
      const spare = el.clientWidth - (x1 - x0) * z;   // too wide even so: start at the left; the rest is a drag away
      // The monitor (read only) is centred up and down too, so a small flow doesn't sit at the top of an empty canvas
      // (#57). The designer keeps it at the top, under its floating tools (topInset).
      const vspare = el.clientHeight - 40 - o.topInset - (y1 - y0) * z;
      const top = o.readOnly && vspare > 2 * pad ? vspare / 2 : pad;
      view = { z, x: (spare > 2 * pad ? spare / 2 : pad) - x0 * z, y: top + o.topInset - y0 * z };
      apply();
      fitted = true;
    }

    // ----- pointer: pan, move a box, connect -----
    let drag = null, suppressClick = false;
    const local = (e) => { const b = el.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; };
    const toWorld = (p) => ({ x: (p.x - view.x) / view.z, y: (p.y - view.y) / view.z });
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('.gv-zoom')) return;
      const out = !o.readOnly && e.target.closest('.gv-out');
      const node = e.target.closest('.gv-node');
      const p = local(e);
      if (out) { drag = { kind: 'connect', from: out.dataset.key, p }; e.preventDefault(); }
      else if (node && !o.readOnly) {
        if (e.target.closest('a, input, select, textarea')) return;
        const st = steps.find((x) => x.key === node.dataset.key);
        drag = { kind: 'move', key: st.key, st, p, x0: st.x, y0: st.y, moved: false };
      } else if (node && e.target.closest('a, button, input, select, textarea')) return;
      else if (!e.target.closest('.hit')) drag = { kind: 'pan', p, vx: view.x, vy: view.y, moved: false };
      if (drag) drag.pointer = e.pointerId;
    });
    el.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const p = local(e), dx = p.x - drag.p.x, dy = p.y - drag.p.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      // Capture only once it is a drag: capturing on press would send a plain click to the canvas, not the step
      if (!drag.moved) try { el.setPointerCapture(drag.pointer); } catch { /* the pointer is gone */ }
      drag.moved = true;
      if (drag.kind === 'pan') { view.x = drag.vx + dx; view.y = drag.vy + dy; apply(); el.classList.add('panning'); }
      if (drag.kind === 'move') {
        drag.st.x = G.snap(drag.x0 + dx / view.z); drag.st.y = G.snap(drag.y0 + dy / view.z);
        const n = nodeEl(drag.key); n.style.left = `${drag.st.x}px`; n.style.top = `${drag.st.y}px`; n.classList.add('dragging');
        wires();
      }
      if (drag.kind === 'connect') {
        const a = steps.find((x) => x.key === drag.from), w = toWorld(p);
        const x1 = a.x + NODE_W + 7, y1 = a.y + PORT_Y, mx = Math.max(40, Math.abs(w.x - x1) / 2);
        const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('.gv-node');
        const why = over && over.dataset.key !== drag.from ? o.canConnect(drag.from, over.dataset.key) : null;
        drag.to = over ? over.dataset.key : null;
        layer.querySelectorAll('.gv-node.target').forEach((x) => x.classList.remove('target', 'bad'));
        if (over && over.dataset.key !== drag.from) over.classList.add('target', ...(why ? ['bad'] : []));
        wires(`<path class="temp${why ? ' bad' : ''}" d="M${x1} ${y1} C${x1 + mx} ${y1} ${w.x - mx} ${w.y} ${w.x} ${w.y}"/>`);
        o.onMessage(why || '');
      }
    });
    const end = (e) => {
      if (!drag) return;
      const d = drag; drag = null;
      el.classList.remove('panning');
      try { el.releasePointerCapture(e.pointerId); } catch { /* already released */ }
      if (d.kind === 'move' && d.moved) { suppressClick = true; nodeEl(d.key)?.classList.remove('dragging'); o.onMove(d.key, true); }
      if (d.kind === 'connect') {
        layer.querySelectorAll('.gv-node.target').forEach((x) => x.classList.remove('target', 'bad'));
        wires();
        if (d.to && d.to !== d.from && e.type === 'pointerup') { armed = null; el.classList.remove('arming'); o.onConnect(d.from, d.to); }
        else if (!d.moved && e.type === 'pointerup') arm(armed === d.from ? null : d.from);   // a click on the dot: then click the next step
        else o.onMessage('');
      }
      if (d.kind === 'pan' && !d.moved && e.type === 'pointerup' && armed) arm(null);
      else if (d.kind === 'pan' && !d.moved && e.type === 'pointerup' && sel && !o.readOnly) { sel = null; render(); o.onSelect(null); }
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('click', (e) => {
      if (e.target.closest('.gv-zoom')) {
        const r = el.getBoundingClientRect(), c = { x: r.width / 2, y: r.height / 2 };
        if (e.target.closest('.gv-zin')) zoomAt(view.z + 0.1, c.x, c.y);
        if (e.target.closest('.gv-zout')) zoomAt(view.z - 0.1, c.x, c.y);
        if (e.target.closest('.gv-fit')) fit();
        return;
      }
      if (suppressClick) { suppressClick = false; return; }
      const hit = e.target.closest('.hit');
      if (hit) { sel = { type: 'edge', from: hit.dataset.from, to: hit.dataset.to }; render(); o.onSelect(sel); el.focus(); return; }
      if (e.target.closest('.gv-out')) return;
      const body = (!o.readOnly || o.selectable) && e.target.closest('.gv-body');
      if (body && armed) {
        const from = armed, to = body.closest('.gv-node').dataset.key;
        armed = null; el.classList.remove('arming');
        if (to !== from) o.onConnect(from, to); else { render(); o.onMessage(''); }
        return;
      }
      if (body) { const k = body.closest('.gv-node').dataset.key; sel = { type: 'node', key: k }; render(); o.onSelect(sel); nodeEl(k)?.querySelector('.gv-body')?.focus(); }
    });
    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      const p = local(e);
      zoomAt(view.z * (e.deltaY < 0 ? 1.1 : 1 / 1.1), p.x, p.y);
    }, { passive: false });
    // Escape cancels a clicked dot wherever the focus is: clicking the dot doesn't move focus into the canvas (#59).
    // Captured first, so it doesn't also close the step settings.
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && armed && el.isConnected) { e.stopPropagation(); e.preventDefault(); arm(null); }
    }, true);
    el.addEventListener('keydown', (e) => {
      if (o.readOnly) return;
      const body = e.target.closest('.gv-body');
      const key = body ? body.closest('.gv-node').dataset.key : null;
      if ((e.key === 'Delete' || e.key === 'Backspace') && (key || (sel && sel.type === 'edge'))) {
        e.preventDefault();
        o.onDelete(key ? { type: 'node', key } : sel);
        return;
      }
      const mv = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (mv && key) {
        e.preventDefault();
        const st = steps.find((x) => x.key === key), step = e.shiftKey ? 100 : G.GRID;
        st.x = G.snap(st.x + mv[0] * step); st.y = G.snap(st.y + mv[1] * step);
        const n = nodeEl(key); n.style.left = `${st.x}px`; n.style.top = `${st.y}px`;
        wires(); show(key); o.onMove(key, true);
      }
    });
    // Keep a step in view (after a keyboard move, or when it's selected from a list)
    function show(key) {
      const st = steps.find((x) => x.key === key); if (!st) return;
      // When every step fits at this zoom, keep them all in view (else adding a step can push the first one out)
      const sz = sizeOf(key), W = el.clientWidth - 16, H = el.clientHeight - 56;
      const all = { x0: Math.min(...steps.map((s) => s.x)), y0: Math.min(...steps.map((s) => s.y)),
        x1: Math.max(...steps.map((s) => s.x + NODE_W)), y1: Math.max(...steps.map((s) => s.y + sizeOf(s.key).h)) };
      const span = (lo, hi, size, fits) => (fits ? [lo, hi] : [size.lo, size.hi]);
      const [ax, bx] = span(all.x0, all.x1, { lo: st.x, hi: st.x + sz.w }, (all.x1 - all.x0) * view.z <= W);
      const [ay, by] = span(all.y0, all.y1, { lo: st.y, hi: st.y + sz.h }, (all.y1 - all.y0) * view.z <= H);
      const x = ax * view.z + view.x, xe = bx * view.z + view.x, y = ay * view.z + view.y, ye = by * view.z + view.y;
      if (x < 8) view.x += 8 - x; else if (xe > W + 8) view.x -= xe - W - 8;
      if (y < 8 + o.topInset) view.y += 8 + o.topInset - y; else if (ye > H + 8) view.y -= ye - H - 8;
      apply();
    }
    const ro = new ResizeObserver(() => { if (!fitted && el.clientWidth) fit(); });
    ro.observe(el);
    apply();

    return {
      // Draw these steps (selection: { type: 'node', key } or { type: 'edge', from, to }; problems: key → text)
      set(next, selection = sel, probs = new Map()) {
        steps = next; sel = selection; problems = probs;
        render();
        if (!fitted && el.clientWidth) fit();
      },
      wires: () => wires(),
      fit, show,
      refit() { fitted = false; requestAnimationFrame(() => fit()); },
      focus(key) { const b = nodeEl(key)?.querySelector('.gv-body'); if (b) { show(key); b.focus(); } },
      // Where something dragged from outside (the palette, #60) would land: null outside the canvas (or on its zoom
      // buttons); else the point on the canvas and the step under the pointer, if any
      dropAt(cx, cy) {
        const b = el.getBoundingClientRect();
        if (cx < b.left || cx > b.right || cy < b.top || cy > b.bottom) return null;
        const hit = document.elementFromPoint(cx, cy);
        if (hit && hit.closest('.gv-zoom')) return null;
        const node = hit && el.contains(hit) ? hit.closest('.gv-node') : null;
        return { ...toWorld({ x: cx - b.left, y: cy - b.top }), key: node ? node.dataset.key : null };
      },
      // Light up the step a drop would connect to (null: none)
      mark(key) { layer.querySelectorAll('.gv-node.target').forEach((x) => { if (x.dataset.key !== key) x.classList.remove('target'); }); if (key) nodeEl(key)?.classList.add('target'); },
      get selection() { return sel; },
    };
  }
  return { mount, NODE_W };
})();
