// Expression language: tokenizer, parser, printer.
//
// AST nodes
//   {t:'num', v}
//   {t:'var', name}                 free identifier (variable, parameter or output symbol)
//   {t:'ref', obj, prop, args?}     member access on an object: box.x1, grid.cellX(2)
//   {t:'call', fn, args}            function call: min(a, b), myFn(i)
//   {t:'bin', op, a, b}             + - * / % ^
//   {t:'neg', a}

export class ExprError extends Error {
  constructor(msg, pos = 0) { super(msg); this.pos = pos; }
}

export const BUILTINS = {
  min: { fn: Math.min, min: 1, max: Infinity },
  max: { fn: Math.max, min: 1, max: Infinity },
  abs: { fn: Math.abs, min: 1, max: 1 },
  floor: { fn: Math.floor, min: 1, max: 1 },
  ceil: { fn: Math.ceil, min: 1, max: 1 },
  round: { fn: Math.round, min: 1, max: 1 },
  sqrt: { fn: Math.sqrt, min: 1, max: 1 },
  pow: { fn: Math.pow, min: 2, max: 2 },
  clamp: { fn: (x, lo, hi) => Math.min(Math.max(x, lo), hi), min: 3, max: 3 },
};

export const num = (v) => ({ t: 'num', v });
export const sym = (name) => ({ t: 'var', name });
export const ref = (obj, prop, args) => (args ? { t: 'ref', obj, prop, args } : { t: 'ref', obj, prop });
export const bin = (op, a, b) => ({ t: 'bin', op, a, b });
export const add = (a, b) => bin('+', a, b);
export const sub = (a, b) => bin('-', a, b);
export const mul = (a, b) => bin('*', a, b);
export const div = (a, b) => bin('/', a, b);
export const neg = (a) => ({ t: 'neg', a });

export function tokenize(src) {
  const toks = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\n') { i++; continue; }
    if ((c >= '0' && c <= '9') || (c === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      let j = i;
      while (j < n && src[j] >= '0' && src[j] <= '9') j++;
      if (src[j] === '.') { j++; while (j < n && src[j] >= '0' && src[j] <= '9') j++; }
      toks.push({ k: 'num', v: parseFloat(src.slice(i, j)), s: i, e: j });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
      toks.push({ k: 'id', v: src.slice(i, j), s: i, e: j });
      i = j;
      continue;
    }
    if ('+-*/%^(),.'.includes(c)) { toks.push({ k: 'op', v: c, s: i, e: i + 1 }); i++; continue; }
    throw new ExprError(`Unexpected "${c}"`, i);
  }
  return toks;
}

export function parse(src) {
  const toks = tokenize(String(src));
  if (!toks.length) throw new ExprError('Empty expression');
  let i = 0;
  const isOp = (v) => i < toks.length && toks[i].k === 'op' && toks[i].v === v;
  const end = () => (toks[i] ? toks[i].s : String(src).length);
  const expect = (v) => {
    if (!isOp(v)) throw new ExprError(`Expected "${v}"`, end());
    i++;
  };
  const args = () => {
    const out = [];
    expect('(');
    if (!isOp(')')) {
      out.push(expr());
      while (isOp(',')) { i++; out.push(expr()); }
    }
    expect(')');
    return out;
  };
  function expr() {
    let a = term();
    while (isOp('+') || isOp('-')) { const op = toks[i++].v; a = bin(op, a, term()); }
    return a;
  }
  function term() {
    let a = unary();
    while (isOp('*') || isOp('/') || isOp('%')) { const op = toks[i++].v; a = bin(op, a, unary()); }
    return a;
  }
  function unary() {
    if (isOp('-')) { i++; return neg(unary()); }
    if (isOp('+')) { i++; return unary(); }
    return power();
  }
  function power() {
    const base = primary();
    if (isOp('^')) { i++; return bin('^', base, unary()); }
    return base;
  }
  function primary() {
    const t = toks[i];
    if (!t) throw new ExprError('Unexpected end', String(src).length);
    if (t.k === 'num') { i++; return num(t.v); }
    if (t.k === 'id') {
      i++;
      if (isOp('(')) return { t: 'call', fn: t.v, args: args() };
      if (isOp('.')) {
        i++;
        const p = toks[i];
        if (!p || p.k !== 'id') throw new ExprError(`Expected a property after "${t.v}."`, end());
        i++;
        return isOp('(') ? ref(t.v, p.v, args()) : ref(t.v, p.v);
      }
      return sym(t.v);
    }
    if (isOp('(')) { i++; const e = expr(); expect(')'); return e; }
    throw new ExprError(`Unexpected "${t.v}"`, t.s);
  }
  const out = expr();
  if (i < toks.length) throw new ExprError(`Unexpected "${toks[i].v}"`, toks[i].s);
  return out;
}

export function fmtNum(v, digits = 6) {
  if (!Number.isFinite(v)) return String(v);
  const r = Number(v.toFixed(digits));
  return Object.is(r, -0) ? '0' : String(r);
}

const PREC = { '+': 1, '-': 1, '*': 2, '/': 2, '%': 2, '^': 4 };

// Print an AST. `o` customises leaves and calls so the same printer serves the
// editor syntax and each output language.
export function print(ast, o = {}) {
  const pnum = o.num || ((v) => fmtNum(v));
  const go = (n, min) => {
    switch (n.t) {
      case 'num': {
        const s = pnum(n.v);
        return n.v < 0 && min > 1 ? `(${s})` : s;
      }
      case 'var': return o.sym ? o.sym(n.name) : n.name;
      case 'ref': {
        const a = n.args ? n.args.map((x) => go(x, 0)) : null;
        if (o.ref) return o.ref(n, a);
        return `${n.obj}.${n.prop}${a ? `(${a.join(', ')})` : ''}`;
      }
      case 'call': {
        const a = n.args.map((x) => go(x, 0));
        return o.call ? o.call(n.fn, a) : `${n.fn}(${a.join(', ')})`;
      }
      case 'neg': {
        const s = '-' + go(n.a, 3);
        return min > 2 ? `(${s})` : s;
      }
      case 'bin': {
        if (n.op === '^' && o.pow) {
          const r = o.pow(n, go);
          if (r != null) return min > 4 ? `(${r})` : r;
        }
        const p = PREC[n.op];
        const rightMin = n.op === '+' || n.op === '*' ? p : p + 0.5;
        const leftMin = n.op === '^' ? p + 0.5 : p;
        const l = go(n.a, leftMin);
        const r = go(n.b, n.op === '^' ? p : rightMin);
        const opStr = n.op === '%' && o.mod ? o.mod : n.op === '^' && o.powOp ? o.powOp : n.op;
        const s = p === 1 || n.op === '%' ? `${l} ${opStr} ${r}` : `${l}${opStr}${r}`;
        return p < min ? `(${s})` : s;
      }
    }
    throw new Error('bad node');
  };
  return go(ast, 0);
}

// Rebuild a tree bottom-up. `f` may return a replacement for a node (which is
// then left alone) or undefined to recurse into it.
export function transform(ast, f) {
  const r = f(ast);
  if (r !== undefined) return r;
  switch (ast.t) {
    case 'num': case 'var': return ast;
    case 'ref': return ast.args ? { ...ast, args: ast.args.map((a) => transform(a, f)) } : ast;
    case 'call': return { ...ast, args: ast.args.map((a) => transform(a, f)) };
    case 'neg': return neg(transform(ast.a, f));
    case 'bin': return bin(ast.op, transform(ast.a, f), transform(ast.b, f));
  }
  return ast;
}

export function walk(ast, f) {
  f(ast);
  if (ast.args) ast.args.forEach((a) => walk(a, f));
  if (ast.t === 'neg') walk(ast.a, f);
  if (ast.t === 'bin') { walk(ast.a, f); walk(ast.b, f); }
}

// True when the tree has no symbols at all (a constant expression).
export function isConst(ast) {
  let ok = true;
  walk(ast, (n) => { if (n.t === 'var' || n.t === 'ref' || (n.t === 'call' && !BUILTINS[n.fn])) ok = false; });
  return ok;
}

export function constValue(ast) {
  switch (ast.t) {
    case 'num': return ast.v;
    case 'neg': return -constValue(ast.a);
    case 'call': return BUILTINS[ast.fn].fn(...ast.args.map(constValue));
    case 'bin': return applyBin(ast.op, constValue(ast.a), constValue(ast.b));
  }
  return NaN;
}

export function applyBin(op, a, b) {
  switch (op) {
    case '+': return a + b;
    case '-': return a - b;
    case '*': return a * b;
    case '/': return a / b;
    case '%': return a % b;
    case '^': return Math.pow(a, b);
  }
  return NaN;
}

// Rename an identifier everywhere it is used as a variable or object name
// (never as a property), keeping the user's own formatting intact.
export function renameIdent(src, from, to) {
  let toks;
  try { toks = tokenize(src); } catch { return src; }
  let out = '';
  let last = 0;
  toks.forEach((t, i) => {
    const afterDot = i > 0 && toks[i - 1].k === 'op' && toks[i - 1].v === '.';
    if (t.k === 'id' && t.v === from && !afterDot) {
      out += src.slice(last, t.s) + to;
      last = t.e;
    }
  });
  return out + src.slice(last);
}

// Rename several identifiers at once (so a -> b and b -> c do not chain).
export function renameMany(src, map) {
  let toks;
  try { toks = tokenize(src); } catch { return src; }
  let out = '';
  let last = 0;
  toks.forEach((t, i) => {
    const afterDot = i > 0 && toks[i - 1].k === 'op' && toks[i - 1].v === '.';
    if (t.k === 'id' && !afterDot && map.has(t.v)) {
      out += src.slice(last, t.s) + map.get(t.v);
      last = t.e;
    }
  });
  return out + src.slice(last);
}

export const isIdent = (s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s);
