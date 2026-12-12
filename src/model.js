// Document model + evaluation engine.
//
// Every geometric quantity is an *anchor* on a shape (box.x0, box.w, guide.x,
// row.unit ...). Each axis of a box is pinned by exactly two anchors chosen by
// the user (its "mode": x+w, x0+x1, cx+w, x1+w); the other two are derived.
// Anchors are defined by expressions that may reference variables and other
// shapes' anchors, so the whole document is a dependency graph that can be
// evaluated numerically or turned into formulas.

import {
  parse, print, transform, walk, isConst, constValue, applyBin, fmtNum, renameIdent, renameMany,
  num, ref, add, sub, mul, div, neg, BUILTINS, ExprError, isIdent,
} from './expr.js';
import { simplify } from './simplify.js';
import { solveConstraints } from './solve.js';

export const AXES = {
  x: { start: 'x0', end: 'x1', center: 'cx', size: 'w' },
  y: { start: 'y0', end: 'y1', center: 'cy', size: 'h' },
};
const ROLE = {};
for (const axis of ['x', 'y']) for (const role in AXES[axis]) ROLE[AXES[axis][role]] = { axis, role };
export const roleOf = (anchor) => ROLE[anchor] || null;

// A line is the diagonal of its box: from the top-left to the bottom-right
// corner, or from bottom-left to top-right when `flip` is set.
// Text sits in a box and is aligned inside it (`ax`, `ay`); its font size is
// an expression like any other value.
export const BOX_TYPES = new Set(['rect', 'line', 'text', 'frame', 'gbox', 'stack', 'grid']);
export const isBox = (s) => BOX_TYPES.has(s.type);
export const isGuide = (s) => s.type === 'vguide' || s.type === 'hguide';
export const hasBox = (s) => isBox(s) || s.type === 'circle';

export const TYPE_LABEL = {
  rect: 'Rectangle', line: 'Line', text: 'Text', frame: 'Frame', gbox: 'Guide box', stack: 'Stack', grid: 'Grid',
  circle: 'Circle', vguide: 'Vertical guide', hguide: 'Horizontal guide', dim: 'Dimension', eq: 'Constraint',
};
const NAME_BASE = {
  rect: 'box', line: 'line', text: 'label', frame: 'frame', gbox: 'area', stack: 'row', grid: 'grid',
  circle: 'circle', vguide: 'gx', hguide: 'gy', dim: 'dim', eq: 'eq',
};

export const MODES = {
  x: [['x0', 'w'], ['x0', 'x1'], ['cx', 'w'], ['x1', 'w']],
  y: [['y0', 'h'], ['y0', 'y1'], ['cy', 'h'], ['y1', 'h']],
};

const ALIAS = {
  x: 'x0', y: 'y0', left: 'x0', right: 'x1', top: 'y0', bottom: 'y1', width: 'w', height: 'h',
};
const EXTRA = {
  stack: ['unit', 'space', 'free'],
  grid: ['cellW', 'cellH', 'cols', 'rows'],
  circle: ['r', 'd'],
  text: ['size'],
};

// The box anchors a text is drawn from, given its alignment.
export const TEXT_AX = { left: 'x0', center: 'cx', right: 'x1' };
export const TEXT_AY = { top: 'y0', middle: 'cy', bottom: 'y1' };
export const FNS = { grid: { cellX: ['i'], cellY: ['j'] } };

// Canonical anchor name for `shape.prop`, or null if it has no such property.
export function canonAnchor(shape, prop) {
  if (shape.type === 'vguide') return ['x', 'x0', 'x1', 'cx', 'pos'].includes(prop) ? 'x' : null;
  if (shape.type === 'hguide') return ['y', 'y0', 'y1', 'cy', 'pos'].includes(prop) ? 'y' : null;
  if (shape.type === 'dim') return ['value', 'len', 'length'].includes(prop) ? 'value' : null;
  if (shape.type === 'eq') return null;
  const p = ALIAS[prop] || prop;
  if (ROLE[p]) return p;
  if (EXTRA[shape.type]?.includes(p)) return p;
  if (FNS[shape.type]?.[p]) return p;
  return null;
}

export function anchorList(shape) {
  if (shape.type === 'vguide') return ['x'];
  if (shape.type === 'hguide') return ['y'];
  if (shape.type === 'dim') return ['value'];
  if (shape.type === 'eq') return [];
  const base = ['x', 'y', 'w', 'h', 'x0', 'y0', 'x1', 'y1', 'cx', 'cy'];
  const fns = Object.keys(FNS[shape.type] || {}).map((f) => `${f}()`);
  return [...base, ...(EXTRA[shape.type] || []), ...fns];
}

export const frWeight = (basis) => {
  const m = /^\s*(\d*\.?\d+)?\s*fr\s*$/.exec(String(basis ?? ''));
  return m ? (m[1] ? parseFloat(m[1]) : 1) : null;
};

export const isNumeric = (src) => {
  try { const a = parse(src); return isConst(a) && Number.isFinite(constValue(a)); } catch { return false; }
};

// Derive one role of an axis from whichever two roles are pinned.
export function deriveRole(slots, role) {
  const { start: s, end: e, center: c, size: z } = slots;
  const two = num(2);
  switch (role) {
    case 'start': return s ?? (e && z ? sub(e, z) : c && z ? sub(c, div(z, two)) : sub(mul(two, c), e));
    case 'end': return e ?? (s && z ? add(s, z) : c && z ? add(c, div(z, two)) : sub(mul(two, c), s));
    case 'center': return c ?? (s && z ? add(s, div(z, two)) : e && z ? sub(e, div(z, two)) : div(add(s, e), two));
    case 'size': return z ?? (s && e ? sub(e, s) : s && c ? mul(two, sub(c, s)) : mul(two, sub(e, c)));
  }
  throw new Error('bad role');
}

const parseCache = new Map();
export function parseCached(src) {
  src = String(src ?? '');
  let hit = parseCache.get(src);
  if (!hit) {
    try { hit = { ast: parse(src) }; } catch (e) { hit = { err: e }; }
    if (parseCache.size > 5000) parseCache.clear();
    parseCache.set(src, hit);
  }
  if (hit.err) throw hit.err;
  return hit.ast;
}

export class Engine {
  constructor(doc) {
    this.doc = doc;
    this.byId = new Map(doc.shapes.map((s) => [s.id, s]));
    this.byName = new Map(doc.shapes.map((s) => [s.name, s]));
    this.vars = new Map(doc.vars.map((v) => [v.name, v]));
    this.memo = new Map();
    this.busy = new Set();
    this.errors = new Map();
  }

  parse(src) { return parseCached(src); }

  // Result of solving the constraints (see solve.js), computed on first use.
  solution() {
    if (!this.sol) {
      this.sol = { solved: new Map(), units: new Set(), shapes: new Set(), overridden: new Set(), status: new Map() };
      this.sol = solveConstraints(this);
      for (const [id, st] of this.sol.status) if (st.state === 'error' || st.state === 'conflict') this.errors.set(id, st.msg);
    }
    return this.sol;
  }

  solvedFor(key) {
    const v = this.solution().solved.get('§' + key);
    if (!v) throw new ExprError('The constraints do not pin this down');
    return v;
  }

  children(stack) { return (stack.children || []).map((id) => this.byId.get(id)).filter(Boolean); }

  // The two pinned roles of an axis, as expression trees.
  slots(shape, axis) {
    const sol = this.solution();
    if (shape.type === 'circle' && sol.units.has(`${shape.id}:c`)) {
      return { center: this.solvedFor(`${shape.id}:c${axis}`), size: mul(num(2), this.solvedFor(`${shape.id}:r`)) };
    }
    if (sol.units.has(`${shape.id}:${axis}`)) {
      return { start: this.solvedFor(`${shape.id}:${axis}s`), size: this.solvedFor(`${shape.id}:${axis}z`) };
    }
    if (shape.type === 'circle') {
      const out = { size: mul(num(2), this.parse(shape.r)) };
      const [k] = Object.keys(shape[axis]);
      out[ROLE[k].role] = this.parse(shape[axis][k]);
      return out;
    }
    const parent = shape.parent && this.byId.get(shape.parent);
    if (parent) return this.childSlots(parent, shape, axis);
    const out = {};
    for (const k in shape[axis]) out[ROLE[k].role] = this.parse(shape[axis][k]);
    return out;
  }

  childSlots(st, child, axis) {
    const A = AXES[axis];
    const main = st.dir === 'col' ? 'y' : 'x';
    const kids = this.children(st);
    if (axis === main) {
      const w = frWeight(child.basis);
      const unit = ref(st.name, 'unit');
      const size = w === null ? this.parse(child.basis) : w === 1 ? unit : mul(num(w), unit);
      const idx = kids.indexOf(child);
      const anyFlex = kids.some((k) => frWeight(k.basis) !== null);
      const pad = this.parse(main === 'x' ? st.padX : st.padY);
      let start;
      if (idx <= 0) {
        start = add(ref(st.name, A.start), pad);
        if (!anyFlex && st.justify === 'center') start = add(start, div(ref(st.name, 'free'), num(2)));
        if (!anyFlex && st.justify === 'end') start = add(start, ref(st.name, 'free'));
      } else {
        const gap = !anyFlex && st.justify === 'between' ? ref(st.name, 'space') : this.parse(st.gap);
        start = add(ref(kids[idx - 1].name, A.end), gap);
      }
      return { start, size };
    }
    const pad = this.parse(axis === 'x' ? st.padX : st.padY);
    const align = st.align || 'stretch';
    if (align === 'stretch') {
      return { start: add(ref(st.name, A.start), pad), size: sub(ref(st.name, A.size), mul(num(2), pad)) };
    }
    const size = this.parse(child.cross);
    if (align === 'center') return { center: ref(st.name, A.center), size };
    if (align === 'end') return { end: sub(ref(st.name, A.end), pad), size };
    return { start: add(ref(st.name, A.start), pad), size };
  }

  // Definition of a function-valued property: { params, body }.
  fnDef(shape, prop) {
    if (shape.type !== 'grid') return null;
    const n = shape.name;
    if (prop === 'cellX') {
      return { params: ['i'], body: add(add(ref(n, 'x0'), this.parse(shape.padX)), mul({ t: 'var', name: 'i' }, add(ref(n, 'cellW'), this.parse(shape.gapX)))) };
    }
    if (prop === 'cellY') {
      return { params: ['j'], body: add(add(ref(n, 'y0'), this.parse(shape.padY)), mul({ t: 'var', name: 'j' }, add(ref(n, 'cellH'), this.parse(shape.gapY)))) };
    }
    return null;
  }

  // Definition of a (canonical) anchor in terms of variables and references.
  def(shape, anchor) {
    const n = shape.name;
    switch (shape.type) {
      case 'vguide': case 'hguide':
        return this.solution().units.has(`${shape.id}:p`) ? this.solvedFor(`${shape.id}:p`) : this.parse(shape.pos);
      case 'eq': throw new ExprError('A constraint has no value');
      case 'dim': {
        const end = (p) => {
          if (!p.id) return num(0);
          const s = this.byId.get(p.id);
          if (!s) throw new ExprError('Missing object');
          return ref(s.name, p.anchor);
        };
        return sub(end(shape.b), end(shape.a));
      }
    }
    if (shape.type === 'circle' && (anchor === 'r' || anchor === 'd')) {
      const r = this.solution().units.has(`${shape.id}:c`) ? this.solvedFor(`${shape.id}:r`) : this.parse(shape.r);
      return anchor === 'r' ? r : mul(num(2), r);
    }
    if (shape.type === 'stack') {
      const main = shape.dir === 'col' ? 'y' : 'x';
      const kids = this.children(shape);
      const pad = this.parse(main === 'x' ? shape.padX : shape.padY);
      const gap = this.parse(shape.gap);
      const count = kids.length;
      const sizeKey = AXES[main].size;
      const inner = () => {
        let e = sub(ref(n, sizeKey), mul(num(2), pad));
        for (const k of kids) if (frWeight(k.basis) === null) e = sub(e, this.parse(k.basis));
        return e;
      };
      const gaps = mul(num(Math.max(0, count - 1)), gap);
      if (anchor === 'unit') {
        const total = kids.reduce((s, k) => s + (frWeight(k.basis) ?? 0), 0);
        return total ? div(sub(inner(), gaps), num(total)) : num(0);
      }
      if (anchor === 'free') return sub(inner(), gaps);
      if (anchor === 'space') return count > 1 ? div(inner(), num(count - 1)) : gap;
    }
    if (shape.type === 'text' && anchor === 'size') return this.parse(shape.size);
    if (shape.type === 'grid') {
      if (anchor === 'cols') return this.parse(shape.cols);
      if (anchor === 'rows') return this.parse(shape.rows);
      if (anchor === 'cellW' || anchor === 'cellH') {
        const x = anchor === 'cellW';
        const cnt = this.parse(x ? shape.cols : shape.rows);
        const pad = this.parse(x ? shape.padX : shape.padY);
        const gap = this.parse(x ? shape.gapX : shape.gapY);
        return div(sub(sub(ref(n, x ? 'w' : 'h'), mul(num(2), pad)), mul(sub(cnt, num(1)), gap)), cnt);
      }
    }
    const r = ROLE[anchor];
    if (!r) throw new ExprError(`${n} has no "${anchor}"`);
    return deriveRole(this.slots(shape, r.axis), r.role);
  }

  // ---- numeric evaluation ----

  val(shape, anchor) {
    const key = shape.id + ':' + anchor;
    if (this.memo.has(key)) {
      const m = this.memo.get(key);
      if (m instanceof Error) throw m;
      return m;
    }
    if (this.busy.has(key)) throw new ExprError('Circular reference');
    this.busy.add(key);
    try {
      const v = this.evaluate(this.def(shape, anchor), null);
      this.memo.set(key, v);
      return v;
    } catch (e) {
      this.memo.set(key, e);
      throw e;
    } finally {
      this.busy.delete(key);
    }
  }

  // Safe numeric read: NaN on error, and the error is recorded on the shape.
  num(shape, anchor) {
    try {
      const v = this.val(shape, anchor);
      if (!Number.isFinite(v)) this.errors.set(shape.id, 'Not a finite number');
      return v;
    } catch (e) {
      this.errors.set(shape.id, e.message);
      return NaN;
    }
  }

  varVal(name) {
    const key = 'var:' + name;
    if (this.memo.has(key)) {
      const m = this.memo.get(key);
      if (m instanceof Error) throw m;
      return m;
    }
    if (this.busy.has(key)) throw new ExprError('Circular reference');
    this.busy.add(key);
    try {
      const v = this.evaluate(this.parse(this.vars.get(name).expr), null);
      this.memo.set(key, v);
      return v;
    } catch (e) {
      this.memo.set(key, e);
      throw e;
    } finally {
      this.busy.delete(key);
    }
  }

  varNum(v) {
    if (v.params?.length) return NaN;
    try { return this.varVal(v.name); } catch (e) { this.errors.set('var:' + v.name, e.message); return NaN; }
  }

  evaluate(ast, scope, depth = 0) {
    if (depth > 200) throw new ExprError('Circular reference');
    switch (ast.t) {
      case 'num': return ast.v;
      case 'neg': return -this.evaluate(ast.a, scope, depth);
      case 'bin': return applyBin(ast.op, this.evaluate(ast.a, scope, depth), this.evaluate(ast.b, scope, depth));
      case 'var': {
        if (scope && ast.name in scope) return scope[ast.name];
        const v = this.vars.get(ast.name);
        if (v) {
          if (v.params?.length) throw new ExprError(`${v.name} is a function — call it like ${v.name}(…)`);
          return this.varVal(ast.name);
        }
        if (this.byName.has(ast.name)) throw new ExprError(`${ast.name} is an object — use e.g. ${ast.name}.${anchorList(this.byName.get(ast.name))[0]}`);
        throw new ExprError(`Unknown name "${ast.name}"`);
      }
      case 'call': {
        const args = ast.args.map((a) => this.evaluate(a, scope, depth));
        const b = BUILTINS[ast.fn];
        if (b) {
          if (args.length < b.min || args.length > b.max) throw new ExprError(`${ast.fn}() takes ${b.min === b.max ? b.min : `${b.min}+`} argument${b.max === 1 ? '' : 's'}`);
          return b.fn(...args);
        }
        const v = this.vars.get(ast.fn);
        if (!v || !v.params?.length) throw new ExprError(`Unknown function "${ast.fn}"`);
        if (args.length !== v.params.length) throw new ExprError(`${v.name}() takes ${v.params.length} argument(s)`);
        const inner = {};
        v.params.forEach((p, i) => { inner[p] = args[i]; });
        return this.evaluate(this.parse(v.expr), inner, depth + 1);
      }
      case 'ref': {
        const s = this.byName.get(ast.obj);
        if (!s) throw new ExprError(`Unknown object "${ast.obj}"`);
        const a = canonAnchor(s, ast.prop);
        if (!a) throw new ExprError(`${ast.obj} has no "${ast.prop}"`);
        const fn = FNS[s.type]?.[a];
        if (fn) {
          if (!ast.args || ast.args.length !== fn.length) throw new ExprError(`${ast.obj}.${a}() takes ${fn.length} argument(s)`);
          const inner = {};
          fn.forEach((p, i) => { inner[p] = this.evaluate(ast.args[i], scope, depth); });
          return this.evaluate(this.fnDef(s, a).body, inner, depth + 1);
        }
        if (ast.args) throw new ExprError(`${ast.obj}.${a} is not a function`);
        return this.val(s, a);
      }
    }
    throw new Error('bad node');
  }

  // Validate an expression without evaluating it. Returns an error message or null.
  check(src, params = []) {
    let ast;
    try { ast = this.parse(src); } catch (e) { return e.message; }
    let err = null;
    walk(ast, (n) => {
      if (err) return;
      if (n.t === 'var') {
        if (params.includes(n.name)) return;
        const v = this.vars.get(n.name);
        if (!v) err = this.byName.has(n.name) ? `${n.name} is an object — add a property like ${n.name}.x` : `Unknown name "${n.name}"`;
        else if (v.params?.length) err = `${n.name} is a function`;
      } else if (n.t === 'call') {
        const b = BUILTINS[n.fn];
        const v = this.vars.get(n.fn);
        if (b) { if (n.args.length < b.min || n.args.length > b.max) err = `Wrong number of arguments for ${n.fn}()`; }
        else if (!v || !v.params?.length) err = `Unknown function "${n.fn}"`;
        else if (v.params.length !== n.args.length) err = `${n.fn}() takes ${v.params.length} argument(s)`;
      } else if (n.t === 'ref') {
        const s = this.byName.get(n.obj);
        if (!s) { err = `Unknown object "${n.obj}"`; return; }
        const a = canonAnchor(s, n.prop);
        if (!a) { err = `${n.obj} has no "${n.prop}"`; return; }
        const fn = FNS[s.type]?.[a];
        if (fn && (!n.args || n.args.length !== fn.length)) err = `${n.obj}.${a}() takes ${fn.length} argument(s)`;
        if (!fn && n.args) err = `${n.obj}.${a} is not a function`;
      }
    });
    return err;
  }

  // Numeric bounding box (world units) of anything with an extent.
  box(shape) {
    if (!hasBox(shape)) return null;
    const x0 = this.num(shape, 'x0'), y0 = this.num(shape, 'y0');
    const x1 = this.num(shape, 'x1'), y1 = this.num(shape, 'y1');
    if (![x0, y0, x1, y1].every(Number.isFinite)) return null;
    return { x0: Math.min(x0, x1), y0: Math.min(y0, y1), x1: Math.max(x0, x1), y1: Math.max(y0, y1) };
  }

  anchorNum(p) {
    if (!p.id) return 0;
    const s = this.byId.get(p.id);
    return s ? this.num(s, p.anchor) : NaN;
  }

  // Ids of shapes this shape's geometry directly depends on.
  directDeps(shape) {
    const out = new Set();
    const scan = (src) => {
      try { walk(this.parse(src), (n) => { if (n.t === 'ref') { const s = this.byName.get(n.obj); if (s) out.add(s.id); } }); } catch { /* invalid */ }
    };
    for (const f of shapeFields(shape)) scan(f.get());
    if (shape.parent) { out.add(shape.parent); for (const k of this.byId.get(shape.parent)?.children || []) out.add(k); }
    if (shape.type === 'dim') { if (shape.a.id) out.add(shape.a.id); if (shape.b.id) out.add(shape.b.id); }
    const linked = this.solution().shapes;
    if (linked.has(shape.id)) for (const id of linked) out.add(id);
    out.delete(shape.id);
    return out;
  }

  // Does `id` (transitively) depend on any shape in `ids` other than itself?
  dependsOnAny(id, ids) {
    const seen = new Set([id]);
    const todo = [id];
    while (todo.length) {
      const s = this.byId.get(todo.pop());
      if (!s) continue;
      for (const d of this.directDeps(s)) {
        if (seen.has(d)) continue;
        if (ids.has(d)) return true;
        seen.add(d);
        todo.push(d);
      }
    }
    return false;
  }

  // Every shape whose geometry (transitively) depends on any of `ids`.
  dependents(ids) {
    const direct = new Map(this.doc.shapes.map((s) => [s.id, this.directDeps(s)]));
    const out = new Set();
    let grew = true;
    while (grew) {
      grew = false;
      for (const [id, deps] of direct) {
        if (out.has(id) || ids.has(id)) continue;
        for (const d of deps) if (ids.has(d) || out.has(d)) { out.add(id); grew = true; break; }
      }
    }
    return out;
  }
}

// ---- expression fields ---------------------------------------------------

const field = (obj, key) => ({ get: () => obj[key], set: (v) => { obj[key] = v; } });

export function shapeFields(s) {
  const out = [];
  if (hasBox(s)) {
    for (const k in s.x) out.push(field(s.x, k));
    for (const k in s.y) out.push(field(s.y, k));
  }
  if (s.type === 'circle') out.push(field(s, 'r'));
  if (s.type === 'text') out.push(field(s, 'size'));
  if (isGuide(s)) out.push(field(s, 'pos'));
  if (s.type === 'stack') ['padX', 'padY', 'gap'].forEach((k) => out.push(field(s, k)));
  if (s.type === 'grid') ['cols', 'rows', 'gapX', 'gapY', 'padX', 'padY'].forEach((k) => out.push(field(s, k)));
  if (s.type === 'eq') { out.push(field(s, 'lhs'), field(s, 'rhs')); if (s.target) out.push(field(s, 'target')); }
  if (s.parent) {
    if (frWeight(s.basis) === null) out.push(field(s, 'basis'));
    out.push(field(s, 'cross'));
  }
  return out;
}

export function allFields(doc) {
  const out = doc.vars.map((v) => field(v, 'expr'));
  for (const s of doc.shapes) out.push(...shapeFields(s));
  return out;
}

// ---- document operations -------------------------------------------------

let seq = 0;
export const uid = () => `${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const RESERVED = new Set([...Object.keys(BUILTINS), 'i', 'j']);

export function nameTaken(doc, name, except) {
  return RESERVED.has(name) || doc.vars.some((v) => v !== except && v.name === name) || doc.shapes.some((s) => s !== except && s.name === name);
}

export function uniqueName(doc, base) {
  if (!nameTaken(doc, base)) return base;
  const stem = base.replace(/\d+$/, '');
  for (let i = 1; ; i++) if (!nameTaken(doc, stem + i)) return stem + i;
}

export function validateName(doc, name, except) {
  if (!isIdent(name)) return 'Use letters, digits and _ (not starting with a digit)';
  if (nameTaken(doc, name, except)) return `"${name}" is already in use`;
  return null;
}

export function newDoc() {
  return { version: 2, vars: [], shapes: [] };
}

export function addVar(doc, name = 'v', expr = '10') {
  const v = { id: uid(), name: uniqueName(doc, name), expr, min: 0, max: 100, step: 1 };
  doc.vars.push(v);
  return v;
}

const r1 = (v) => fmtNum(Math.round(v));

export function createShape(doc, type, g = {}) {
  const s = { id: uid(), type, name: uniqueName(doc, g.name || NAME_BASE[type] + (g.name ? '' : '1')) };
  if (isBox({ type })) {
    s.x = { x0: r1(g.x0 ?? 0), w: r1((g.x1 ?? 100) - (g.x0 ?? 0)) };
    s.y = { y0: r1(g.y0 ?? 0), h: r1((g.y1 ?? 100) - (g.y0 ?? 0)) };
  }
  if (type === 'line' && g.flip) s.flip = true;
  if (type === 'text') Object.assign(s, { text: g.text ?? 'Text', size: String(g.size ?? 16), ax: g.ax || 'left', ay: g.ay || 'top' });
  if (type === 'circle') {
    const r = Math.max(1, Math.min((g.x1 - g.x0) / 2, (g.y1 - g.y0) / 2));
    s.x = { cx: r1((g.x0 + g.x1) / 2) };
    s.y = { cy: r1((g.y0 + g.y1) / 2) };
    s.r = r1(r);
  }
  if (isGuide({ type })) s.pos = r1(g.pos ?? 0);
  if (type === 'stack') Object.assign(s, { dir: g.dir || 'row', padX: '0', padY: '0', gap: '8', justify: 'start', align: 'stretch', children: [] });
  if (type === 'grid') Object.assign(s, { cols: '3', rows: '2', gapX: '8', gapY: '8', padX: '0', padY: '0' });
  if (type === 'dim') Object.assign(s, { a: g.a, b: g.b, axis: g.axis, offset: g.offset ?? -24 });
  if (type === 'eq') Object.assign(s, { lhs: g.lhs, rhs: g.rhs });
  freeAll(s);
  doc.shapes.push(s);
  return s;
}

export function addChild(doc, stack, at = null, basis = '1fr') {
  const s = { id: uid(), type: 'rect', name: uniqueName(doc, 'cell1'), parent: stack.id, basis, cross: '40', x: { x0: '0', w: '40' }, y: { y0: '0', h: '40' } };
  const idx = doc.shapes.indexOf(stack);
  const lastKid = Math.max(idx, ...stack.children.map((id) => doc.shapes.findIndex((x) => x.id === id)));
  doc.shapes.splice(lastKid + 1, 0, s);
  if (at === null) stack.children.push(s.id);
  else stack.children.splice(at, 0, s.id);
  return s;
}

export function renameEntity(doc, entity, to) {
  const from = entity.name;
  if (from === to) return;
  entity.name = to;
  for (const f of allFields(doc)) f.set(renameIdent(f.get(), from, to));
}

const freeze = (doc, pred, repl) => {
  for (const f of allFields(doc)) {
    let ast;
    try { ast = parse(f.get()); } catch { continue; }
    let hit = false;
    const out = transform(ast, (n) => { if (pred(n)) { hit = true; return repl(n); } return undefined; });
    if (hit) f.set(print(simplify(out)));
  }
};

// Delete shapes. Anything that referenced them keeps its current position
// (references are replaced by their present numeric value).
export function deleteShapes(doc, ids) {
  const eng = new Engine(doc);
  const gone = new Set(ids);
  for (const s of doc.shapes) if (gone.has(s.id) && s.type === 'stack') s.children.forEach((c) => gone.add(c));
  for (const s of doc.shapes) if (s.type === 'dim' && (gone.has(s.a.id) || gone.has(s.b.id))) gone.add(s.id);
  const names = new Set(doc.shapes.filter((s) => gone.has(s.id)).map((s) => s.name));
  // a constraint about a deleted object goes with it
  for (const s of doc.shapes) {
    if (s.type !== 'eq' || gone.has(s.id)) continue;
    for (const src of [s.lhs, s.rhs]) {
      try { walk(parse(src), (n) => { if (n.t === 'ref' && names.has(n.obj)) gone.add(s.id); }); } catch { /* invalid */ }
    }
  }
  const value = (n) => {
    try { return num(Number(fmtNum(eng.evaluate(n, null), 3))); } catch { return num(0); }
  };
  // Children left behind by a deleted sibling are fine; children of surviving
  // stacks just drop out of the list.
  for (const s of doc.shapes) if (s.type === 'stack' && !gone.has(s.id)) s.children = s.children.filter((c) => !gone.has(c));
  doc.shapes = doc.shapes.filter((s) => !gone.has(s.id));
  freeze(doc, (n) => n.t === 'ref' && names.has(n.obj), value);
}

export function deleteVar(doc, v) {
  doc.vars = doc.vars.filter((x) => x !== v);
  let body;
  try { body = parse(v.expr); } catch { body = num(0); }
  const params = v.params || [];
  if (params.length) {
    freeze(doc, (n) => n.t === 'call' && n.fn === v.name, (n) => transform(body, (m) => {
      if (m.t !== 'var') return undefined;
      const i = params.indexOf(m.name);
      return i >= 0 && n.args[i] ? n.args[i] : undefined;
    }));
  } else {
    freeze(doc, (n) => n.t === 'var' && n.name === v.name, () => body);
  }
}

const toSrc = (ast) => print(simplify(ast));

// ---- free and fixed ---------------------------------------------------------
//
// A pinned value is either *free* (a plain number that is simply where the
// shape was drawn or dragged to) or *fixed* (typed, dimensioned, attached or
// a formula). Free values follow the mouse and give way to constraints; fixed
// ones only change when the user edits them.

export const pinKeys = (s) => {
  if (isGuide(s)) return ['pos'];
  if (s.parent || !hasBox(s)) return [];
  const keys = [...Object.keys(s.x), ...Object.keys(s.y)];
  return s.type === 'circle' ? [...keys, 'r'] : keys;
};
export const pinSrc = (s, k) => (k === 'pos' ? s.pos : k === 'r' ? s.r : k in s.x ? s.x[k] : s.y[k]);
export const isFree = (s, k) => !!s.free?.[k] && isNumeric(pinSrc(s, k));
export function setFree(s, k, on) {
  if (on) { if (!s.free) s.free = {}; s.free[k] = true; } else if (s.free) delete s.free[k];
}
export function freeAll(s) {
  delete s.free;
  for (const k of pinKeys(s)) if (isNumeric(pinSrc(s, k))) setFree(s, k, true);
}
// Drop stale flags (a pin that no longer exists, or that now holds a formula).
export function tidyFree(doc) {
  for (const s of doc.shapes) {
    if (!s.free) continue;
    const keys = new Set(pinKeys(s));
    for (const k in s.free) if (!keys.has(k) || !isNumeric(pinSrc(s, k))) delete s.free[k];
    if (!Object.keys(s.free).length) delete s.free;
  }
}
// Older files had no free/fixed distinction: treat their plain numbers as free.
export function migrate(doc) {
  if ((doc.version || 1) < 2) { for (const s of doc.shapes) freeAll(s); doc.version = 2; }
  return doc;
}

// Switch which two anchors pin an axis, rewriting expressions so nothing moves.
// A free value that is replaced leaves a free value behind.
export function setAxisMode(doc, shape, axis, keys) {
  const eng = new Engine(doc);
  const slots = eng.slots(shape, axis);
  const old = shape[axis];
  const lostFree = Object.keys(old).some((k) => !keys.includes(k) && isFree(shape, k));
  const next = {};
  const nowFree = [];
  for (const k of keys) {
    if (k in old) { next[k] = old[k]; if (isFree(shape, k)) nowFree.push(k); continue; }
    if (lostFree) { next[k] = fmtNum(eng.num(shape, k), 2); nowFree.push(k); } else next[k] = toSrc(deriveRole(slots, ROLE[k].role));
  }
  for (const k in old) setFree(shape, k, false);
  shape[axis] = next;
  for (const k of nowFree) setFree(shape, k, true);
}

export function setCircleMode(doc, shape, axis, key) {
  const eng = new Engine(doc);
  const [old] = Object.keys(shape[axis]);
  if (key === old) return;
  const wasFree = isFree(shape, old);
  setFree(shape, old, false);
  shape[axis] = { [key]: wasFree ? fmtNum(eng.num(shape, key), 2) : toSrc(deriveRole(eng.slots(shape, axis), ROLE[key].role)) };
  setFree(shape, key, wasFree);
}

// Is this anchor something the user can pin directly?
export function canSet(doc, shape, anchor) {
  if (isGuide(shape)) return true;
  if (shape.type === 'dim' || shape.type === 'eq') return false;
  if (anchor === 'r' || anchor === 'd') return shape.type === 'circle';
  const r = ROLE[anchor];
  if (!r) return false;
  if (shape.parent) {
    const st = doc.shapes.find((s) => s.id === shape.parent);
    const main = st.dir === 'col' ? 'y' : 'x';
    if (r.role !== 'size') return false;
    return r.axis === main || (st.align || 'stretch') !== 'stretch';
  }
  return true;
}

// Fix `shape.anchor` to an expression. If that anchor is not one of the two
// values currently pinning its axis, it takes the place of a *free* one: when
// only one is free that one goes (so a box whose left edge is fixed resizes
// when its right edge gets fixed); when both are free, `keep` says what should
// stay as it is ('size' when moving, 'opposite' when resizing). If the axis is
// already fully fixed there is nothing to give up and the call is refused.
export function setAnchor(doc, shape, anchor, src, keep = 'size') {
  if (!canSet(doc, shape, anchor)) return false;
  if (isGuide(shape)) { shape.pos = src; setFree(shape, 'pos', false); return true; }
  if (shape.type === 'circle') {
    const r = ROLE[anchor];
    if (anchor === 'r' || anchor === 'd' || r.role === 'size') {
      shape.r = anchor === 'r' ? src : toSrc(div(parse(src), num(2)));
      setFree(shape, 'r', false);
      return true;
    }
    const [old] = Object.keys(shape[r.axis]);
    if (old !== anchor && !isFree(shape, old)) return false;
    setFree(shape, old, false);
    shape[r.axis] = { [anchor]: src };
    return true;
  }
  const { axis, role } = ROLE[anchor];
  if (shape.parent) {
    const st = doc.shapes.find((s) => s.id === shape.parent);
    if (axis === (st.dir === 'col' ? 'y' : 'x')) shape.basis = src; else shape.cross = src;
    return true;
  }
  const cur = shape[axis];
  if (anchor in cur) { cur[anchor] = src; setFree(shape, anchor, false); return true; }
  const A = AXES[axis];
  const keys = Object.keys(cur);
  const free = keys.filter((k) => isFree(shape, k));
  if (!free.length) return false;
  let keepKey, kept, keptFree = false;
  if (free.length === 1) {
    keepKey = keys.find((k) => k !== free[0]);
    kept = cur[keepKey];
  } else {
    const want = role === 'size' ? (A.start in cur ? 'start' : A.center in cur ? 'center' : 'end')
      : keep === 'opposite' && role !== 'center' ? (role === 'start' ? 'end' : 'start') : 'size';
    keepKey = A[want];
    kept = cur[keepKey] ?? fmtNum(new Engine(doc).num(shape, keepKey), 2);
    keptFree = true;
  }
  for (const k of keys) setFree(shape, k, false);
  shape[axis] = keepKey === A.size || anchor === A.start ? { [anchor]: src, [keepKey]: kept } : { [keepKey]: kept, [anchor]: src };
  if (keptFree) setFree(shape, keepKey, true);
  return true;
}

// Nudge an expression by a numeric delta if it has an obvious numeric part:
// "40" -> "52", "a.x1 + 8" -> "a.x1 + 20". Returns null when the expression
// is fully symbolic (the value is driven by something else).
export function adjustExpr(src, delta) {
  let ast;
  try { ast = parse(src); } catch { return null; }
  const round = (v) => Number(fmtNum(v, 2));
  if (isConst(ast)) return fmtNum(round(constValue(ast) + delta));
  if (ast.t === 'bin' && (ast.op === '+' || ast.op === '-') && isConst(ast.b)) {
    const c = round((ast.op === '+' ? 1 : -1) * constValue(ast.b) + delta);
    const head = print(ast.a);
    return c === 0 ? head : `${head} ${c < 0 ? '-' : '+'} ${fmtNum(Math.abs(c))}`;
  }
  return null;
}

export function duplicateShapes(doc, ids) {
  const out = [];
  const clone = (s, extra = {}) => {
    const c = { ...structuredClone(s), ...extra, id: uid() };
    c.name = uniqueName(doc, s.name);
    return c;
  };
  for (const id of ids) {
    const s = doc.shapes.find((x) => x.id === id);
    if (!s || s.type === 'dim' || s.type === 'eq') continue;
    if (s.parent) {
      if (ids.includes(s.parent)) continue;
      const st = doc.shapes.find((x) => x.id === s.parent);
      const c = clone(s);
      doc.shapes.splice(doc.shapes.indexOf(s) + 1, 0, c);
      st.children.splice(st.children.indexOf(s.id) + 1, 0, c.id);
      out.push(c.id);
      continue;
    }
    const c = clone(s);
    const shift = (dict) => { for (const k in dict) if (ROLE[k]?.role !== 'size') dict[k] = adjustExpr(dict[k], 16) ?? dict[k]; };
    if (hasBox(c)) { shift(c.x); shift(c.y); }
    if (isGuide(c)) c.pos = adjustExpr(c.pos, 16) ?? c.pos;
    doc.shapes.push(c);
    if (s.type === 'stack') {
      c.children = [];
      for (const kid of s.children) {
        const k = doc.shapes.find((x) => x.id === kid);
        if (!k) continue;
        const kc = clone(k, { parent: c.id });
        doc.shapes.push(kc);
        c.children.push(kc.id);
      }
    }
    out.push(c.id);
  }
  return out;
}

// Insert copies of `items` (plain shape objects, e.g. from the clipboard).
// References between the copies follow the copies; references to anything
// else are kept if it still exists. Returns the new ids.
export function pasteShapes(doc, items, dx = 0, dy = 0) {
  const ids = new Map(), names = new Map();
  const fresh = items.map((it) => {
    const c = structuredClone(it);
    c.id = uid();
    ids.set(it.id, c.id);
    return c;
  });
  fresh.forEach((c, i) => {
    const name = uniqueName(doc, c.name);
    if (name !== c.name) names.set(items[i].name, name);
    c.name = name;
    doc.shapes.push(c); // reserve the name
  });
  for (const c of fresh) {
    if (c.parent) c.parent = ids.get(c.parent);
    if (c.children) c.children = c.children.map((k) => ids.get(k)).filter(Boolean);
    if (c.type === 'dim') for (const end of [c.a, c.b]) if (end.id) end.id = ids.get(end.id) ?? end.id;
    for (const f of shapeFields(c)) f.set(renameMany(f.get(), names));
    if (c.parent) continue;
    const shift = (dict, d) => { for (const k in dict) if (ROLE[k]?.role !== 'size' && isNumeric(dict[k])) dict[k] = adjustExpr(dict[k], d); };
    if (hasBox(c)) { shift(c.x, dx); shift(c.y, dy); }
    if (isGuide(c) && isNumeric(c.pos)) c.pos = adjustExpr(c.pos, c.type === 'vguide' ? dx : dy);
  }
  return fresh.map((c) => c.id);
}

// Wrap free rectangles in a new stack, ordered by their position.
export function wrapInStack(doc, ids, dir) {
  const eng = new Engine(doc);
  const items = ids.map((id) => eng.byId.get(id)).filter((s) => s && s.type === 'rect' && !s.parent)
    .map((s) => ({ s, b: eng.box(s) })).filter((x) => x.b);
  if (items.length < 2) return null;
  const k = dir === 'col' ? 'y0' : 'x0';
  items.sort((a, b) => a.b[k] - b.b[k]);
  const bb = items.reduce((a, { b }) => ({ x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
  let gap = 0;
  for (let i = 1; i < items.length; i++) gap += items[i].b[k] - items[i - 1].b[dir === 'col' ? 'y1' : 'x1'];
  gap = Math.max(0, Math.round(gap / (items.length - 1)));
  const st = createShape(doc, 'stack', { ...bb, dir, name: dir === 'col' ? 'col1' : 'row1' });
  st.gap = fmtNum(gap);
  doc.shapes.splice(doc.shapes.indexOf(st), 1);
  doc.shapes.splice(Math.min(...items.map((x) => doc.shapes.indexOf(x.s))), 0, st);
  for (const { s, b } of items) {
    s.parent = st.id;
    delete s.free;
    s.basis = '1fr';
    s.cross = fmtNum(Math.round(dir === 'col' ? b.x1 - b.x0 : b.y1 - b.y0));
    st.children.push(s.id);
  }
  return st;
}

export function releaseChild(doc, child) {
  const eng = new Engine(doc);
  const b = eng.box(child);
  const st = eng.byId.get(child.parent);
  if (st) st.children = st.children.filter((c) => c !== child.id);
  delete child.parent; delete child.basis; delete child.cross;
  if (b) {
    child.x = { x0: r1(b.x0), w: r1(b.x1 - b.x0) };
    child.y = { y0: r1(b.y0), h: r1(b.y1 - b.y0) };
  }
  freeAll(child);
}

// ---- layers -----------------------------------------------------------------

const parentOf = (doc, s) => (s.parent ? doc.shapes.find((x) => x.id === s.parent) : null);
export const isHidden = (doc, s) => !!(s.hidden || parentOf(doc, s)?.hidden);
export const isLocked = (doc, s) => !!(s.locked || parentOf(doc, s)?.locked);

// Drawing order is document order. A stack moves together with its cells.
function blocks(doc) {
  const out = [];
  const byHead = new Map();
  for (const s of doc.shapes) if (!s.parent) { const b = [s]; out.push(b); byHead.set(s.id, b); }
  for (const s of doc.shapes) if (s.parent) (byHead.get(s.parent) || out[out.push([s]) - 1]).push(s);
  return out;
}
const headOf = (doc, id) => { const s = doc.shapes.find((x) => x.id === id); return s ? s.parent || s.id : null; };

// how: 'front' | 'back' | 'forward' | 'backward'
export function reorder(doc, ids, how) {
  const heads = new Set(ids.map((id) => headOf(doc, id)));
  let bl = blocks(doc);
  const on = (b) => heads.has(b[0].id);
  if (how === 'front') bl = [...bl.filter((b) => !on(b)), ...bl.filter(on)];
  else if (how === 'back') bl = [...bl.filter(on), ...bl.filter((b) => !on(b))];
  else if (how === 'forward') {
    for (let i = bl.length - 2; i >= 0; i--) if (on(bl[i]) && !on(bl[i + 1])) [bl[i], bl[i + 1]] = [bl[i + 1], bl[i]];
  } else {
    for (let i = 1; i < bl.length; i++) if (on(bl[i]) && !on(bl[i - 1])) [bl[i], bl[i - 1]] = [bl[i - 1], bl[i]];
  }
  doc.shapes = bl.flat();
}

// Move one object (with its cells) to just in front of / behind another.
export function moveLayer(doc, id, targetId, inFront) {
  const a = headOf(doc, id), t = headOf(doc, targetId);
  if (!a || !t || a === t) return;
  const bl = blocks(doc);
  const block = bl.splice(bl.findIndex((b) => b[0].id === a), 1)[0];
  const at = bl.findIndex((b) => b[0].id === t);
  bl.splice(inFront ? at + 1 : at, 0, block);
  doc.shapes = bl.flat();
}
