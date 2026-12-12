// Symbolic simplifier.
//
// An expression is normalised into a sum of terms, each a numeric coefficient
// times a product of atoms raised to integer powers. Like terms combine, so
// `a.x1 + gap - a.x1` collapses to `gap`.
//
// How aggressively products are distributed over sums changes how readable the
// result is, and no single choice is best: `pad + (W - 2*pad)/2` wants full
// expansion (it becomes `W/2`), while `(n - 1)*gap` should be left alone. So we
// normalise three ways and keep whichever prints smallest.

import { num, bin, neg, BUILTINS, applyBin } from './expr.js';

const EPS = 1e-10;
const clean = (c) => {
  const r = Math.round(c);
  return Math.abs(c - r) < EPS ? r : Number(c.toPrecision(12));
};

// ---- sums -------------------------------------------------------------

// Sum: Map<termKey, {c, f: Map<atomKey, {a: Atom, p}>}>   Atom: {key, ast}
const termKey = (f) => [...f.entries()].map(([k, v]) => `${k}^${v.p}`).sort().join('*');
const sumKey = (s) => [...s.entries()].map(([k, t]) => `${t.c}:${k}`).sort().join('+');

function addTerm(s, t) {
  if (Math.abs(t.c) < EPS && !Number.isNaN(t.c)) return;
  const k = termKey(t.f);
  const ex = s.get(k);
  if (!ex) { s.set(k, { c: clean(t.c), f: t.f }); return; }
  const c = clean(ex.c + t.c);
  if (Math.abs(c) < EPS) s.delete(k);
  else ex.c = c;
}

const constSum = (c) => {
  const s = new Map();
  addTerm(s, { c, f: new Map() });
  return s;
};
const atomSum = (a) => {
  const s = new Map();
  addTerm(s, { c: 1, f: new Map([[a.key, { a, p: 1 }]]) });
  return s;
};
const scale = (s, k) => {
  const out = new Map();
  for (const t of s.values()) addTerm(out, { c: t.c * k, f: t.f });
  return out;
};
const plus = (a, b) => {
  const out = new Map();
  for (const t of a.values()) addTerm(out, { c: t.c, f: t.f });
  for (const t of b.values()) addTerm(out, { c: t.c, f: t.f });
  return out;
};

function mulTerm(t1, t2) {
  const f = new Map();
  for (const [k, v] of t1.f) f.set(k, { a: v.a, p: v.p });
  for (const [k, v] of t2.f) {
    const ex = f.get(k);
    if (!ex) f.set(k, { a: v.a, p: v.p });
    else if (ex.p + v.p === 0) f.delete(k);
    else ex.p += v.p;
  }
  return { c: t1.c * t2.c, f };
}

const only = (s) => s.values().next().value;
const constOf = (s) => {
  if (s.size === 0) return 0;
  if (s.size === 1 && only(s).f.size === 0) return only(s).c;
  return null;
};

const wrap = (s) => ({ key: `(${sumKey(s)})`, ast: sumToAst(s) });
const asMonomial = (s) => {
  if (s.size === 1) return only(s);
  const a = wrap(s);
  return { c: 1, f: new Map([[a.key, { a, p: 1 }]]) };
};

function mulSums(A, B, mode) {
  if (A.size === 0 || B.size === 0) return new Map();
  const out = new Map();
  if (A.size === 1 && B.size === 1) { addTerm(out, mulTerm(only(A), only(B))); return out; }
  const ca = constOf(A);
  const cb = constOf(B);
  const unit = (c) => c === 1 || c === -1;
  const distribute =
    mode === 'full' ||
    (ca !== null && (mode === 'num' || unit(ca))) ||
    (cb !== null && (mode === 'num' || unit(cb)));
  if (distribute) {
    for (const x of A.values()) for (const y of B.values()) addTerm(out, mulTerm(x, y));
    return out;
  }
  addTerm(out, mulTerm(asMonomial(A), asMonomial(B)));
  return out;
}

function invTerm(t) {
  const f = new Map();
  for (const [k, v] of t.f) f.set(k, { a: v.a, p: -v.p });
  return { c: 1 / t.c, f };
}

function powSum(base, n, mode) {
  if (n === 0) return constSum(1);
  if (base.size === 1) {
    const t = only(base);
    const f = new Map();
    for (const [k, v] of t.f) f.set(k, { a: v.a, p: v.p * n });
    const out = new Map();
    addTerm(out, { c: Math.pow(t.c, n), f });
    return out;
  }
  if (n > 0 && mode === 'full') {
    let out = base;
    for (let i = 1; i < n; i++) out = mulSums(out, base, mode);
    return out;
  }
  const a = wrap(base);
  const out = new Map();
  addTerm(out, { c: 1, f: new Map([[a.key, { a, p: n }]]) });
  return out;
}

const leafKey = (n) => (n.t === 'var' ? n.name : `${n.obj}.${n.prop}`);
const keyOf = (ast) => sumKey(norm(ast, 'full'));

function norm(ast, mode) {
  switch (ast.t) {
    case 'num': return constSum(ast.v);
    case 'var': return atomSum({ key: leafKey(ast), ast });
    case 'ref': {
      if (!ast.args) return atomSum({ key: leafKey(ast), ast });
      const args = ast.args.map(simplify);
      return atomSum({ key: `${leafKey(ast)}(${args.map(keyOf).join(',')})`, ast: { ...ast, args } });
    }
    case 'neg': return scale(norm(ast.a, mode), -1);
    case 'call': {
      const args = ast.args.map(simplify);
      if (BUILTINS[ast.fn] && args.every((a) => a.t === 'num')) {
        return constSum(BUILTINS[ast.fn].fn(...args.map((a) => a.v)));
      }
      return atomSum({ key: `${ast.fn}(${args.map(keyOf).join(',')})`, ast: { ...ast, args } });
    }
    case 'bin': {
      const A = norm(ast.a, mode);
      if (ast.op === '+') return plus(A, norm(ast.b, mode));
      if (ast.op === '-') return plus(A, scale(norm(ast.b, mode), -1));
      const B = norm(ast.b, mode);
      const ca = constOf(A);
      const cb = constOf(B);
      if (ast.op === '*') return mulSums(A, B, mode);
      if (ast.op === '/') {
        if (cb === 0) return constSum(NaN);
        if (B.size > 1 && sumKey(A) === sumKey(B)) return constSum(1);
        const inv = B.size === 1 ? invTerm(only(B)) : invTerm(asMonomial(B));
        const out = new Map();
        for (const t of A.values()) addTerm(out, mulTerm(t, inv));
        return out;
      }
      if (ast.op === '^' && cb !== null && Number.isInteger(cb) && Math.abs(cb) <= 4) {
        return powSum(A, cb, mode);
      }
      if (ca !== null && cb !== null) return constSum(applyBin(ast.op, ca, cb));
      const a = sumToAst(A);
      const b = sumToAst(B);
      return atomSum({ key: `(${sumKey(A)})${ast.op}(${sumKey(B)})`, ast: bin(ast.op, a, b) });
    }
  }
  throw new Error('bad node');
}

// ---- back to a tree ---------------------------------------------------

// Best rational approximation p/q with a small denominator, or null.
export function toFrac(x, maxDen = 360) {
  if (!Number.isFinite(x)) return null;
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  let h0 = 0, h1 = 1, k0 = 1, k1 = 0, v = ax;
  for (let i = 0; i < 24; i++) {
    const a = Math.floor(v);
    const h2 = a * h1 + h0;
    const k2 = a * k1 + k0;
    if (k2 > maxDen) break;
    h0 = h1; h1 = h2; k0 = k1; k1 = k2;
    if (Math.abs(ax - h1 / k1) < 1e-11 * Math.max(1, ax)) return { p: sign * h1, q: k1 };
    const frac = v - a;
    if (frac < 1e-13) break;
    v = 1 / frac;
  }
  return null;
}

const terminates = (q) => {
  while (q % 2 === 0) q /= 2;
  while (q % 5 === 0) q /= 5;
  return q === 1;
};

function termToAst(c, f) {
  const top = [];
  const bot = [];
  for (const { a, p } of f.values()) {
    const base = Math.abs(p) === 1 ? a.ast : bin('^', a.ast, num(Math.abs(p)));
    (p > 0 ? top : bot).push(base);
  }
  const fr = toFrac(c);
  let lead = c;
  if (fr && fr.q !== 1 && (fr.p === 1 || !terminates(fr.q))) {
    lead = fr.p;
    bot.unshift(num(fr.q));
  }
  if (lead !== 1 || !top.length) top.unshift(num(lead));
  const prod = (xs) => xs.reduce((a, b) => bin('*', a, b));
  return bot.length ? bin('/', prod(top), prod(bot)) : prod(top);
}

function joinTerms(terms) {
  if (!terms.length) return num(0);
  const list = [...terms];
  const firstPos = list.findIndex((t) => t.c > 0);
  if (firstPos > 0) list.unshift(...list.splice(firstPos, 1));
  let out = null;
  for (const t of list) {
    const body = termToAst(Math.abs(t.c), t.f);
    if (!out) out = t.c < 0 ? (body.t === 'num' ? num(-body.v) : neg(body)) : body;
    else out = bin(t.c < 0 ? '-' : '+', out, body);
  }
  return out;
}

const gcd = (a, b) => { a = Math.abs(a); b = Math.abs(b); while (b) [a, b] = [b, a % b]; return a; };

// Pull a factor shared by every term out front: `W/2 - pad/2` -> `(W - pad)/2`.
function factored(terms, useAtoms, useNum) {
  const common = new Map();
  if (useAtoms) {
    for (const [k, v] of terms[0].f) {
      let p = v.p;
      for (const t of terms) {
        const o = t.f.get(k);
        if (!o || Math.sign(o.p) !== Math.sign(p)) { p = 0; break; }
        p = p > 0 ? Math.min(p, o.p) : Math.max(p, o.p);
      }
      if (p !== 0) common.set(k, { a: v.a, p });
    }
  }
  let g = 1;
  if (useNum) {
    const frs = terms.map((t) => toFrac(t.c));
    if (frs.every(Boolean)) {
      const n = frs.reduce((a, fr) => gcd(a, fr.p), 0);
      const d = frs.reduce((a, fr) => (a * fr.q) / gcd(a, fr.q), 1);
      g = n / d;
    }
  }
  if (!common.size && g === 1) return null;
  const inv = invTerm({ c: g, f: common });
  const inner = new Map();
  for (const t of terms) addTerm(inner, mulTerm(t, inv));
  if (inner.size < 2) return null;
  const allNeg = [...inner.values()].every((t) => t.c < 0);
  const innerAst = joinTerms(allNeg ? [...scale(inner, -1).values()] : [...inner.values()]);
  const outer = { c: allNeg ? -g : g, f: new Map(common) };
  const a = { key: '#inner', ast: innerAst };
  outer.f.set(a.key, { a, p: 1 });
  return joinTerms([outer]);
}

export function cost(ast) {
  switch (ast.t) {
    case 'num': case 'var': return 1;
    case 'ref': return 1 + (ast.args ? ast.args.reduce((s, a) => s + cost(a), 0) : 0);
    case 'call': return 1 + ast.args.reduce((s, a) => s + cost(a), 0);
    case 'neg': return 1 + cost(ast.a);
    case 'bin': return 1 + cost(ast.a) + cost(ast.b);
  }
  return 1;
}

function sumToAst(s) {
  const terms = [...s.values()];
  let best = joinTerms(terms);
  if (terms.length < 2) return best;
  let bestCost = cost(best);
  for (const [atoms, nums] of [[true, true], [true, false], [false, true]]) {
    const cand = factored(terms, atoms, nums);
    if (!cand) continue;
    const c = cost(cand);
    if (c < bestCost) { best = cand; bestCost = c; }
  }
  return best;
}

const cache = new WeakMap();

export function simplify(ast) {
  const hit = cache.get(ast);
  if (hit) return hit;
  let best = null;
  let bestCost = Infinity;
  for (const mode of ['none', 'num', 'full']) {
    const cand = sumToAst(norm(ast, mode));
    const c = cost(cand);
    if (c < bestCost) { best = cand; bestCost = c; }
  }
  cache.set(ast, best);
  cache.set(best, best);
  return best;
}

// Split `expr` into `base + offset` where base is a single reference with
// coefficient 1 accepted by `pick`. Used to draw a constraint as a dimension.
export function splitBase(ast, pick) {
  const s = norm(ast, 'num');
  for (const [k, t] of s) {
    if (t.c !== 1 || t.f.size !== 1) continue;
    const { a, p } = t.f.values().next().value;
    if (p !== 1 || a.ast.t !== 'ref' || !pick(a.ast)) continue;
    const rest = new Map(s);
    rest.delete(k);
    return { base: a.ast, offset: simplify(sumToAst(rest)) };
  }
  return null;
}

// Write `ast` as  sum(coef_u * u) + rest  over the unknowns picked out by
// `isUnknown` (a predicate on variable names). Returns null when the
// expression is not linear in them (an unknown squared, multiplied by another
// unknown, or buried inside a function or a denominator).
export function linearize(ast, isUnknown) {
  const s = norm(ast, 'full');
  const has = (a) => {
    let hit = false;
    const go = (n) => {
      if (n.t === 'var' && isUnknown(n.name)) hit = true;
      if (n.args) n.args.forEach(go);
      if (n.t === 'neg') go(n.a);
      if (n.t === 'bin') { go(n.a); go(n.b); }
    };
    go(a);
    return hit;
  };
  const parts = new Map();
  const rest = new Map();
  for (const t of s.values()) {
    let u = null;
    for (const [k, { a, p }] of t.f) {
      if (a.ast.t === 'var' && isUnknown(a.ast.name)) {
        if (u || p !== 1) return null;
        u = k;
      } else if (has(a.ast)) return null;
    }
    if (!u) { addTerm(rest, { c: t.c, f: t.f }); continue; }
    const f = new Map(t.f);
    f.delete(u);
    if (!parts.has(u)) parts.set(u, new Map());
    addTerm(parts.get(u), { c: t.c, f });
  }
  const coefs = new Map();
  for (const [u, m] of parts) if (m.size) coefs.set(u, sumToAst(m));
  return { coefs, rest: sumToAst(rest) };
}
