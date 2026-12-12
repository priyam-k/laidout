// Whiteboard canvas: rendering and direct manipulation.

import { S, emit, checkpoint, dropCheckpoint, undo, redo, select, setTool } from './store.js';
import {
  Engine, isBox, isGuide, hasBox, roleOf, AXES, createShape, addChild, setAnchor, canSet,
  adjustExpr, deleteShapes, duplicateShapes, frWeight, isNumeric, canonAnchor, isHidden, isLocked, reorder, pasteShapes, isFree, setFree, freeAll, validateName, renameEntity,
} from './model.js';
import { openMenu, showTip, hideTip, MOD, toggleSheet } from './ui.js';
import { parse, print, fmtNum, neg, walk } from './expr.js';
import { simplify, splitBase, cost } from './simplify.js';

let host, svg, editor;
let gesture = null;
let hover = null; // dimension-tool candidates under the cursor
let hoverId = null;
let hoverEq = null; // constraint badge under the cursor
let dimA = null;
let snapViz = [];
let note = null; // short message shown next to the cursor
let preview = null;
let hits = []; // clickable labels from the last draw
let spaceDown = false;
let mouse = { x: 0, y: 0 };

const CH = 6.62; // width of one 11px monospace character
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const X = (x) => x * S.view.z + S.view.x;
const Y = (y) => y * S.view.z + S.view.y;
const toWorld = (sx, sy) => ({ x: (sx - S.view.x) / S.view.z, y: (sy - S.view.y) / S.view.z });
const evPos = (ev) => {
  const r = host.getBoundingClientRect();
  return { x: ev.clientX - r.left, y: ev.clientY - r.top };
};
const nice = (v) => fmtNum(v, 2);
const shapeOf = (id) => S.engine.byId.get(id);

export function initCanvas(el) {
  host = el;
  svg = host.querySelector('svg');
  editor = host.querySelector('.canvas-edit');
  host.addEventListener('pointerdown', onDown);
  host.addEventListener('pointermove', onMove);
  host.addEventListener('pointerup', onUp);
  host.addEventListener('pointercancel', onUp);
  host.addEventListener('dblclick', onDblClick);
  host.addEventListener('wheel', onWheel, { passive: false });
  host.addEventListener('contextmenu', onContextMenu);
  host.addEventListener('pointerleave', hideTip);
  window.addEventListener('keydown', onKey);
  window.addEventListener('keyup', (e) => { if (e.code === 'Space') { spaceDown = false; cursor(); } });
  new ResizeObserver(draw).observe(host);
  editor.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') commitEditor();
    if (e.key === 'Escape') closeEditor();
  });
  editor.addEventListener('blur', () => { if (editor.dataset.open) commitEditor(true); });
  draw();
}

// ---- view -------------------------------------------------------------------

export function zoomBy(f, cx = host.clientWidth / 2, cy = host.clientHeight / 2) {
  const v = S.view;
  const z = Math.min(10, Math.max(0.1, v.z * f));
  const w = toWorld(cx, cy);
  v.z = z;
  v.x = cx - w.x * z;
  v.y = cy - w.y * z;
  emit('view');
}

export function fitView() {
  const E = S.engine;
  let bb = null;
  for (const s of S.doc.shapes) {
    const b = E.box(s);
    if (!b) continue;
    bb = bb ? { x0: Math.min(bb.x0, b.x0), y0: Math.min(bb.y0, b.y0), x1: Math.max(bb.x1, b.x1), y1: Math.max(bb.y1, b.y1) } : { ...b };
  }
  const W = host.clientWidth, H = host.clientHeight;
  // the part of the canvas the open side panels leave visible
  const area = { l: S.hideLeft ? 30 : 294, r: W - (S.hideRight ? 30 : 364), t: 90, b: H - 70 };
  if (area.r - area.l < 160) { area.l = 30; area.r = W - 30; }
  if (!bb) { S.view = { x: area.l + 40, y: area.t + 30, z: 1 }; emit('view'); return; }
  const w = Math.max(1, bb.x1 - bb.x0), h = Math.max(1, bb.y1 - bb.y0);
  const z = Math.min(1.5, Math.max(0.1, Math.min((area.r - area.l - 60) / w, (area.b - area.t - 60) / h)));
  S.view = { z, x: (area.l + area.r) / 2 - (bb.x0 + w / 2) * z, y: (area.t + area.b) / 2 - (bb.y0 + h / 2) * z };
  emit('view');
}

// ---- drawing ----------------------------------------------------------------

const line = (x1, y1, x2, y2, cls) => `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" class="${cls}"/>`;
const text = (x, y, s, cls, anchor = 'start') => `<text x="${x}" y="${y}" class="${cls}" text-anchor="${anchor}">${esc(s)}</text>`;

function pill(cx, cy, label, cls, hit) {
  const w = label.length * CH + 12, h = 18;
  const x = Math.round(cx - w / 2), y = Math.round(cy - h / 2);
  if (hit) hits.push({ ...hit, rect: { x, y, w, h } });
  return `<g class="pill ${cls}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="5"/>${text(x + w / 2, y + 12.5, label, '', 'middle')}</g>`;
}

// A dimension line between world coordinates a and b along `axis`, drawn at
// world coordinate `perp` on the other axis.
function dimLine(axis, a, b, perp, label, cls, ext, hit) {
  const pt = (u, v) => (axis === 'x' ? [X(u), Y(v)] : [X(v), Y(u)]);
  const [x1, y1] = pt(a, perp);
  const [x2, y2] = pt(b, perp);
  const cap = (x, y) => (axis === 'x' ? line(x, y - 4, x, y + 4, 'dim-line') : line(x - 4, y, x + 4, y, 'dim-line'));
  let out = `<g class="dim ${cls}">`;
  if (ext) {
    ext.forEach((from, i) => {
      if (from == null) return;
      const [ex, ey] = pt(i ? b : a, from);
      const [tx, ty] = i ? [x2, y2] : [x1, y1];
      out += line(ex, ey, tx, ty, 'dim-ext');
    });
  }
  out += line(x1, y1, x2, y2, 'dim-line') + cap(x1, y1) + cap(x2, y2) + '</g>';
  const len = Math.abs(axis === 'x' ? x2 - x1 : y2 - y1);
  const lw = label.length * CH + 12;
  let cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
  if (axis === 'x' && len < lw + 10) cy -= 14;
  if (axis === 'y' && len < 26) cx += lw / 2 + 8;
  out += pill(cx, cy, label, cls, hit);
  if (hit) hits.push({ ...hit, line: true, rect: axis === 'x' ? { x: Math.min(x1, x2), y: y1 - 5, w: len, h: 10 } : { x: x1 - 5, y: Math.min(y1, y2), w: 10, h: len } });
  return out;
}

function perpRange(p, axis) {
  // extent of an anchor's owner on the other axis, for extension lines
  if (!p.id) return null;
  const s = shapeOf(p.id);
  const b = s && S.engine.box(s);
  if (!b) return null;
  return axis === 'x' ? [b.y0, b.y1] : [b.x0, b.x1];
}

export function dimGeometry(d) {
  const E = S.engine;
  const a = E.anchorNum(d.a), b = E.anchorNum(d.b);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  const ra = perpRange(d.a, d.axis), rb = perpRange(d.b, d.axis);
  const base = ra ? ra[0] : rb ? rb[0] : 0;
  const perp = base + d.offset;
  const near = (r) => (r ? (Math.abs(perp - r[0]) < Math.abs(perp - r[1]) ? r[0] : r[1]) : null);
  const inside = (r) => r && perp >= r[0] && perp <= r[1];
  return { a, b, perp, base, ext: [inside(ra) ? null : near(ra), inside(rb) ? null : near(rb)] };
}

export function dimLabel(d) {
  const E = S.engine;
  let v;
  try { v = E.val(d, 'value'); } catch { return { text: '?', formula: null, value: NaN }; }
  let formula = null;
  try {
    const ast = flatten(E.def(d, 'value'));
    const simple = simplify(v < 0 ? neg(ast) : ast);
    const f = print(simple);
    if (!isNumeric(f) && cost(simple) <= 7) formula = f;
  } catch { /* fall back to the number */ }
  const n = nice(Math.abs(v));
  return { text: formula && formula.length <= 22 ? `${formula} = ${n}` : n, formula, value: Math.abs(v) };
}

// Substitute references until only variables remain (for display).
function flatten(ast, depth = 0) {
  if (depth > 60) throw new Error('deep');
  const E = S.engine;
  const go = (n) => {
    if (n.t === 'ref' && !n.args) {
      const s = E.byName.get(n.obj);
      const a = s && canonAnchor(s, n.prop);
      if (a) return flatten(E.def(s, a), depth + 1);
    }
    if (n.t === 'bin') return { ...n, a: go(n.a), b: go(n.b) };
    if (n.t === 'neg') return { ...n, a: go(n.a) };
    if (n.args) return { ...n, args: n.args.map(go) };
    return n;
  };
  return go(ast);
}

// Constraint annotations for the selected shape: each pinned anchor drawn as
// an editable dimension.
function annotations(s) {
  const E = S.engine;
  const out = [];
  const over = (k) => E.solution().overridden.has(`${s.id}:${k}`);
  const posAnn = (axis, anchor, src, at, perp) => {
    if (over(anchor) || (isGuide(s) && over('pos'))) return;
    if (isFree(s, isGuide(s) ? 'pos' : anchor)) return; // free: nothing holds it there
    let ast;
    try { ast = parse(src); } catch { return; }
    const sb = splitBase(ast, (n) => {
      const t = E.byName.get(n.obj);
      if (!t || t === s) return false;
      const a = canonAnchor(t, n.prop);
      if (n.args) return a === (axis === 'x' ? 'cellX' : 'cellY');
      if (isGuide(t)) return a === axis;
      const r = roleOf(a);
      return !!r && r.axis === axis && r.role !== 'size';
    });
    if (sb) {
      let from;
      try { from = E.evaluate(sb.base, null); } catch { return; }
      if (!Number.isFinite(from)) return;
      const baseSrc = print(sb.base);
      const sign = at < from ? -1 : 1;
      const off = print(simplify(sign < 0 ? neg(sb.offset) : sb.offset));
      if (Math.abs(at - from) < 0.01 && isNumeric(off)) { out.push({ link: true, axis, at, perp, text: baseSrc }); return; }
      out.push({ axis, a: from, b: at, perp, text: off, value: off, set: (v) => setAnchor(S.doc, shapeOf(s.id), anchor, print(simplify(parse(sign < 0 ? `${baseSrc} - (${v})` : `${baseSrc} + (${v})`)))) });
    } else {
      if (Math.abs(at) < 0.01 && isNumeric(src)) return;
      out.push({ axis, a: 0, b: at, perp, text: src, value: src, set: (v) => setAnchor(S.doc, shapeOf(s.id), anchor, v) });
    }
  };
  if (isGuide(s)) {
    const axis = s.type === 'vguide' ? 'x' : 'y';
    const v = E.num(s, axis);
    if (!Number.isFinite(v)) return out;
    const w = toWorld(axis === 'x' ? 0 : 420, axis === 'x' ? 130 : 0);
    posAnn(axis, axis, s.pos, v, axis === 'x' ? w.y : w.x);
    return out;
  }
  const b = E.box(s);
  if (!b) return out;
  const z = S.view.z;
  const st = s.parent && shapeOf(s.parent);
  for (const axis of ['x', 'y']) {
    const A = AXES[axis];
    const lo = b[A.start], hi = b[A.end];
    const otherLo = axis === 'x' ? b.y0 : b.x0, otherHi = axis === 'x' ? b.y1 : b.x1;
    const mid = (otherLo + otherHi) / 2;
    if (s.type === 'circle') {
      const [k] = Object.keys(s[axis]);
      posAnn(axis, k, s[axis][k], E.num(s, k), mid);
      continue;
    }
    if (st) {
      const main = (st.dir === 'col' ? 'y' : 'x') === axis;
      if (!main && (st.align || 'stretch') === 'stretch') continue;
      const src = main ? s.basis : s.cross;
      out.push({ axis, a: lo, b: hi, perp: otherHi + 18 / z, text: src, value: src, size: true, set: (v) => setAnchor(S.doc, shapeOf(s.id), A.size, v) });
      continue;
    }
    const pinned = s[axis];
    const sizeSrc = over(A.size) ? null : pinned[A.size];
    const sizeText = sizeSrc ?? nice(hi - lo);
    const lw = sizeText.length * CH + 12;
    out.push({ axis, a: lo, b: hi, perp: otherHi + (axis === 'x' ? 18 : 14 + lw / 2) / z, text: sizeText, value: sizeText, size: true, derived: sizeSrc == null, free: sizeSrc != null && isFree(s, A.size), set: (v) => setAnchor(S.doc, shapeOf(s.id), A.size, v) });
    const pos = Object.keys(pinned).filter((k) => roleOf(k).role !== 'size');
    pos.forEach((k, i) => posAnn(axis, k, pinned[k], E.num(s, k), mid + ((i - (pos.length - 1) / 2) * 20) / z));
  }
  if (s.type === 'circle') {
    const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
    out.push({ axis: 'x', a: cx, b: b.x1, perp: cy, text: `r ${over('r') ? nice((b.x1 - b.x0) / 2) : s.r}`, value: s.r, derived: over('r'), free: !over('r') && isFree(s, 'r'), size: true, radius: true, set: (v) => setAnchor(S.doc, shapeOf(s.id), 'r', v) });
  }
  return out;
}

const COLORS = ['slate', 'blue', 'green', 'amber', 'violet', 'rose'];
export { COLORS };

export function draw() {
  if (!svg) return;
  const E = S.engine;
  const W = host.clientWidth, H = host.clientHeight;
  const z = S.view.z;
  hits = [];
  const P = [];

  let step = 20;
  while (step * z < 14) step *= 5;
  host.style.backgroundSize = `${step * z}px ${step * z}px`;
  host.style.backgroundPosition = `${S.view.x}px ${S.view.y}px`;

  // origin
  const ox = Math.round(X(0)) + 0.5, oy = Math.round(Y(0)) + 0.5;
  P.push(line(ox, 0, ox, H, 'axis'), line(0, oy, W, oy, 'axis'), text(ox - 5, oy - 5, '0,0', 'axis-label', 'end'));

  const sel = S.sel;
  const over = []; // drawn above every shape: warnings and grips
  const errored = (s) => E.errors.has(s.id);
  const rectOf = (b) => `x="${X(b.x0)}" y="${Y(b.y0)}" width="${Math.max(0, (b.x1 - b.x0) * z)}" height="${Math.max(0, (b.y1 - b.y0) * z)}"`;

  for (const s of S.doc.shapes) {
    if (s.type === 'dim' || s.type === 'eq' || isHidden(S.doc, s)) continue;
    if (isGuide(s)) {
      const v = E.num(s, s.type === 'vguide' ? 'x' : 'y');
      if (!Number.isFinite(v)) continue;
      const on = sel.has(s.id) ? ' on' : '';
      if (s.type === 'vguide') {
        const x = Math.round(X(v)) + 0.5;
        const tag = s.name + (freeMark(s) ? ' ' + freeMark(s) : '');
        P.push(line(x, 0, x, H, 'guide' + on), `<g class="guide-tag${on}"><rect x="${x + 4}" y="72" width="${tag.length * CH + 10}" height="16" rx="4"/>${text(x + 9, 84, tag, '')}</g>`);
      } else {
        const y = Math.round(Y(v)) + 0.5;
        const lx = S.hideLeft ? 12 : 284;
        const tag = s.name + (freeMark(s) ? ' ' + freeMark(s) : '');
        P.push(line(0, y, W, y, 'guide' + on), `<g class="guide-tag${on}"><rect x="${lx}" y="${y - 20}" width="${tag.length * CH + 10}" height="16" rx="4"/>${text(lx + 5, y - 8, tag, '')}</g>`);
      }
      continue;
    }
    const b = E.box(s);
    if (!b) continue;
    const w = (b.x1 - b.x0) * z, h = (b.y1 - b.y0) * z;
    if (isCollapsed(s)) {
      const rw = E.num(s, 'w'), rh = E.num(s, 'h');
      const why = [rw <= 0 ? `w = ${nice(rw)}` : '', rh <= 0 ? `h = ${nice(rh)}` : ''].filter(Boolean).join(', ');
      over.push(`<rect x="${X(b.x0) - 3}" y="${Y(b.y0) - 3}" width="${w + 6}" height="${h + 6}" rx="3" class="collapsed"/>`, pill(X((b.x0 + b.x1) / 2), Y(b.y0) - 14, `${s.name} collapsed: ${why}`, 'warn-pill'));
    }
    if (s.type === 'frame' && !s.hidden && S.tool === 'select') {
      const vx = sizeVar(s, 'x'), vy = sizeVar(s, 'y');
      if (vx || vy) {
        const gx = X(b.x1), gy = Y(b.y1);
        over.push(`<g class="grip"><title>Drag to change ${[vx?.name, vy?.name].filter(Boolean).join(' and ')}</title><rect x="${gx - 4}" y="${gy - 4}" width="16" height="16" fill="transparent"/><path d="M${gx + 10} ${gy + 1}V${gy + 10}H${gx + 1}M${gx + 6} ${gy + 3}V${gy + 6}H${gx + 3}"/></g>`);
        hits.push({ kind: 'grip', id: s.id, rect: { x: gx - 4, y: gy - 4, w: 16, h: 16 } });
      }
    }
    const fm = freeMark(s);
    if (fm) P.push(`<g class="free-mark"><rect x="${X(b.x1) - fm.length * 11 - 7}" y="${Y(b.y1) + 4}" width="${fm.length * 11 + 7}" height="15" rx="4"/>${text(X(b.x1) - 3, Y(b.y1) + 15.500, fm, '', 'end')}</g>`);
    const hov = hoverId === s.id && !sel.has(s.id) ? ' hover' : '';
    if (s.type === 'circle') {
      P.push(`<ellipse cx="${X((b.x0 + b.x1) / 2)}" cy="${Y((b.y0 + b.y1) / 2)}" rx="${w / 2}" ry="${h / 2}" class="sh fill c-${s.color || 'slate'}${hov}"/>`);
      if (w > s.name.length * 6.2 + 10 && h > 20) P.push(text(X((b.x0 + b.x1) / 2), Y((b.y0 + b.y1) / 2) + 4, s.name, `name c-${s.color || 'slate'}`, 'middle'));
      continue;
    }
    if (s.type === 'text') {
      const fs = E.num(s, 'size');
      const px = (Number.isFinite(fs) && fs > 0 ? fs : 16) * z;
      const ax = s.ax || 'left', ay = s.ay || 'top';
      const tx = ax === 'center' ? X((b.x0 + b.x1) / 2) : ax === 'right' ? X(b.x1) : X(b.x0);
      // approximate the font's ascent so "top" touches the top of the box
      const ty = ay === 'middle' ? Y((b.y0 + b.y1) / 2) + px * 0.35 : ay === 'bottom' ? Y(b.y1) - px * 0.22 : Y(b.y0) + px * 0.92;
      P.push(`<rect ${rectOf(b)} class="sh textbox${hov}"/>`,
        `<text x="${tx}" y="${ty}" class="txt c-${s.color || 'slate'}" style="font-size:${px}px" text-anchor="${ax === 'center' ? 'middle' : ax === 'right' ? 'end' : 'start'}">${esc(s.text ?? '')}</text>`);
      continue;
    }
    if (s.type === 'line') {
      const [p, q] = lineEnds(s, b);
      P.push(`<line x1="${X(p.x)}" y1="${Y(p.y)}" x2="${X(q.x)}" y2="${Y(q.y)}" class="sh ln c-${s.color || 'slate'}${hov}"/>`);
      if (Math.hypot(w, h) > s.name.length * 6.2 + 30) P.push(text(X((p.x + q.x) / 2) + 6, Y((p.y + q.y) / 2) - 6, s.name, `name c-${s.color || 'slate'}`));
      continue;
    }
    if (s.type === 'frame') {
      P.push(`<rect ${rectOf(b)} class="sh frame${hov}"/>`, text(X(b.x0), Y(b.y0) - 7, s.name, 'frame-label'));
      continue;
    }
    if (s.type === 'gbox') {
      P.push(`<rect ${rectOf(b)} class="sh gbox${hov}"/>`, text(X(b.x0) + 5, Y(b.y0) - 6, s.name, 'gbox-label'));
      continue;
    }
    if (s.type === 'stack' || s.type === 'grid') {
      P.push(`<rect ${rectOf(b)} rx="3" class="sh layout${hov}"/>`, text(X(b.x1), Y(b.y0) - 6, s.name, 'layout-label', 'end'));
      if (s.type === 'grid') {
        const cols = Math.min(40, Math.max(0, Math.round(E.num(s, 'cols')))), rows = Math.min(40, Math.max(0, Math.round(E.num(s, 'rows'))));
        const cw = E.num(s, 'cellW'), ch = E.num(s, 'cellH');
        if ([cols, rows, cw, ch].every(Number.isFinite) && cw > 0 && ch > 0) {
          for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
            let cx, cy;
            try { cx = E.evaluate(E.fnDef(s, 'cellX').body, { i }); cy = E.evaluate(E.fnDef(s, 'cellY').body, { j }); } catch { continue; }
            P.push(`<rect x="${X(cx)}" y="${Y(cy)}" width="${cw * z}" height="${ch * z}" rx="2" class="cell"/>`);
            if (cw * z > 34 && ch * z > 22) P.push(text(X(cx) + 5, Y(cy) + 13, `${i},${j}`, 'cell-label'));
          }
        }
      }
      continue;
    }
    P.push(`<rect ${rectOf(b)} rx="3" class="sh fill c-${s.color || 'slate'}${hov}"/>`);
    if (w > s.name.length * 6.2 + 12 && h > 20) P.push(text(X(b.x0) + 6, Y(b.y0) + 15, s.name, `name c-${s.color || 'slate'}`));
  }

  P.push(...over);

  // dimensions
  for (const d of S.doc.shapes) {
    if (d.type !== 'dim' || d.hidden) continue;
    const g = dimGeometry(d);
    if (!g) continue;
    P.push(dimLine(d.axis, g.a, g.b, g.perp, dimLabel(d).text, 'user' + (sel.has(d.id) ? ' on' : ''), g.ext, { kind: 'dim', id: d.id }));
  }

  // constraints: a small badge between the things each one relates
  const taken = new Map();
  for (const c of S.doc.shapes) {
    if (c.type !== 'eq' || c.hidden) continue;
    const boxes = eqShapes(c).filter((s) => !isHidden(S.doc, s)).map((s) => E.box(s)).filter(Boolean);
    if (!boxes.length) continue;
    const mid = (b) => [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
    let [wx, wy] = mid(boxes[0]);
    if (boxes.length > 1) { const [x2, y2] = mid(boxes[1]); wx = (wx + x2) / 2; wy = (wy + y2) / 2; } else { wx = boxes[0].x1; wy = boxes[0].y0; }
    const key = `${Math.round(X(wx) / 12)},${Math.round(Y(wy) / 12)}`;
    const n = taken.get(key) || 0;
    taken.set(key, n + 1);
    const bx = Math.round(X(wx)) - 9 + n * 27, by = Math.round(Y(wy)) - 9;
    const st = E.solution().status.get(c.id)?.state || 'error';
    const bad = st === 'conflict' || st === 'error';
    const on = sel.has(c.id);
    if (on) for (const b of boxes) P.push(`<rect ${rectOf(b)} class="eq-ref"/>`);
    // which direction it constrains, and whether it concerns what is in focus
    const related = eqShapes(c);
    const axes = new Set();
    for (const src of [c.lhs, c.rhs]) { try { walk(parse(src), (n) => { const t = n.t === 'ref' && E.byName.get(n.obj); const a = t && canonAnchor(t, n.prop); const r = a && (isGuide(t) ? { axis: t.type === 'vguide' ? 'x' : 'y' } : roleOf(a)); if (r) axes.add(r.axis); }); } catch { /* invalid */ } }
    const dir = axes.size === 1 ? [...axes][0] : '';
    const quiet = !on && !bad && !related.some((t) => sel.has(t.id) || hoverId === t.id) && hoverEq !== c.id;
    const bw = dir ? 24 : 18;
    P.push(`<g class="eq-badge${bad ? ' bad' : ''}${on ? ' on' : ''}${quiet ? ' quiet' : ''}"><rect x="${bx}" y="${by}" width="${bw}" height="18" rx="5"/>${text(bx + bw / 2, by + 13, bad ? '!' : `=${dir}`, '', 'middle')}</g>`);
    hits.push({ kind: 'eq', id: c.id, rect: { x: bx, y: by, w: bw, h: 18 } });
  }

  // selection
  const selected = [...sel].map(shapeOf).filter(Boolean);
  for (const s of selected) {
    const b = E.box(s);
    if (b && s.type === 'line') { const [p, q] = lineEnds(s, b); P.push(`<line x1="${X(p.x)}" y1="${Y(p.y)}" x2="${X(q.x)}" y2="${Y(q.y)}" class="sel-box"/>`); }
    else if (b) P.push(`<rect ${rectOf(b)} class="sel-box"/>`);
  }
  if (selected.length === 1 && !(gesture && gesture.moved)) {
    const s = selected[0];
    for (const a of annotations(s)) {
      if (a.link) {
        const [px, py] = a.axis === 'x' ? [X(a.at), Y(a.perp)] : [X(a.perp), Y(a.at)];
        P.push(`<circle cx="${px}" cy="${py}" r="3.5" class="link-dot"><title>${esc(a.text)}</title></circle>`);
        continue;
      }
      P.push(dimLine(a.axis, a.a, a.b, a.perp, a.text, 'ann' + (a.derived ? ' derived' : '') + (a.free ? ' free' : ''), null, { kind: 'ann', ann: a }));
    }
    if (!isLocked(S.doc, s)) for (const hnd of handles(s)) P.push(`<rect x="${hnd.x - 4}" y="${hnd.y - 4}" width="8" height="8" rx="2" class="handle"/>`);
  }

  // interaction overlays
  for (const sv of snapViz) {
    const p = sv.axis === 'x' ? Math.round(X(sv.v)) + 0.5 : Math.round(Y(sv.v)) + 0.5;
    P.push(sv.axis === 'x' ? line(p, 0, p, H, 'snap') : line(0, p, W, p, 'snap'));
    if (sv.label) P.push(sv.axis === 'x' ? pill(p, mouse.y - 26, sv.label, 'snap-pill') : pill(mouse.x + 30 + sv.label.length * CH / 2, p, sv.label, 'snap-pill'));
  }
  if (note) P.push(pill(mouse.x, mouse.y + 30, note, 'note-pill'));
  if (preview) {
    const b = preview;
    if (b.type === 'circle') {
      const r = Math.min(b.x1 - b.x0, b.y1 - b.y0) / 2;
      P.push(`<circle cx="${X((b.x0 + b.x1) / 2)}" cy="${Y((b.y0 + b.y1) / 2)}" r="${r * z}" class="preview"/>`);
    } else if (b.type === 'marquee') P.push(`<rect ${rectOf(b)} class="marquee"/>`);
    else if (b.type === 'line') P.push(`<line x1="${X(b.from.x)}" y1="${Y(b.from.y)}" x2="${X(b.to.x)}" y2="${Y(b.to.y)}" class="preview"/>`);
    else P.push(`<rect ${rectOf(b)} rx="3" class="preview"/>`);
    if (b.type !== 'marquee') P.push(pill(X((b.x0 + b.x1) / 2), Y(b.y1) + 16, `${nice(b.x1 - b.x0)} × ${nice(b.y1 - b.y0)}`, 'size-pill'));
  }
  if (S.tool === 'dim') {
    const mark = (c, axis, cls) => {
      if (!c) return;
      const r = c.range || (axis === 'x' ? [toWorld(0, 0).y, toWorld(0, H).y] : [toWorld(0, 0).x, toWorld(W, 0).x]);
      P.push(axis === 'x' ? line(X(c.v), Y(r[0]), X(c.v), Y(r[1]), cls) : line(X(r[0]), Y(c.v), X(r[1]), Y(c.v), cls));
    };
    if (dimA) { mark(dimA.x, 'x', 'pick on'); mark(dimA.y, 'y', 'pick on'); }
    if (hover) {
      const pair = dimA && pickPair(dimA, hover);
      if (pair) {
        const w = toWorld(mouse.x, mouse.y);
        mark(pair.b, pair.axis, 'pick');
        P.push(dimLine(pair.axis, pair.a.v, pair.b.v, pair.axis === 'x' ? w.y : w.x, nice(Math.abs(pair.b.v - pair.a.v)), 'user on', null, null));
      } else if (!dimA) { mark(hover.x, 'x', 'pick'); mark(hover.y, 'y', 'pick'); }
    }
  }
  if ((S.tool === 'vguide' || S.tool === 'hguide') && !gesture) {
    P.push(S.tool === 'vguide' ? line(mouse.x, 0, mouse.x, H, 'guide ghost') : line(0, mouse.y, W, mouse.y, 'guide ghost'));
  }
  svg.innerHTML = P.join('');
}

// ---- hit testing --------------------------------------------------------------

function handles(s) {
  const b = S.engine.box(s);
  if (!b) return [];
  const xs = [X(b.x0), X((b.x0 + b.x1) / 2), X(b.x1)], ys = [Y(b.y0), Y((b.y0 + b.y1) / 2), Y(b.y1)];
  const out = [];
  const add = (hx, hy) => out.push({ hx, hy, x: xs[hx + 1], y: ys[hy + 1] });
  if (s.type === 'circle') {
    add(1, 0); add(0, 1);
    if (s.x.cx && s.y.cy) { add(-1, 0); add(0, -1); }
    return out;
  }
  if (s.parent) {
    if (canSet(S.doc, s, 'w')) add(1, 0);
    if (canSet(S.doc, s, 'h')) add(0, 1);
    return out;
  }
  if (s.type === 'line') { add(-1, s.flip ? 1 : -1); add(1, s.flip ? -1 : 1); return out; }
  for (const hx of [-1, 0, 1]) for (const hy of [-1, 0, 1]) if (hx || hy) add(hx, hy);
  return out;
}

const inRect = (p, r, pad = 0) => p.x >= r.x - pad && p.x <= r.x + r.w + pad && p.y >= r.y - pad && p.y <= r.y + r.h + pad;

// Shapes a constraint mentions.
export function eqShapes(c) {
  const out = [];
  for (const src of [c.lhs, c.rhs]) {
    try { walk(parse(src), (n) => { const s = n.t === 'ref' && S.engine.byName.get(n.obj); if (s && !out.includes(s)) out.push(s); }); } catch { /* invalid */ }
  }
  return out;
}

// Everything under a point, best candidate first: labels, guides, then
// shapes from the front layer to the back, then container interiors.
function hitList(p, withLocked = false) {
  const E = S.engine;
  const z = S.view.z;
  const t = 5 / z;
  const sp = { x: X(p.x), y: Y(p.y) };
  const top = [], mid = [], deep = [];
  const usable = (s) => s && !isHidden(S.doc, s) && (withLocked || !isLocked(S.doc, s));
  for (const h of hits) {
    if ((h.kind !== 'dim' && h.kind !== 'eq') || !inRect(sp, h.rect, 1)) continue;
    const s = shapeOf(h.id);
    if (usable(s) && !top.includes(s)) top.push(s);
  }
  for (let i = S.doc.shapes.length - 1; i >= 0; i--) {
    const s = S.doc.shapes[i];
    if (s.type === 'dim' || s.type === 'eq' || !usable(s)) continue;
    if (s.type === 'vguide') { if (Math.abs(E.num(s, 'x') - p.x) <= t) top.push(s); continue; }
    if (s.type === 'hguide') { if (Math.abs(E.num(s, 'y') - p.y) <= t) top.push(s); continue; }
    const b = E.box(s);
    if (!b) continue;
    const inside = p.x >= b.x0 - t && p.x <= b.x1 + t && p.y >= b.y0 - t && p.y <= b.y1 + t;
    const label = s.type === 'frame' && p.x >= b.x0 && p.x <= b.x0 + (s.name.length * 7) / z && p.y >= b.y0 - 20 / z && p.y <= b.y0;
    if (!inside && !label) continue;
    if (s.type === 'line') { const [a, q] = lineEnds(s, b); if (segDist(p, a, q) <= t * 1.5) mid.push(s); continue; }
    if (s.type === 'circle') {
      const rx = (b.x1 - b.x0) / 2 + t, ry = (b.y1 - b.y0) / 2 + t;
      const dx = p.x - (b.x0 + b.x1) / 2, dy = p.y - (b.y0 + b.y1) / 2;
      if ((dx * dx) / (rx * rx) + (dy * dy) / (ry * ry) > 1) continue;
    }
    const within = p.x > b.x0 + t && p.x < b.x1 - t && p.y > b.y0 + t && p.y < b.y1 - t;
    if (s.type === 'frame') { if (label || !within) mid.push(s); continue; }
    if ((s.type === 'gbox' || s.type === 'stack' || s.type === 'grid') && within) { deep.push({ s, area: (b.x1 - b.x0) * (b.y1 - b.y0) }); continue; }
    mid.push(s);
  }
  deep.sort((a, b) => a.area - b.area);
  return [...top, ...mid, ...deep.map((d) => d.s)];
}
const hitShape = (p) => hitList(p)[0] || null;

// A shape whose width or height has come out zero or negative at the current
// values (lines may be flat; that is what they are).
export function isCollapsed(s) {
  if (!s || s.type === 'line' || s.type === 'dim' || s.type === 'eq' || isGuide(s) || !hasBox(s)) return false;
  const w = S.engine.num(s, 'w'), h = S.engine.num(s, 'h');
  return (Number.isFinite(w) && w <= 0) || (Number.isFinite(h) && h <= 0);
}

// The input variable that is a frame's whole width or height, if any: its
// corner grip scrubs those variables to try other screen sizes.
function sizeVar(s, axis) {
  const src = s[axis]?.[AXES[axis].size];
  const v = typeof src === 'string' && S.doc.vars.find((x) => x.name === src.trim());
  return v && !v.params?.length && isNumeric(v.expr) ? v : null;
}

// End points of a line, given its box.
const lineEnds = (s, b) => (s.flip ? [{ x: b.x0, y: b.y1 }, { x: b.x1, y: b.y0 }] : [{ x: b.x0, y: b.y0 }, { x: b.x1, y: b.y1 }]);
const segDist = (p, a, b) => {
  const vx = b.x - a.x, vy = b.y - a.y, len = vx * vx + vy * vy;
  const t = len ? Math.max(0, Math.min(1, ((p.x - a.x) * vx + (p.y - a.y) * vy) / len)) : 0;
  return Math.hypot(p.x - a.x - t * vx, p.y - a.y - t * vy);
};

// Anchors near a point, one per axis, for the dimension tool.
function anchorsAt(p) {
  const E = S.engine;
  const t = 7 / S.view.z;
  const best = { x: null, y: null };
  const offer = (axis, cand, dist) => {
    if (dist > t) return;
    if (!best[axis] || dist < best[axis].dist) best[axis] = { ...cand, dist };
  };
  offer('x', { id: null, anchor: 'x', v: 0 }, Math.abs(p.x) + t * 0.5);
  offer('y', { id: null, anchor: 'y', v: 0 }, Math.abs(p.y) + t * 0.5);
  for (const s of S.doc.shapes) {
    if (isHidden(S.doc, s)) continue;
    if (s.type === 'vguide') { const v = E.num(s, 'x'); offer('x', { id: s.id, anchor: 'x', v }, Math.abs(p.x - v)); continue; }
    if (s.type === 'hguide') { const v = E.num(s, 'y'); offer('y', { id: s.id, anchor: 'y', v }, Math.abs(p.y - v)); continue; }
    const b = E.box(s);
    if (!b) continue;
    const inY = p.y >= b.y0 - t && p.y <= b.y1 + t, inX = p.x >= b.x0 - t && p.x <= b.x1 + t;
    if (inY) {
      offer('x', { id: s.id, anchor: 'x0', v: b.x0, range: [b.y0, b.y1] }, Math.abs(p.x - b.x0));
      offer('x', { id: s.id, anchor: 'x1', v: b.x1, range: [b.y0, b.y1] }, Math.abs(p.x - b.x1));
      offer('x', { id: s.id, anchor: 'cx', v: (b.x0 + b.x1) / 2, range: [b.y0, b.y1] }, Math.abs(p.x - (b.x0 + b.x1) / 2) + t * 0.4);
    }
    if (inX) {
      offer('y', { id: s.id, anchor: 'y0', v: b.y0, range: [b.x0, b.x1] }, Math.abs(p.y - b.y0));
      offer('y', { id: s.id, anchor: 'y1', v: b.y1, range: [b.x0, b.x1] }, Math.abs(p.y - b.y1));
      offer('y', { id: s.id, anchor: 'cy', v: (b.y0 + b.y1) / 2, range: [b.x0, b.x1] }, Math.abs(p.y - (b.y0 + b.y1) / 2) + t * 0.4);
    }
  }
  return best.x || best.y ? best : null;
}

function pickPair(A, B) {
  let best = null;
  for (const axis of ['x', 'y']) {
    const a = A[axis], b = B[axis];
    if (!a || !b || (a.id === b.id && a.anchor === b.anchor)) continue;
    const len = Math.abs(b.v - a.v);
    if (len < 0.5) continue;
    if (!best || len > best.len) best = { axis, a, b, len };
  }
  return best;
}

// ---- snapping -----------------------------------------------------------------

function snapTargets(exclude) {
  const E = S.engine;
  const out = { x: [{ v: 0, expr: '0', origin: true }], y: [{ v: 0, expr: '0', origin: true }] };
  for (const s of S.doc.shapes) {
    if (exclude.has(s.id) || s.type === 'dim' || s.type === 'eq' || isHidden(S.doc, s)) continue;
    if (s.type === 'vguide') { out.x.push({ v: E.num(s, 'x'), expr: `${s.name}.x`, guide: true }); continue; }
    if (s.type === 'hguide') { out.y.push({ v: E.num(s, 'y'), expr: `${s.name}.y`, guide: true }); continue; }
    const b = E.box(s);
    if (!b) continue;
    out.x.push({ v: b.x0, expr: `${s.name}.x0` }, { v: b.x1, expr: `${s.name}.x1` }, { v: (b.x0 + b.x1) / 2, expr: `${s.name}.cx`, center: true });
    out.y.push({ v: b.y0, expr: `${s.name}.y0` }, { v: b.y1, expr: `${s.name}.y1` }, { v: (b.y0 + b.y1) / 2, expr: `${s.name}.cy`, center: true });
    if (s.type === 'grid') {
      const cols = Math.min(40, Math.round(E.num(s, 'cols'))), rows = Math.min(40, Math.round(E.num(s, 'rows')));
      const cw = E.num(s, 'cellW'), ch = E.num(s, 'cellH');
      try {
        for (let i = 0; i < cols; i++) {
          const v = E.evaluate(E.fnDef(s, 'cellX').body, { i });
          out.x.push({ v, expr: `${s.name}.cellX(${i})`, guide: true }, { v: v + cw, expr: `${s.name}.cellX(${i}) + ${s.name}.cellW`, guide: true });
        }
        for (let j = 0; j < rows; j++) {
          const v = E.evaluate(E.fnDef(s, 'cellY').body, { j });
          out.y.push({ v, expr: `${s.name}.cellY(${j})`, guide: true }, { v: v + ch, expr: `${s.name}.cellY(${j}) + ${s.name}.cellH`, guide: true });
        }
      } catch { /* invalid grid */ }
    }
  }
  for (const axis of ['x', 'y']) out[axis] = out[axis].filter((c) => Number.isFinite(c.v));
  return out;
}

// Best snap for a set of {anchor, v} probes against the candidates of one axis.
function snap(probes, cands) {
  const t = 6 / S.view.z;
  let best = null;
  for (const pr of probes) for (const c of cands) {
    if (!pr.any && !!c.center !== !!pr.center) continue;
    const d = c.v - pr.v;
    const score = Math.abs(d) + (c.guide ? -0.2 : 0) + (c.center || pr.center ? 0.3 : 0) + (c.origin ? 0.1 : 0);
    if (Math.abs(d) <= t && (!best || score < best.score)) best = { d, cand: c, anchor: pr.anchor, score };
  }
  return best;
}

// ---- editing geometry ---------------------------------------------------------

const GEO = ['x', 'y', 'pos', 'r', 'basis', 'cross'];
const restore = (s, base) => { for (const k of GEO) if (k in base) s[k] = typeof base[k] === 'object' ? { ...base[k] } : base[k]; };

// Apply a numeric change to one axis of a shape, starting from `base`.
// mode: 'move' | 'start' | 'end'. Returns false if that axis is driven by
// expressions with no free number to change.
function adjustAxis(s, base, axis, mode, d) {
  if (isGuide(s)) {
    if ((s.type === 'vguide') !== (axis === 'x') || mode !== 'move') return false;
    const v = adjustExpr(base.pos, d);
    if (v == null || !isFree(base, 'pos') || S.engine.solution().overridden.has(`${s.id}:pos`)) return false;
    s.pos = v;
    return true;
  }
  if (s.type === 'dim' || s.type === 'eq') return false;
  if (s.parent) {
    if (mode !== 'end') return false;
    const st = shapeOf(s.parent);
    const main = (st.dir === 'col' ? 'y' : 'x') === axis;
    const key = main ? 'basis' : 'cross';
    if (!canSet(S.doc, s, AXES[axis].size) || (main && frWeight(base.basis) !== null)) return false;
    const v = adjustExpr(base[key], (st.align === 'center' && !main) ? 2 * d : d);
    if (v == null) return false;
    s[key] = v;
    return true;
  }
  const A = AXES[axis];
  const pinned = base[axis];
  const plan = [];
  if (s.type === 'circle') {
    if (mode !== 'move') return false;
    plan.push([Object.keys(pinned)[0], d]);
  } else if (mode === 'move') {
    for (const k in pinned) if (k !== A.size) plan.push([k, d]);
  } else {
    const has = (r) => A[r] in pinned;
    const end = mode === 'end';
    if (has('start') && has('size')) { if (!end) plan.push([A.start, d]); plan.push([A.size, end ? d : -d]); }
    else if (has('start') && has('end')) plan.push([end ? A.end : A.start, d]);
    else if (has('center') && has('size')) plan.push([A.size, end ? 2 * d : -2 * d]);
    else if (has('end') && has('size')) { if (end) plan.push([A.end, d]); plan.push([A.size, end ? d : -d]); }
    else return false;
  }
  const over = S.engine.solution().overridden;
  if (plan.some(([k]) => !isFree(base, k) || over.has(`${s.id}:${k}`))) return false;
  const next = { ...pinned };
  for (const [k, delta] of plan) {
    const v = adjustExpr(pinned[k], delta);
    if (v == null) return false;
    next[k] = v;
  }
  s[axis] = next;
  return true;
}

// Alt-drag: free a shape's position so it can be moved. Its size keeps
// whatever fixes it.
function detach(s) {
  const b = S.engine.box(s);
  if (isGuide(s)) { s.pos = nice(S.engine.num(s, s.type === 'vguide' ? 'x' : 'y')); setFree(s, 'pos', true); return; }
  if (!b || s.parent) return;
  if (s.type === 'circle') {
    for (const k of [...Object.keys(s.x), ...Object.keys(s.y)]) setFree(s, k, false);
    s.x = { cx: nice((b.x0 + b.x1) / 2) };
    s.y = { cy: nice((b.y0 + b.y1) / 2) };
    setFree(s, 'cx', true); setFree(s, 'cy', true);
    return;
  }
  for (const axis of ['x', 'y']) {
    const A = AXES[axis];
    const pins = s[axis];
    if (Object.keys(pins).every((k) => k === A.size || isFree(s, k))) continue;
    const sizeFree = !(A.size in pins) || isFree(s, A.size);
    for (const k in pins) setFree(s, k, false);
    s[axis] = { [A.start]: nice(b[A.start]), [A.size]: pins[A.size] ?? nice(b[A.end] - b[A.start]) };
    setFree(s, A.start, true);
    if (sizeFree) setFree(s, A.size, true);
  }
}

// Which axes of a shape can still move or resize: it has a free value there
// that no constraint has taken over.
export function freeAxes(s) {
  const over = S.engine.solution().overridden;
  const ok = (k) => isFree(s, k) && !over.has(`${s.id}:${k}`);
  if (isGuide(s)) return s.type === 'vguide' ? { x: ok('pos'), y: false } : { x: false, y: ok('pos') };
  if (s.parent || !hasBox(s)) return { x: false, y: false };
  const r = s.type === 'circle' && ok('r');
  return { x: r || Object.keys(s.x).some(ok), y: r || Object.keys(s.y).some(ok) };
}
const freeMark = (s) => { const f = freeAxes(s); return f.x && f.y ? '↔↕' : f.x ? '↔' : f.y ? '↕' : ''; };

// Try a change that may introduce a cycle or an error; undo it if it does.
function tryChange(id, fn) {
  const snap0 = JSON.stringify(S.doc);
  let ok;
  try { ok = fn(); } catch { ok = false; }
  if (ok !== false) {
    const E = new Engine(S.doc);
    const s = E.byId.get(id);
    if (s) { if (hasBox(s)) E.box(s); else if (isGuide(s)) E.num(s, s.type === 'vguide' ? 'x' : 'y'); }
    if (!E.errors.size || [...E.errors.keys()].every((k) => S.engine.errors.has(k))) return true;
  }
  S.doc = JSON.parse(snap0);
  S.engine = new Engine(S.doc);
  return false;
}

// ---- inline editor ------------------------------------------------------------

let editorCommit = null;

function openEditor(rect, value, commit) {
  editorCommit = commit;
  editor.dataset.open = '1';
  editor.value = value;
  editor.classList.remove('bad');
  const w = Math.max(72, value.length * 7.4 + 28);
  editor.style.cssText = `display:block;left:${rect.x + rect.w / 2 - w / 2}px;top:${rect.y + rect.h / 2 - 13}px;width:${w}px`;
  editor.focus();
  editor.select();
}

function closeEditor() {
  delete editor.dataset.open;
  editor.style.display = 'none';
  editorCommit = null;
  draw();
}

function commitEditor(fromBlur = false) {
  const v = editor.value.trim();
  const commit = editorCommit;
  if (!commit) return;
  const err = v ? commit(v) : null;
  if (err && !fromBlur) {
    editor.classList.add('bad');
    editor.title = err;
    return;
  }
  closeEditor();
}

function editAnnotation(h) {
  const a = h.ann;
  const id = [...S.sel][0];
  openEditor(h.rect, a.value, (v) => {
    if (v === a.value && !a.free) return null; // confirming a free value fixes it
    const isFr = shapeOf(id)?.parent && frWeight(v) !== null;
    const err = isFr ? null : S.engine.check(v);
    if (err) return err;
    checkpoint();
    if (!tryChange(id, () => a.set(v))) { dropCheckpoint(); return 'Can’t set this: that direction is already fully fixed, or it would be circular'; }
    emit('doc');
    return null;
  });
}

// Set the distance a dimension measures by pinning its second end to the first.
export function applyDim(id, src) {
  const err = S.engine.check(src);
  if (err) return err;
  const d = shapeOf(id);
  const E = S.engine;
  const va = E.anchorNum(d.a), vb = E.anchorNum(d.b);
  const refOf = (p) => (p.id ? `${shapeOf(p.id).name}.${p.anchor}` : '0');
  const build = (from, sign) => print(simplify(parse(sign > 0 ? `${refOf(from)} + (${src})` : `${refOf(from)} - (${src})`)));
  const attempt = (target, from, sign) => {
    const t = target.id && shapeOf(target.id);
    if (!t || isLocked(S.doc, t) || !canSet(S.doc, t, target.anchor)) return false;
    return tryChange(t.id, () => {
      const tt = S.doc.shapes.find((x) => x.id === t.id);
      if (from.id === target.id) {
        const ra = roleOf(from.anchor), rb = roleOf(target.anchor);
        if (!ra || !rb) return false;
        const roles = new Set([ra.role, rb.role]);
        const sizeSrc = roles.has('center') ? print(simplify(parse(`2*(${src})`))) : src;
        return setAnchor(S.doc, tt, AXES[d.axis].size, sizeSrc);
      }
      return setAnchor(S.doc, tt, target.anchor, build(from, sign), 'size');
    });
  };
  // Which end should move? One this dimension already drives, else one with a
  // free value, else one fixed at a plain number. An end held by another
  // formula is never rewritten, and a locked one never moves.
  const refsOf = (src) => { const out = []; try { walk(parse(src), (n) => { if (n.t === 'ref') out.push(n.obj); }); } catch { /* invalid */ } return out; };
  const freedom = (target, other) => {
    const t = target.id && shapeOf(target.id);
    if (!t || isLocked(S.doc, t) || !canSet(S.doc, t, target.anchor)) return -1;
    const pins = isGuide(t) ? [['pos', t.pos]] : t.parent || !hasBox(t) ? [] : Object.entries(t[d.axis]).filter(([k]) => roleOf(k).role !== 'size');
    const otherName = other.id && shapeOf(other.id)?.name;
    if (otherName && otherName !== t.name && pins.some(([, src]) => refsOf(src).includes(otherName))) return 3;
    const f = freeAxes(t);
    if (d.axis === 'x' ? f.x : f.y) return 2;
    // nothing free: a fixed plain number may be replaced, a formula may not
    const own = pins.find(([k]) => k === (isGuide(t) ? 'pos' : target.anchor));
    return own && isNumeric(own[1]) ? 1 : -1;
  };
  checkpoint();
  const fwd = vb >= va ? 1 : -1;
  const order = [[d.b, d.a, fwd, freedom(d.b, d.a)], [d.a, d.b, -fwd, freedom(d.a, d.b)]].filter((o) => o[3] >= 0).sort((p, q) => q[3] - p[3]);
  if (order.some(([target, from, sign]) => attempt(target, from, sign))) { emit('doc'); return null; }
  dropCheckpoint();
  return 'Nothing here can give: both ends are fixed or locked. Free one of them first (Alt-drag, or the pin button next to a value)';
}

export function editDim(id) {
  const h = hits.find((x) => x.kind === 'dim' && x.id === id && !x.line);
  const d = shapeOf(id);
  if (!h || !d) return;
  const lab = dimLabel(d);
  const cur = lab.formula || nice(lab.value);
  openEditor(h.rect, cur, (v) => (v === cur ? null : applyDim(id, v)));
}

// ---- pointer ------------------------------------------------------------------

const CURSORS = { '-1,-1': 'nwse-resize', '1,1': 'nwse-resize', '1,-1': 'nesw-resize', '-1,1': 'nesw-resize', '0,-1': 'ns-resize', '0,1': 'ns-resize', '-1,0': 'ew-resize', '1,0': 'ew-resize' };

function cursor(c) {
  host.style.cursor = c || (spaceDown ? 'grab' : S.tool === 'select' ? 'default' : 'crosshair');
}

function handleAt(sp) {
  if (S.sel.size !== 1) return null;
  const s = shapeOf([...S.sel][0]);
  if (!s || isLocked(S.doc, s)) return null;
  return handles(s).find((h) => Math.abs(h.x - sp.x) <= 6 && Math.abs(h.y - sp.y) <= 6) || null;
}

function startMove(p) {
  const E = S.engine;
  const ids = [...S.sel];
  const set = new Set(ids);
  const movers = ids.filter((id) => !E.dependsOnAny(id, set));
  gesture = { type: 'move', start: p, ids: movers, bases: new Map(movers.map((id) => [id, structuredClone(shapeOf(id))])), moved: false, snap: {}, locked: {} };
}

function onDown(ev) {
  if (ev.target === editor) return;
  if (editor.dataset.open) commitEditor(true);
  const sp = evPos(ev);
  const p = toWorld(sp.x, sp.y);
  mouse = sp;
  try { host.setPointerCapture(ev.pointerId); } catch { /* synthetic pointer */ }
  if (ev.button === 1 || (spaceDown && ev.button === 0)) {
    gesture = { type: 'pan', sx: sp.x, sy: sp.y, vx: S.view.x, vy: S.view.y };
    cursor('grabbing');
    return;
  }
  if (ev.button !== 0) return;
  const tool = S.tool;
  if (tool === 'select') {
    const lab = hits.find((h) => h.kind === 'ann' && !h.line && inRect(sp, h.rect));
    if (lab) { ev.preventDefault(); editAnnotation(lab); return; }
    const hnd = handleAt(sp);
    const grip = !hnd && hits.find((h) => h.kind === 'grip' && inRect(sp, h.rect));
    if (grip) {
      const f = shapeOf(grip.id);
      const vx = sizeVar(f, 'x'), vy = sizeVar(f, 'y');
      gesture = { type: 'vargrip', start: p, vx: vx && { id: vx.id, base: parseFloat(vx.expr) }, vy: vy && { id: vy.id, base: parseFloat(vy.expr) }, moved: false };
      cursor('nwse-resize');
      return;
    }
    if (hnd) {
      const s = shapeOf([...S.sel][0]);
      gesture = { type: 'resize', start: p, id: s.id, base: structuredClone(s), box: S.engine.box(s), hx: hnd.hx, hy: hnd.hy, moved: false, snap: {} };
      return;
    }
    const list = hitList(p);
    let s = list[0];
    if ((ev.metaKey || ev.ctrlKey) && list.length > 1) {
      // Cmd/Ctrl-click reaches whatever is underneath the current selection
      s = list[(list.findIndex((x) => S.sel.has(x.id)) + 1) % list.length];
      select([s.id]);
    }
    if (!s) {
      if (!ev.shiftKey && S.sel.size) select([]);
      gesture = { type: 'marquee', start: p };
      return;
    }
    if (ev.shiftKey) {
      if (S.sel.has(s.id)) S.sel.delete(s.id); else S.sel.add(s.id);
      emit('sel');
      return;
    }
    if (!S.sel.has(s.id)) select([s.id]);
    if (s.type === 'eq' || isLocked(S.doc, s)) return;
    if (s.type === 'dim') { gesture = { type: 'dimdrag', id: s.id, start: p, offset: s.offset, moved: false }; return; }
    startMove(p);
    return;
  }
  if (tool === 'dim') {
    const c = anchorsAt(p);
    if (!c) { dimA = null; draw(); return; }
    if (!dimA) { dimA = c; draw(); return; }
    const pair = pickPair(dimA, c);
    if (!pair) { dimA = c; draw(); return; }
    checkpoint();
    const ra = perpRange(pair.a, pair.axis), rb = perpRange(pair.b, pair.axis);
    const base = ra ? ra[0] : rb ? rb[0] : 0;
    const strip = (c2) => ({ id: c2.id, anchor: c2.anchor });
    const d = createShape(S.doc, 'dim', { a: strip(pair.a), b: strip(pair.b), axis: pair.axis, offset: Math.round((pair.axis === 'x' ? p.y : p.x) - base) });
    dimA = null; hover = null;
    S.tool = 'select';
    S.sel = new Set([d.id]);
    emit('doc'); emit('tool');
    editDim(d.id);
    return;
  }
  if (tool === 'vguide' || tool === 'hguide') {
    gesture = { type: 'guide', axis: tool === 'vguide' ? 'x' : 'y', targets: snapTargets(new Set()) };
    onMove(ev);
    return;
  }
  // shape creation
  const targets = snapTargets(new Set());
  const loose = ev.metaKey || ev.ctrlKey;
  const sx = loose ? null : snap([{ v: p.x }], targets.x), sy = loose ? null : snap([{ v: p.y }], targets.y);
  gesture = { type: 'create', tool, targets, p0: { x: sx ? sx.cand.v : Math.round(p.x), y: sy ? sy.cand.v : Math.round(p.y) }, s0: { x: sx?.cand, y: sy?.cand }, s1: {}, sp0: sp, moved: false };
}

function onMove(ev) {
  const sp = evPos(ev);
  const p = toWorld(sp.x, sp.y);
  mouse = sp;
  const g = gesture;
  if (!g) {
    if (S.tool === 'dim') { hover = anchorsAt(p); draw(); return; }
    if (S.tool === 'vguide' || S.tool === 'hguide') { draw(); return; }
    if (S.tool === 'select') {
      const hnd = handleAt(sp);
      const lab = hits.find((h) => h.kind === 'ann' && !h.line && inRect(sp, h.rect));
      const s = hnd || lab ? null : hitShape(p);
      cursor(hnd ? CURSORS[`${hnd.hx},${hnd.hy}`] : lab ? 'text' : s ? 'move' : null);
      const id = s ? s.id : null;
      if (id !== hoverId) { hoverId = id; draw(); }
      const badge = hits.find((h) => h.kind === 'eq' && inRect(sp, h.rect, 2));
      const c = badge && shapeOf(badge.id);
      if (c) {
        const st = S.engine.solution().status.get(c.id);
        showTip(`${c.lhs} = ${c.rhs}${st && st.state !== 'ok' ? ` · ${st.msg}` : ''}`, ev.clientX, ev.clientY);
      } else hideTip();
      if ((c?.id || null) !== hoverEq) { hoverEq = c?.id || null; draw(); }
      if (!hnd && !lab && hits.some((h) => h.kind === 'grip' && inRect(sp, h.rect))) cursor('nwse-resize');
    }
    return;
  }
  if (g.type === 'pan') {
    S.view.x = g.vx + sp.x - g.sx;
    S.view.y = g.vy + sp.y - g.sy;
    emit('view');
    return;
  }
  const dx = p.x - g.start?.x, dy = p.y - g.start?.y;
  const far = () => Math.hypot(dx, dy) * S.view.z > 3;

  if (g.type === 'vargrip') {
    if (!g.moved) { if (!far()) return; g.moved = true; checkpoint(); }
    const parts = [];
    for (const [gv, d] of [[g.vx, dx], [g.vy, dy]]) {
      const v = gv && S.doc.vars.find((x) => x.id === gv.id);
      if (!v) continue;
      v.expr = fmtNum(Math.max(1, Math.round(gv.base + d)), 3);
      parts.push(`${v.name} ${v.expr}`);
    }
    note = parts.join(' × ');
    emit('doc');
    return;
  }
  if (g.type === 'move') {
    if (!g.moved) {
      if (!far()) return;
      g.moved = true;
      checkpoint();
      if (ev.altKey) {
        for (const id of g.ids) detach(shapeOf(id));
        S.engine = new Engine(S.doc);
        g.bases = new Map(g.ids.map((id) => [id, structuredClone(shapeOf(id))]));
      }
      const excl = new Set([...S.sel, ...S.engine.dependents(new Set(S.sel))]);
      g.targets = snapTargets(excl);
      const only = g.ids.length === 1 && shapeOf(g.ids[0]);
      g.probe = only && !only.parent ? (isGuide(only) ? { guide: S.engine.num(only, only.type === 'vguide' ? 'x' : 'y') } : S.engine.box(only)) : null;
    }
    let mx = Math.round(dx), my = Math.round(dy);
    g.snap = {};
    if (g.probe && !ev.metaKey && !ev.ctrlKey) {
      const b = g.probe;
      const s = shapeOf(g.ids[0]);
      const probes = (axis) => {
        if (b.guide != null) return (s.type === 'vguide') === (axis === 'x') ? [{ anchor: axis, any: true, v: b.guide + (axis === 'x' ? dx : dy) }] : [];
        const A = AXES[axis], d = axis === 'x' ? dx : dy;
        return [{ anchor: A.start, v: b[A.start] + d }, { anchor: A.end, v: b[A.end] + d }, { anchor: A.center, v: (b[A.start] + b[A.end]) / 2 + d, center: true }];
      };
      const hx = snap(probes('x'), g.targets.x), hy = snap(probes('y'), g.targets.y);
      if (hx) { mx = dx + hx.d; g.snap.x = hx; }
      if (hy) { my = dy + hy.d; g.snap.y = hy; }
    }
    g.locked = {};
    for (const id of g.ids) {
      const s = shapeOf(id), base = g.bases.get(id);
      restore(s, base);
      if (!adjustAxis(s, base, 'x', 'move', mx)) g.locked.x = true;
      if (!adjustAxis(s, base, 'y', 'move', my)) g.locked.y = true;
    }
    note = null;
    if (g.ids.length === 1 && (g.locked.x || g.locked.y)) {
      const s = shapeOf(g.ids[0]);
      const st = s.parent && shapeOf(s.parent);
      const axes = ['x', 'y'].filter((a) => g.locked[a] && !(isGuide(s) && (s.type === 'vguide') !== (a === 'x')));
      if (st) note = `placed by ${st.name}`;
      else if (axes.length) note = S.engine.solution().shapes.has(s.id) ? `${axes.join(' and ')} held by a constraint` : `${axes.join(' and ')} is fixed · Alt-drag to free it`;
    }
    snapViz = ['x', 'y'].filter((a) => g.snap[a] && !(g.ids.length === 1 && g.locked[a])).map((a) => ({ axis: a, v: g.snap[a].cand.v, label: S.attach && !g.snap[a].cand.origin ? `= ${g.snap[a].cand.expr}` : null }));
    emit('doc');
    return;
  }

  if (g.type === 'resize') {
    if (!g.moved) {
      if (!far()) return;
      g.moved = true;
      checkpoint();
      g.targets = snapTargets(new Set([g.id, ...S.engine.dependents(new Set([g.id]))]));
    }
    const s = shapeOf(g.id);
    restore(s, g.base);
    g.snap = {};
    snapViz = [];
    if (s.type === 'circle') {
      const centered = s.x.cx && s.y.cy;
      const d = g.hx ? g.hx * dx : g.hy * dy;
      const v = isFree(g.base, 'r') ? adjustExpr(g.base.r, Math.round(centered ? d : d / 2)) : null;
      if (v != null && (!isNumeric(v) || parseFloat(v) >= 1)) s.r = v;
    } else {
      let crossed = false;
      for (const axis of ['x', 'y']) {
        const hd = axis === 'x' ? g.hx : g.hy;
        if (!hd) continue;
        const A = AXES[axis];
        const edge = hd < 0 ? A.start : A.end;
        let d = axis === 'x' ? dx : dy;
        const hit = ev.metaKey || ev.ctrlKey || s.parent ? null : snap([{ anchor: edge, v: g.box[edge] + d }], g.targets[axis]);
        if (hit) d += hit.d; else d = Math.round(d);
        const size = g.box[A.end] - g.box[A.start];
        const mode = hd < 0 ? 'start' : 'end';
        let ok;
        if (s.type === 'line' && size + (hd < 0 ? -d : d) < 0) {
          // the dragged end passed the other one: close this side, open the other
          const shut = hd < 0 ? size : -size;
          ok = adjustAxis(s, g.base, axis, mode, shut);
          if (ok && adjustAxis(s, structuredClone(s), axis, hd < 0 ? 'end' : 'start', d - shut)) { crossed = !crossed; if (hit) hit.anchor = hd < 0 ? A.end : A.start; }
        } else {
          if (s.type !== 'line' && size + (hd < 0 ? -d : d) < 1) d = hd < 0 ? size - 1 : 1 - size;
          ok = adjustAxis(s, g.base, axis, mode, d);
        }
        if (ok && hit) {
          g.snap[axis] = hit;
          snapViz.push({ axis, v: hit.cand.v, label: S.attach && !hit.cand.origin ? `= ${hit.cand.expr}` : null });
        }
      }
      if (s.type === 'line') { if (crossed !== !!g.base.flip) s.flip = true; else delete s.flip; }
    }
    emit('doc');
    return;
  }

  if (g.type === 'dimdrag') {
    const d = shapeOf(g.id);
    if (!g.moved) { if (!far()) return; g.moved = true; checkpoint(); }
    d.offset = Math.round(g.offset + (d.axis === 'x' ? dy : dx));
    emit('doc');
    return;
  }

  if (g.type === 'marquee') {
    preview = { type: 'marquee', x0: Math.min(g.start.x, p.x), y0: Math.min(g.start.y, p.y), x1: Math.max(g.start.x, p.x), y1: Math.max(g.start.y, p.y) };
    draw();
    return;
  }

  if (g.type === 'guide') {
    const raw = g.axis === 'x' ? p.x : p.y;
    const hit = snap([{ v: raw, any: true }], g.targets[g.axis]);
    g.v = hit ? hit.cand.v : Math.round(raw);
    g.hit = hit;
    snapViz = hit ? [{ axis: g.axis, v: g.v, label: S.attach && !hit.cand.origin ? `= ${hit.cand.expr}` : null }] : [];
    if (g.axis === 'x') mouse = { x: X(g.v), y: sp.y }; else mouse = { x: sp.x, y: Y(g.v) };
    draw();
    return;
  }

  if (g.type === 'create') {
    if (Math.hypot(sp.x - g.sp0.x, sp.y - g.sp0.y) > 4) g.moved = true;
    const free = ev.metaKey || ev.ctrlKey;
    const sx = free ? null : snap([{ v: p.x }], g.targets.x), sy = free ? null : snap([{ v: p.y }], g.targets.y);
    g.s1 = { x: sx?.cand, y: sy?.cand };
    g.p1 = { x: sx ? sx.cand.v : Math.round(p.x), y: sy ? sy.cand.v : Math.round(p.y) };
    if (g.tool === 'line' && ev.shiftKey) {
      // keep it horizontal or vertical: the other end takes the start's position
      const flat = Math.abs(p.x - g.p0.x) >= Math.abs(p.y - g.p0.y) ? 'y' : 'x';
      g.p1[flat] = g.p0[flat];
      g.s1[flat] = g.s0[flat];
    }
    const sxv = g.tool === 'line' && ev.shiftKey && g.p1.x === g.p0.x ? null : sx, syv = g.tool === 'line' && ev.shiftKey && g.p1.y === g.p0.y ? null : sy;
    snapViz = [];
    const tag = (c) => (S.attach && !c.origin && g.tool !== 'circle' ? `= ${c.expr}` : null);
    if (sxv) snapViz.push({ axis: 'x', v: sxv.cand.v, label: tag(sxv.cand) });
    if (syv) snapViz.push({ axis: 'y', v: syv.cand.v, label: tag(syv.cand) });
    if (g.moved) preview = { type: g.tool, from: g.p0, to: g.p1, x0: Math.min(g.p0.x, g.p1.x), y0: Math.min(g.p0.y, g.p1.y), x1: Math.max(g.p0.x, g.p1.x), y1: Math.max(g.p0.y, g.p1.y) };
    draw();
  }
}

function attachAfter(g, id, keep) {
  if (!S.attach) return;
  for (const axis of ['x', 'y']) {
    const hit = g.snap[axis];
    if (!hit || hit.cand.origin || g.locked?.[axis]) continue;
    tryChange(id, () => setAnchor(S.doc, S.doc.shapes.find((x) => x.id === id), hit.anchor, hit.cand.expr, keep));
  }
}

function onUp(ev) {
  const g = gesture;
  gesture = null;
  note = null;
  snapViz = [];
  preview = null;
  cursor();
  if (!g) return;
  const sp = evPos(ev);
  const p = toWorld(sp.x, sp.y);

  if (g.type === 'vargrip') { emit('doc'); return; }
  if (g.type === 'move' && g.moved) {
    if (g.ids.length === 1 && g.probe) attachAfter(g, g.ids[0], 'size');
    emit('doc');
    return;
  }
  if (g.type === 'resize' && g.moved) {
    const s = shapeOf(g.id);
    if (s && isBox(s) && !s.parent) attachAfter(g, g.id, 'opposite');
    emit('doc');
    return;
  }
  if (g.type === 'marquee') {
    const b = { x0: Math.min(g.start.x, p.x), y0: Math.min(g.start.y, p.y), x1: Math.max(g.start.x, p.x), y1: Math.max(g.start.y, p.y) };
    if ((b.x1 - b.x0) * S.view.z > 3 || (b.y1 - b.y0) * S.view.z > 3) {
      const ids = S.doc.shapes.filter((s) => { const sb = !isHidden(S.doc, s) && !isLocked(S.doc, s) && S.engine.box(s); return sb && sb.x0 >= b.x0 && sb.x1 <= b.x1 && sb.y0 >= b.y0 && sb.y1 <= b.y1; }).map((s) => s.id);
      select(ids, ev.shiftKey);
    } else draw();
    return;
  }
  if (g.type === 'guide') {
    if (g.v == null) return;
    checkpoint();
    const s = createShape(S.doc, g.axis === 'x' ? 'vguide' : 'hguide', { pos: g.v });
    if (g.hit && S.attach && !g.hit.cand.origin) s.pos = g.hit.cand.expr;
    S.sel = new Set([s.id]);
    S.tool = 'select';
    emit('doc'); emit('tool');
    return;
  }
  if (g.type === 'create') {
    checkpoint();
    const def = { rect: [120, 80], line: [120, 0], text: [80, 22], circle: [80, 80], frame: [360, 240], gbox: [200, 120], stack: [300, 72], grid: [300, 200] }[g.tool];
    const p1 = g.moved && g.p1 ? g.p1 : { x: g.p0.x + def[0], y: g.p0.y + def[1] };
    const b = { x0: Math.min(g.p0.x, p1.x), y0: Math.min(g.p0.y, p1.y), x1: Math.max(g.p0.x, p1.x), y1: Math.max(g.p0.y, p1.y) };
    if (g.tool === 'line') {
      if (b.x1 - b.x0 < 2 && b.y1 - b.y0 < 2) b.x1 = b.x0 + def[0];
      b.flip = (p1.x - g.p0.x) * (p1.y - g.p0.y) < 0;
    } else {
      if (b.x1 - b.x0 < 2) b.x1 = b.x0 + def[0];
      if (b.y1 - b.y0 < 2) b.y1 = b.y0 + def[1];
    }
    const s = createShape(S.doc, g.tool, b);
    if (S.attach && isBox(s)) {
      for (const axis of ['x', 'y']) {
        const A = AXES[axis];
        const flip = p1[axis] < g.p0[axis];
        let lo = flip ? g.s1[axis] : g.s0[axis], hi = flip ? g.s0[axis] : (g.moved ? g.s1[axis] : null);
        if (lo?.origin) lo = null;
        if (hi?.origin) hi = null;
        const size = nice(b[A.end] - b[A.start]);
        if (lo && hi) s[axis] = { [A.start]: lo.expr, [A.end]: hi.expr };
        else if (lo) s[axis] = { [A.start]: lo.expr, [A.size]: size };
        else if (hi) s[axis] = { [A.end]: hi.expr, [A.size]: size };
      }
    }
    if (g.tool === 'stack') {
      if (b.y1 - b.y0 > (b.x1 - b.x0) * 1.2) s.dir = 'col';
      for (let i = 0; i < 3; i++) addChild(S.doc, s);
    }
    S.sel = new Set([s.id]);
    S.tool = 'select';
    emit('doc'); emit('tool');
    return;
  }
  draw();
}

function onDblClick(ev) {
  const sp = evPos(ev);
  const h = hits.find((x) => x.kind === 'dim' && inRect(sp, x.rect, 2));
  if (h) { if (!isLocked(S.doc, shapeOf(h.id))) editDim(h.id); return; }
  const s = hitShape(toWorld(sp.x, sp.y));
  if (s?.type === 'text') { select([s.id]); editText(s.id); return; }
  if (s && s.type !== 'dim') { select([s.id]); renameSelection(); }
}

// Type a text's content in place.
export function editText(id) {
  const s = shapeOf(id);
  const b = s && S.engine.box(s);
  if (!b) return;
  const w = Math.max(120, (s.text || '').length * 7.4 + 28);
  const x = Math.max(4, Math.min(X(b.x0), host.clientWidth - w - 4)), y = Math.max(4, Math.min(Y(b.y0), host.clientHeight - 30));
  openEditor({ x, y, w, h: 26 }, s.text ?? '', (v) => {
    const cur = shapeOf(id);
    if (!cur || v === cur.text) return null;
    checkpoint();
    cur.text = v;
    emit('doc');
    return null;
  });
}

// Rename the selected object: in place on the canvas when it has a box there,
// otherwise in its layers row. Every formula that mentions it follows.
export function renameSelection() {
  if (S.sel.size !== 1) return;
  const s = shapeOf([...S.sel][0]);
  const b = s && !isGuide(s) && !isHidden(S.doc, s) && S.engine.box(s);
  if (!b) { window.dispatchEvent(new CustomEvent('laidout:rename', { detail: s?.id })); return; }
  const w = Math.max(72, s.name.length * 7.4 + 28);
  const x = Math.max(4, Math.min(X(b.x0), host.clientWidth - w - 4)), y = Math.max(4, Math.min(Y(b.y0), host.clientHeight - 30));
  openEditor({ x, y, w, h: 26 }, s.name, (v) => {
    const name = v.trim();
    const cur = shapeOf(s.id);
    if (!cur || name === cur.name) return null;
    const err = validateName(S.doc, name, cur);
    if (err) return err;
    checkpoint();
    renameEntity(S.doc, cur, name);
    emit('doc');
    return null;
  });
}

function onWheel(ev) {
  ev.preventDefault();
  const sp = evPos(ev);
  if (ev.ctrlKey || ev.metaKey) { zoomBy(Math.exp(-ev.deltaY * 0.01), sp.x, sp.y); return; }
  S.view.x -= ev.deltaX;
  S.view.y -= ev.deltaY;
  emit('view');
}

// ---- keyboard ------------------------------------------------------------------

const TOOL_KEYS = { v: 'select', r: 'rect', c: 'circle', n: 'line', a: 'text', f: 'frame', b: 'gbox', g: 'vguide', h: 'hguide', d: 'dim', s: 'stack', t: 'grid' };

export function deleteSelection() {
  if (!S.sel.size) return;
  checkpoint();
  deleteShapes(S.doc, [...S.sel]);
  S.sel.clear();
  emit('doc');
}

export function toggleLock() {
  const items = [...S.sel].map(shapeOf).filter(Boolean);
  if (!items.length) return;
  checkpoint();
  const lock = !items.every((s) => s.locked);
  for (const s of items) { if (lock) s.locked = true; else delete s.locked; }
  emit('doc');
}

export function arrange(how) {
  if (!S.sel.size) return;
  checkpoint();
  reorder(S.doc, [...S.sel], how);
  emit('doc');
}

// ---- clipboard ----------------------------------------------------------------

const CLIP = 'laidout.clip.v1';
let pastes = 0;

export function copySelection() {
  const E = S.engine;
  const picked = new Set(S.sel);
  for (const id of S.sel) for (const k of shapeOf(id)?.children || []) picked.add(k);
  const items = [];
  let bb = null;
  for (const s of S.doc.shapes) {
    if (!picked.has(s.id)) continue;
    if (s.type === 'dim' && ![s.a, s.b].every((e) => !e.id || picked.has(e.id))) continue;
    const c = structuredClone(s);
    const b = E.box(s);
    if (c.parent && !picked.has(c.parent)) {
      // a cell copied without its stack becomes a free box of the same size
      delete c.parent; delete c.basis; delete c.cross;
      if (b) { c.x = { x0: nice(b.x0), w: nice(b.x1 - b.x0) }; c.y = { y0: nice(b.y0), h: nice(b.y1 - b.y0) }; freeAll(c); }
    }
    if (b) bb = bb ? { x0: Math.min(bb.x0, b.x0), y0: Math.min(bb.y0, b.y0) } : { x0: b.x0, y0: b.y0 };
    items.push(c);
  }
  if (!items.length) return false;
  pastes = 0;
  try { localStorage.setItem(CLIP, JSON.stringify({ items, bb })); } catch { /* storage unavailable */ }
  return true;
}

const readClip = () => { try { return JSON.parse(localStorage.getItem(CLIP)); } catch { return null; } };
export const canPaste = () => !!readClip()?.items?.length;

// Paste next to the original, or with its top-left corner at a world point.
export function pasteClip(at = null) {
  const clip = readClip();
  if (!clip?.items?.length) return;
  pastes++;
  const dx = at && clip.bb ? Math.round(at.x - clip.bb.x0) : 16 * pastes;
  const dy = at && clip.bb ? Math.round(at.y - clip.bb.y0) : 16 * pastes;
  checkpoint();
  S.sel = new Set(pasteShapes(S.doc, clip.items, dx, dy).filter((id) => !S.doc.shapes.find((x) => x.id === id).parent));
  emit('doc');
}

export function cutSelection() {
  if (copySelection()) deleteSelection();
}

function menuFor(p) {
  const items = [...S.sel].map(shapeOf).filter(Boolean);
  const paste = { label: p ? 'Paste here' : 'Paste', key: `${MOD}V`, disabled: !canPaste(), run: () => pasteClip(p) };
  if (!items.length) {
    const locked = S.doc.shapes.filter((s) => s.locked), hidden = S.doc.shapes.filter((s) => s.hidden);
    const clear = (list, key) => () => { checkpoint(); for (const s of list) delete s[key]; emit('doc'); };
    return [
      paste,
      { label: 'Select all', key: `${MOD}A`, disabled: !S.doc.shapes.length, run: () => select(S.doc.shapes.filter((s) => !isLocked(S.doc, s) && !isHidden(S.doc, s)).map((s) => s.id)) },
      null,
      { label: 'Zoom to fit', key: `${MOD}0`, run: fitView },
      { label: 'Zoom to 100%', run: () => zoomBy(1 / S.view.z) },
      locked.length || hidden.length ? null : undefined,
      locked.length ? { label: `Unlock all (${locked.length})`, run: clear(locked, 'locked') } : undefined,
      hidden.length ? { label: `Show all hidden (${hidden.length})`, run: clear(hidden, 'hidden') } : undefined,
    ].filter((x) => x !== undefined);
  }
  const one = items.length === 1 ? items[0] : null;
  const allLocked = items.every((s) => s.locked), allHidden = items.every((s) => s.hidden);
  const flip = (key, on) => () => { checkpoint(); for (const id of S.sel) { const s = shapeOf(id); if (on) s[key] = true; else delete s[key]; } emit('doc'); };
  const copyable = items.some((s) => s.type !== 'eq' || items.length > 1);
  if (items.every((s) => s.type === 'eq')) {
    // an equation has no place in the drawing order and nothing to lock or hide
    return [
      { label: 'Rename', key: 'F2', disabled: !one, run: renameSelection },
      { label: 'Duplicate', key: `${MOD}D`, run: duplicateSelection },
      null,
      { label: 'Delete', key: '⌫', danger: true, run: deleteSelection },
    ];
  }
  return [
    one?.type === 'dim' ? { label: 'Set distance…', run: () => editDim(one.id) } : undefined,
    one?.type === 'dim' ? null : undefined,
    { label: 'Rename', key: 'F2', disabled: !one, run: renameSelection },
    one?.type === 'text' ? { label: 'Edit text…', run: () => editText(one.id) } : undefined,
    one?.type === 'line' ? { label: 'Flip direction', run: () => { checkpoint(); if (one.flip) delete one.flip; else one.flip = true; emit('doc'); } } : undefined,
    { label: 'Copy', key: `${MOD}C`, disabled: !copyable, run: copySelection },
    { label: 'Cut', key: `${MOD}X`, disabled: !copyable, run: cutSelection },
    paste,
    { label: 'Duplicate', key: `${MOD}D`, run: duplicateSelection },
    null,
    { label: 'Bring to front', key: '⇧]', run: () => arrange('front') },
    { label: 'Bring forward', key: ']', run: () => arrange('forward') },
    { label: 'Send backward', key: '[', run: () => arrange('backward') },
    { label: 'Send to back', key: '⇧[', run: () => arrange('back') },
    null,
    { label: allLocked ? 'Unlock' : 'Lock in place', key: 'L', checked: allLocked, run: toggleLock },
    { label: allHidden ? 'Show' : 'Hide', run: flip('hidden', !allHidden) },
    null,
    { label: 'Delete', key: '⌫', danger: true, run: deleteSelection },
  ].filter((x) => x !== undefined);
}

// Open the menu for the current selection (also used by the layers list).
export function openObjectMenu(x, y, worldPoint = null) {
  openMenu(x, y, menuFor(worldPoint));
}

function onContextMenu(ev) {
  ev.preventDefault();
  if (ev.target === editor) return;
  const sp = evPos(ev);
  const p = toWorld(sp.x, sp.y);
  const s = hitList(p, true)[0]; // locked things can still be right-clicked, to unlock them
  if (s && !S.sel.has(s.id)) select([s.id]);
  else if (!s && S.sel.size) select([]);
  openObjectMenu(ev.clientX, ev.clientY, { x: Math.round(p.x), y: Math.round(p.y) });
}

export function duplicateSelection() {
  if (!S.sel.size) return;
  checkpoint();
  const ids = duplicateShapes(S.doc, [...S.sel]);
  S.sel = new Set(ids);
  emit('doc');
}

function onKey(e) {
  const t = e.target;
  if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT') return;
  const mod = e.metaKey || e.ctrlKey;
  const k = e.key.toLowerCase();
  if (e.code === 'Space') { spaceDown = true; cursor(); e.preventDefault(); return; }
  if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
  if (mod && k === 'y') { e.preventDefault(); redo(); return; }
  if (mod && k === 'd') { e.preventDefault(); duplicateSelection(); return; }
  if (mod && 'cxv'.includes(k) && k.length === 1) {
    if (String(window.getSelection())) return; // let the browser copy selected text (e.g. formulas)
    e.preventDefault();
    if (k === 'c') copySelection(); else if (k === 'x') cutSelection(); else pasteClip();
    return;
  }
  if (mod && k === 'a') { e.preventDefault(); select(S.doc.shapes.map((s) => s.id)); return; }
  if (mod && (k === '=' || k === '+')) { e.preventDefault(); zoomBy(1.25); return; }
  if (mod && k === '-') { e.preventDefault(); zoomBy(0.8); return; }
  if (mod && k === '0') { e.preventDefault(); fitView(); return; }
  if (mod) return;
  if (k === 'escape') {
    if (dimA) { dimA = null; draw(); return; }
    if (S.tool !== 'select') { setTool('select'); return; }
    select([]);
    return;
  }
  if (k === 'delete' || k === 'backspace') { e.preventDefault(); deleteSelection(); return; }
  if (k.startsWith('arrow') && S.sel.size) {
    e.preventDefault();
    const d = e.shiftKey ? 10 : 1;
    const dx = k === 'arrowleft' ? -d : k === 'arrowright' ? d : 0;
    const dy = k === 'arrowup' ? -d : k === 'arrowdown' ? d : 0;
    checkpoint('nudge');
    const set = new Set(S.sel);
    for (const id of S.sel) {
      if (S.engine.dependsOnAny(id, set) || isLocked(S.doc, shapeOf(id))) continue;
      const s = shapeOf(id), base = structuredClone(s);
      if (dx) adjustAxis(s, base, 'x', 'move', dx);
      if (dy) adjustAxis(s, base, 'y', 'move', dy);
    }
    emit('doc');
    return;
  }
  if ('[]{}'.includes(e.key) && S.sel.size) {
    checkpoint();
    reorder(S.doc, [...S.sel], { ']': 'forward', '[': 'backward', '}': 'front', '{': 'back' }[e.key]);
    emit('doc');
    return;
  }
  if (k === 'l' && S.sel.size) { toggleLock(); return; }
  if (e.key === '?') { toggleSheet(); return; }
  if (e.key === 'F2' && S.sel.size === 1) { e.preventDefault(); renameSelection(); return; }
  if (TOOL_KEYS[k]) { dimA = null; setTool(TOOL_KEYS[k]); }
}

export function resetTransient() {
  dimA = null; hover = null; hoverId = null; hoverEq = null;
  cursor();
}
