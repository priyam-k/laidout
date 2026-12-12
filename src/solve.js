// Constraint solver.
//
// A constraint is an equation between two expressions, e.g. `b.w = a.w` or
// `c.x0 - b.x1 = b.x0 - a.x1`. Every shape a constraint mentions contributes
// unknowns (a box axis has a start and a size; a circle a centre and a
// radius; a guide a position). The constraints, together with the values the
// shapes are pinned to, form a linear system that is solved symbolically, so
// each unknown ends up as a formula over variables and the remaining shapes.
//
// There are usually more equations than unknowns, so they are taken in order
// of how much the user meant them: constraints first, then locked shapes, then pins that are
// formulas, then pins that are plain numbers (which is just where the shape
// happened to be). An equation that contradicts the ones before it is
// dropped: a pin is reported as overridden, a constraint as conflicting.

import { transform, walk, num, add, sub, mul, div, neg, sym } from './expr.js';
import { simplify, linearize } from './simplify.js';
import { roleOf, canonAnchor, isBox, isGuide, isNumeric } from './model.js';

const U = (key) => sym('§' + key);
const isUnknown = (name) => name[0] === '§';
const isZero = (ast) => { const s = simplify(ast); return s.t === 'num' && Math.abs(s.v) < 1e-9; };

// Which group of unknowns an anchor belongs to, or null if it is a given.
export function unitOf(shape, anchor) {
  if (!shape || shape.parent) return null;
  if (isGuide(shape)) return `${shape.id}:p`;
  if (shape.type === 'circle') return roleOf(anchor) || anchor === 'r' || anchor === 'd' ? `${shape.id}:c` : null;
  if (isBox(shape)) { const r = roleOf(anchor); return r ? `${shape.id}:${r.axis}` : null; }
  return null;
}

function expandAnchor(shape, anchor) {
  const id = shape.id;
  if (isGuide(shape)) return U(`${id}:p`);
  const r = roleOf(anchor);
  if (shape.type === 'circle') {
    const rad = U(`${id}:r`);
    if (!r) return anchor === 'r' ? rad : mul(num(2), rad);
    const c = U(`${id}:c${r.axis}`);
    return r.role === 'start' ? sub(c, rad) : r.role === 'end' ? add(c, rad) : r.role === 'center' ? c : mul(num(2), rad);
  }
  const s = U(`${id}:${r.axis}s`), z = U(`${id}:${r.axis}z`);
  return r.role === 'start' ? s : r.role === 'size' ? z : r.role === 'end' ? add(s, z) : add(s, div(z, num(2)));
}

const kindOf = (shape, anchor) => {
  if (isGuide(shape)) return 'pos';
  const r = roleOf(anchor);
  if (!r || r.role === 'size') return 'size';
  return shape.type === 'circle' ? 'pos' + r.axis : 'pos';
};

export function solveConstraints(engine) {
  const { doc } = engine;
  const out = { solved: new Map(), units: new Set(), shapes: new Set(), overridden: new Set(), status: new Map() };
  const eqs = doc.shapes.filter((s) => s.type === 'eq');
  if (!eqs.length) return out;

  const lookup = (n) => {
    if (n.t !== 'ref' || n.args) return null;
    const shape = engine.byName.get(n.obj);
    const anchor = shape && canonAnchor(shape, n.prop);
    const unit = anchor && unitOf(shape, anchor);
    return unit ? { shape, anchor, unit } : null;
  };

  // 1. parse constraints, find the shapes they involve
  const rows = [];
  const targets = new Map(); // unit -> kinds the user would rather have adjusted
  for (const eq of eqs) {
    let lhs, rhs;
    try { lhs = engine.parse(eq.lhs); rhs = engine.parse(eq.rhs); } catch (e) { out.status.set(eq.id, { state: 'error', msg: e.message }); continue; }
    const err = engine.check(eq.lhs) || engine.check(eq.rhs);
    if (err) { out.status.set(eq.id, { state: 'error', msg: err }); continue; }
    const found = [];
    for (const side of [lhs, rhs]) walk(side, (n) => { const h = lookup(n); if (h) found.push(h); });
    if (!found.length) { out.status.set(eq.id, { state: 'error', msg: 'Mention a position or size of at least one free object' }); continue; }
    for (const h of found) { out.units.add(h.unit); out.shapes.add(h.shape.id); }
    let target = found[0];
    if (eq.target) { try { target = lookup(engine.parse(eq.target)) || target; } catch { /* keep default */ } }
    if (!targets.has(target.unit)) targets.set(target.unit, new Set());
    targets.get(target.unit).add(kindOf(target.shape, target.anchor));
    rows.push({ src: { eq: eq.id }, lhs, rhs });
  }
  if (!out.units.size) return out;

  // 2. the pins of every involved shape, most deliberate first
  const pins = [];
  const unknowns = [];
  doc.shapes.forEach((s, index) => {
    const pin = (unit, key, anchor, src) => {
      let rhs;
      try { rhs = engine.parse(src); } catch { return; }
      const kind = kindOf(s, anchor);
      const t = targets.get(unit);
      pins.push({
        src: { pin: `${s.id}:${key}` }, lhs: expandAnchor(s, anchor), rhs, expanded: true,
        rank: [s.locked ? 0 : 1, isNumeric(src) ? 1 : 0, t ? 1 : 0, t?.has(kind) ? 1 : 0, kind === 'size' ? 0 : 1, index],
      });
    };
    if (out.units.has(`${s.id}:p`)) { unknowns.push(`§${s.id}:p`); pin(`${s.id}:p`, 'pos', s.type === 'vguide' ? 'x' : 'y', s.pos); }
    if (out.units.has(`${s.id}:c`)) {
      unknowns.push(`§${s.id}:cx`, `§${s.id}:cy`, `§${s.id}:r`);
      for (const axis of ['x', 'y']) { const k = Object.keys(s[axis])[0]; pin(`${s.id}:c`, k, k, s[axis][k]); }
      pin(`${s.id}:c`, 'r', 'r', s.r);
    }
    for (const axis of ['x', 'y']) {
      if (!out.units.has(`${s.id}:${axis}`)) continue;
      unknowns.push(`§${s.id}:${axis}s`, `§${s.id}:${axis}z`);
      for (const k in s[axis]) pin(`${s.id}:${axis}`, k, k, s[axis][k]);
    }
  });
  pins.sort((a, b) => { for (let i = 0; i < a.rank.length; i++) if (a.rank[i] !== b.rank[i]) return a.rank[i] - b.rank[i]; return 0; });
  rows.push(...pins);

  // 3. eliminate
  const expand = (ast) => transform(ast, (n) => { const h = lookup(n); return h && out.units.has(h.unit) ? expandAnchor(h.shape, h.anchor) : undefined; });
  const pivots = new Map(); // unknown -> { c: Map(other unknowns -> coef), k }  meaning  u + sum(c*v) + k = 0
  for (const row of rows) {
    const lhs = row.expanded ? row.lhs : expand(row.lhs);
    let lin = linearize(sub(lhs, expand(row.rhs)), isUnknown);
    if (!lin && row.src.pin) lin = linearize(sub(lhs, row.rhs), isUnknown); // treat what it refers to as given
    if (!lin) {
      if (row.src.eq) out.status.set(row.src.eq, { state: 'error', msg: 'Only linear relations can be solved: positions and sizes may be added, subtracted and scaled' });
      else out.overridden.add(row.src.pin);
      continue;
    }
    const c = new Map(lin.coefs);
    let k = lin.rest;
    for (const [u, pr] of pivots) {
      const f = c.get(u);
      if (!f) continue;
      c.delete(u);
      for (const [v, cv] of pr.c) c.set(v, sub(c.get(v) || num(0), mul(f, cv)));
      k = sub(k, mul(f, pr.k));
    }
    for (const [v, cv] of [...c]) { const s = simplify(cv); if (isZero(s)) c.delete(v); else c.set(v, s); }
    k = simplify(k);
    if (!c.size) {
      const fine = isZero(k);
      if (row.src.eq) out.status.set(row.src.eq, fine ? { state: 'redundant', msg: 'Already implied by the other constraints' } : { state: 'conflict', msg: 'Contradicts the constraints before it' });
      else if (!fine) out.overridden.add(row.src.pin);
      continue;
    }
    // pivot on a plain-number coefficient when there is one
    let pu = null, best = -1;
    for (const [v, cv] of c) { const w = cv.t === 'num' ? Math.abs(cv.v) : 0; if (w > best) { best = w; pu = v; } }
    const pc = c.get(pu);
    c.delete(pu);
    const pr = { c: new Map(), k: simplify(div(k, pc)) };
    for (const [v, cv] of c) pr.c.set(v, simplify(div(cv, pc)));
    for (const other of pivots.values()) {
      const f = other.c.get(pu);
      if (!f) continue;
      other.c.delete(pu);
      for (const [v, cv] of pr.c) {
        const s = simplify(sub(other.c.get(v) || num(0), mul(f, cv)));
        if (isZero(s)) other.c.delete(v); else other.c.set(v, s);
      }
      other.k = simplify(sub(other.k, mul(f, pr.k)));
    }
    pivots.set(pu, pr);
    if (row.src.eq) out.status.set(row.src.eq, { state: 'ok', msg: '' });
  }
  for (const u of unknowns) {
    const pr = pivots.get(u);
    if (pr && !pr.c.size) out.solved.set(u, simplify(neg(pr.k)));
  }
  return out;
}
