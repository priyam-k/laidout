// Formula generation: turn the constraint graph into clean assignments.
//
// level
//   'flat'    every formula in terms of input variables only
//   'auto'    guides, guide boxes, frames and layout containers (and derived
//             variables) become named intermediates where they are used;
//             references to ordinary shapes are folded in
//   'chain'   every reference is kept, shapes build on each other

import { parse, print, transform, num, mul, div, fmtNum, BUILTINS } from './expr.js';
import { simplify } from './simplify.js';
import { roleOf, deriveRole, canonAnchor, FNS, isBox, isNumeric, TEXT_AX, TEXT_AY } from './model.js';

export const DEFAULTS = {
  level: 'auto', rectFmt: 'xywh', circFmt: 'cr', lang: 'js', naming: 'snake', inputs: true,
  round: false, // whole pixels: exported values are rounded (and typed int where the language has types)
  wrap: false, fnName: 'layout', // wrap everything in a function of the inputs
  tpl: { rect: '', circle: '', line: '', text: '' }, // one draw call per shape, e.g. "ctx.fillRect({x}, {y}, {w}, {h});"
};

export const tplKind = (s) => (['rect', 'circle', 'line', 'text'].includes(s.type) ? s.type : null);

const RECT_FMT = {
  xywh: [['x0', 'x'], ['y0', 'y'], ['w', 'w'], ['h', 'h']],
  xyxy: [['x0', 'x0'], ['y0', 'y0'], ['x1', 'x1'], ['y1', 'y1']],
  cxywh: [['cx', 'cx'], ['cy', 'cy'], ['w', 'w'], ['h', 'h']],
};
const CIRC_FMT = {
  cr: [['cx', 'cx'], ['cy', 'cy'], ['r', 'r']],
  bbox: [['x0', 'x'], ['y0', 'y'], ['d', 'd']],
};
const SPECIAL = { stack: ['unit', 'space', 'free'], grid: ['cellW', 'cellH', 'cols', 'rows'] };
const GUIDE_LIKE = new Set(['vguide', 'hguide', 'gbox', 'frame', 'stack', 'grid']);
const DEFAULT_EXPORT = { rect: true, line: true, text: true, circle: true, grid: true };
// a line is exported by its two end points, whatever the box format
const LINE_FMT = [['x0', 'x0'], ['y0', 'y0'], ['x1', 'x1'], ['y1', 'y1']];
const LINE_FLIP = [['x0', 'x0'], ['y1', 'y0'], ['x1', 'x1'], ['y0', 'y1']];
const NEVER = new Set(['eq']);

export const isExported = (s) => !NEVER.has(s.type) && (s.export ?? !!DEFAULT_EXPORT[s.type]);

const isAtom = (a) => a.t === 'num' || a.t === 'var';

class Cycle extends Error {}

export function generate(engine, options = {}) {
  let o = { ...DEFAULTS, ...options };
  let res = build(engine, o);
  if (res.groupCycle && o.naming === 'object') {
    res = build(engine, { ...o, naming: 'snake' });
    res.lines.unshift({ text: `${comment(o.lang)} objects depend on each other — using flat names`, kind: 'note' });
  }
  res.text = res.lines.map((l) => l.text).join('\n');
  return res;
}

const comment = (lang) => (lang === 'py' || lang === 'plain' ? '#' : '//');

function build(engine, o) {
  const { doc } = engine;
  const level = o.level;
  const formulas = new Map(); // key -> {ast, deps:Set<key>, err}
  const busy = new Set();
  const needed = new Set();
  let cur = null; // deps collector for the formula being built

  const format = (s) => {
    if (s.type === 'line') return s.flip ? LINE_FLIP : LINE_FMT;
    // a text is exported as the point it is drawn from, plus its font size
    if (s.type === 'text') return [[TEXT_AX[s.ax] || 'x0', 'x'], [TEXT_AY[s.ay] || 'y0', 'y'], ['size', 'size']];
    if (isBox(s)) return RECT_FMT[o.rectFmt];
    if (s.type === 'circle') return CIRC_FMT[o.circFmt];
    if (s.type === 'vguide') return [['x', '']];
    if (s.type === 'hguide') return [['y', '']];
    return [['value', '']];
  };
  const labelOf = (s, anchor) => {
    const f = format(s).find(([a]) => a === anchor);
    return f ? f[1] : anchor;
  };
  const symName = (s, label) => {
    if (!label) return s.name;
    if (o.naming === 'object' && o.lang === 'c' && FNS[s.type]?.[label]) return `${s.name}_${label}`;
    if (o.naming === 'object') return `${s.name}.${label}`;
    if (o.naming === 'camel') {
      const c = s.name + label[0].toUpperCase() + label.slice(1);
      if (!engine.vars.has(c) && !engine.byName.has(c)) return c;
    }
    return `${s.name}_${label}`;
  };
  const ikey = (s, anchor) => `${s.id}:${anchor}`;
  const use = (key) => { needed.add(key); cur?.add(key); };

  // Formula for one emitted quantity, in output symbols.
  const compute = (key, make) => {
    const hit = formulas.get(key);
    if (hit) return hit;
    if (busy.has(key)) throw new Cycle();
    busy.add(key);
    const saved = cur;
    cur = new Set();
    let out;
    try {
      out = { ast: simplify(make()), deps: cur };
    } catch (e) {
      if (e instanceof Cycle) throw e;
      out = { err: e.message, deps: cur };
    } finally {
      busy.delete(key);
      cur = saved;
    }
    formulas.set(key, out);
    return out;
  };
  const formula = (s, anchor) => compute(ikey(s, anchor), () => {
    const fn = FNS[s.type]?.[anchor];
    const ctx = { self: s, params: fn || [], depth: 0 };
    return resolve(fn ? engine.fnDef(s, anchor).body : engine.def(s, anchor), ctx);
  });
  const varFormula = (v) => compute('var:' + v.name, () => resolve(engine.parse(v.expr), { self: null, params: v.params || [], depth: 0 }));

  // Symbol for an emitted quantity. In auto mode a trivial alias (`a = pad`)
  // is replaced by what it stands for instead of being emitted.
  const itemSym = (s, anchor) => {
    const f = formula(s, anchor);
    if (f.err) throw new Error(f.err);
    if (level === 'auto' && isAtom(f.ast) && !isExported(s)) {
      f.deps.forEach((d) => cur?.add(d));
      return f.ast;
    }
    use(ikey(s, anchor));
    return { t: 'var', name: symName(s, labelOf(s, anchor)) };
  };

  // `shape.anchor` written using only the quantities the shape emits.
  const express = (s, anchor) => {
    const fmt = format(s);
    if (fmt.some(([a]) => a === anchor) || SPECIAL[s.type]?.includes(anchor)) return itemSym(s, anchor);
    if (s.type === 'circle' && (anchor === 'r' || anchor === 'd')) {
      const have = fmt.some(([a]) => a === 'r') ? 'r' : 'd';
      const base = itemSym(s, have);
      return have === 'r' ? mul(num(2), base) : div(base, num(2));
    }
    const r = roleOf(anchor);
    const slots = {};
    for (const [a] of fmt) {
      const ra = roleOf(a);
      if (ra && ra.axis === r.axis) slots[ra.role] = itemSym(s, a);
    }
    if (s.type === 'circle') slots.size = fmt.some(([a]) => a === 'r') ? mul(num(2), itemSym(s, 'r')) : itemSym(s, 'd');
    return deriveRole(slots, r.role);
  };

  const substParams = (body, params, args) => transform(body, (m) => {
    if (m.t !== 'var') return undefined;
    const i = params.indexOf(m.name);
    return i >= 0 ? args[i] : undefined;
  });

  function resolve(ast, ctx) {
    if (ctx.depth > 120) throw new Error('Circular reference');
    const inner = (extra) => ({ ...ctx, ...extra, depth: ctx.depth + 1 });
    return transform(ast, (n) => {
      if (n.t === 'var') {
        if (ctx.params.includes(n.name)) return n;
        const v = engine.vars.get(n.name);
        if (!v) throw new Error(`Unknown name "${n.name}"`);
        if (isNumeric(v.expr) && !v.params?.length) { cur?.add('in:' + v.name); return n; }
        if (level === 'flat') return resolve(engine.parse(v.expr), inner({ self: null, params: [] }));
        let f;
        try { f = varFormula(v); } catch (e) {
          if (e instanceof Cycle) return resolve(engine.parse(v.expr), inner({ self: null, params: [] }));
          throw e;
        }
        if (f.err) throw new Error(f.err);
        if (level === 'auto' && isAtom(f.ast)) { f.deps.forEach((d) => cur?.add(d)); return f.ast; }
        use('var:' + v.name);
        return n;
      }
      if (n.t === 'call') {
        const args = n.args.map((a) => resolve(a, ctx));
        if (BUILTINS[n.fn]) return { ...n, args };
        const v = engine.vars.get(n.fn);
        if (!v?.params?.length) throw new Error(`Unknown function "${n.fn}"`);
        if (level === 'flat') {
          const body = resolve(engine.parse(v.expr), inner({ self: null, params: v.params }));
          return substParams(body, v.params, args);
        }
        varFormula(v);
        use('var:' + v.name);
        return { ...n, args };
      }
      if (n.t === 'ref') {
        const s = engine.byName.get(n.obj);
        if (!s) throw new Error(`Unknown object "${n.obj}"`);
        const a = canonAnchor(s, n.prop);
        if (!a) throw new Error(`${n.obj} has no "${n.prop}"`);
        const self = s === ctx.self;
        const special = SPECIAL[s.type]?.includes(a) || !!FNS[s.type]?.[a];
        const keep = level === 'flat' ? false
          : self ? special && o.naming !== 'object'
          : level === 'chain' || GUIDE_LIKE.has(s.type);
        const fn = FNS[s.type]?.[a];
        if (fn) {
          const args = (n.args || []).map((x) => resolve(x, ctx));
          if (keep) {
            try {
              const f = formula(s, a);
              if (f.err) throw new Error(f.err);
              use(ikey(s, a));
              return { t: 'call', fn: symName(s, a), args };
            } catch (e) { if (!(e instanceof Cycle)) throw e; }
          }
          const body = resolve(engine.fnDef(s, a).body, inner({ self: s, params: fn }));
          return substParams(body, fn, args);
        }
        if (keep && !(s.type === 'text' && !format(s).some(([x]) => x === a))) {
          try { return express(s, a); } catch (e) { if (!(e instanceof Cycle)) throw e; }
        }
        return resolve(engine.def(s, a), inner({ self: s, params: [] }));
      }
      return undefined;
    });
  }

  // ---- what to emit ----
  const outputs = (s) => {
    if (s.type === 'grid') return ['cellW', 'cellH', 'cellX', 'cellY'];
    return format(s).map(([a]) => a);
  };
  for (const s of doc.shapes) {
    if (!isExported(s)) continue;
    for (const a of outputs(s)) {
      try { formula(s, a); } catch { formulas.set(ikey(s, a), { err: 'Circular reference', deps: new Set() }); }
      needed.add(ikey(s, a));
    }
    if (s.type === 'grid' && s.export === true) for (const [a] of format(s)) { try { formula(s, a); } catch { /* cycle */ } needed.add(ikey(s, a)); }
  }

  // ---- draw templates: what each {placeholder} stands for ----
  const tplOf = (s) => (isExported(s) && tplKind(s) ? (o.tpl?.[tplKind(s)] || '').trim() : '');
  const tplKey = (s, k) => `tpl:${s.id}:${k}`;
  for (const s of doc.shapes) {
    const t = tplOf(s);
    if (!t) continue;
    for (const [, k] of t.matchAll(/\{(\w+)\}/g)) {
      if (k === 'name' || k === 'text') continue;
      const a = format(s).find(([, label]) => label === k)?.[0] ?? canonAnchor(s, k);
      if (!a) continue;
      try {
        compute(tplKey(s, k), () => {
          if (format(s).some(([x]) => x === a)) return itemSym(s, a);
          if (s.type !== 'text') { try { return express(s, a); } catch (e) { if (e instanceof Cycle) throw e; } }
          return resolve(engine.def(s, a), { self: s, params: [], depth: 0 });
        });
        needed.add(tplKey(s, k));
      } catch { /* circular: the placeholder is left as written */ }
    }
  }

  // ---- order: entities in document order, dependencies first ----
  const entities = [];
  for (const v of doc.vars) if (needed.has('var:' + v.name)) entities.push({ kind: 'var', v, keys: ['var:' + v.name] });
  for (const s of doc.shapes) {
    const order = [...format(s).map(([a]) => a), ...(SPECIAL[s.type] || []), ...Object.keys(FNS[s.type] || {})];
    const keys = order.map((a) => ikey(s, a)).filter((k) => needed.has(k));
    if (keys.length) entities.push({ kind: 'shape', s, keys, anchors: order.filter((a) => needed.has(ikey(s, a))) });
  }
  const owner = new Map();
  entities.forEach((e) => e.keys.forEach((k) => owner.set(k, e)));

  let groupCycle = false;
  const sorted = [];
  const state = new Map();
  const visit = (e) => {
    if (state.get(e) === 2) return;
    if (state.get(e) === 1) { groupCycle = true; return; }
    state.set(e, 1);
    for (const k of e.keys) for (const d of formulas.get(k)?.deps || []) {
      const dep = owner.get(d);
      if (dep && dep !== e) visit(dep);
    }
    state.set(e, 2);
    sorted.push(e);
  };
  entities.forEach(visit);

  let units = sorted.map((e) => ({ e, keys: e.keys }));
  if (groupCycle) {
    // Fall back to ordering individual quantities.
    units = [];
    const done = new Set();
    const go = (k) => {
      if (done.has(k) || !owner.has(k)) return;
      done.add(k);
      for (const d of formulas.get(k)?.deps || []) go(d);
      const last = units[units.length - 1];
      if (last && last.e === owner.get(k)) last.keys.push(k);
      else units.push({ e: owner.get(k), keys: [k] });
    };
    entities.forEach((e) => e.keys.forEach(go));
  }

  // ---- print ----
  const L = language(o.lang);
  const P = (ast) => print(ast, L.printer);
  const lines = [];
  const blank = () => { if (lines.length && lines[lines.length - 1].text !== '') lines.push({ text: '' }); };

  const usedInputs = new Set();
  for (const k of needed) for (const d of formulas.get(k)?.deps || []) if (d.startsWith('in:')) usedInputs.add(d.slice(3));
  const ins = doc.vars.filter((v) => !v.params?.length && isNumeric(v.expr));
  // Whole pixels: is this expression already a whole number?
  const intNames = new Set();
  const wholeFns = new Set(['floor', 'ceil', 'round']), passFns = new Set(['min', 'max', 'abs', 'clamp']);
  const fractional = (n) => {
    if (n.t === 'num') return !Number.isInteger(n.v);
    if (n.t === 'var') {
      const v = engine.vars.get(n.name);
      // inputs are declared float where the language has types
      if (v && isNumeric(v.expr) && !v.params?.length) return !!L.typed || !(Number.isInteger(parseFloat(v.expr)) && Number.isInteger(v.step ?? 1));
      return !intNames.has(n.name);
    }
    if (n.t === 'neg') return fractional(n.a);
    if (n.t === 'bin') return n.op === '/' || fractional(n.a) || fractional(n.b);
    if (n.t === 'call') return wholeFns.has(n.fn) ? false : passFns.has(n.fn) ? n.args.some(fractional) : true;
    return true;
  };
  const whole = (ast, body) => (fractional(ast) ? L.round(body) : body);
  const returns = [];

  if (o.inputs && !o.wrap) {
    if (ins.length) {
      lines.push({ text: `${L.c} inputs`, kind: 'comment' });
      for (const v of ins) lines.push({ text: L.assign(v.name, P(simplify(parse(v.expr)))), kind: 'input', varName: v.name, unused: !usedInputs.has(v.name) });
    }
  }

  let prevMulti = true;
  for (const u of units) {
    const { e } = u;
    const multi = u.keys.length > 1;
    if (multi || prevMulti) blank();
    prevMulti = multi;
    if (e.kind === 'var') {
      const f = formulas.get(u.keys[0]);
      const text = f.err ? `${L.c} ${e.v.name}: ${f.err}`
        : e.v.params?.length ? L.func(e.v.name, e.v.params, P(f.ast)) : L.assign(e.v.name, P(f.ast));
      lines.push({ text, varName: e.v.name });
      continue;
    }
    const s = e.s;
    const items = u.keys.map((k) => {
      const anchor = k.slice(k.indexOf(':') + 1);
      const f = formulas.get(k);
      return { anchor, label: labelOf(s, anchor), f, fn: FNS[s.type]?.[anchor] };
    });
    const asObject = o.naming === 'object' && !groupCycle && items.some((it) => it.label);
    const px = o.round && isExported(s);
    if (asObject) {
      const fields = items.filter((it) => !it.f.err).map((it) => ({ label: it.label, params: it.fn, body: px ? whole(it.f.ast, P(it.f.ast)) : P(it.f.ast) }));
      if (px) for (const it of items) intNames.add(`${s.name}.${it.label}`);
      if (isExported(s)) returns.push(s.name);
      for (const it of items) if (it.f.err) lines.push({ text: `${L.c} ${s.name}.${it.label}: ${it.f.err}`, shape: s.id });
      for (const text of L.object(s.name, fields, s.type)) lines.push({ text, shape: s.id });
      continue;
    }
    for (const it of items) {
      const name = symName(s, it.label);
      const body = it.f.err ? '' : P(it.f.ast);
      const text = it.f.err ? `${L.c} ${name}: ${it.f.err}`
        : it.fn ? L.func(name, it.fn, px ? whole(it.f.ast, body) : body)
        : px ? (L.typed ? L.assignInt(name, whole(it.f.ast, body)) : L.assign(name, whole(it.f.ast, body)))
        : L.assign(name, body);
      if (px) intNames.add(name);
      if (!it.f.err && isExported(s)) returns.push(name);
      lines.push({ text, shape: s.id });
    }
  }

  // ---- draw calls, back to front ----
  let drew = false;
  for (const s of doc.shapes) {
    const t = tplOf(s);
    if (!t) continue;
    if (!drew) { blank(); lines.push({ text: `${L.c} draw`, kind: 'comment' }); drew = true; }
    const text = t.replace(/\{(\w+)\}/g, (m, k) => {
      if (k === 'name') return s.name;
      if (k === 'text') return JSON.stringify(s.text ?? '');
      const f = formulas.get(tplKey(s, k));
      if (!f || f.err) return m;
      const body = P(f.ast);
      return o.round && fractional(f.ast) ? L.round(body) : body;
    });
    lines.push({ text, shape: s.id });
  }

  if (o.wrap) {
    const params = ins.filter((v) => usedInputs.has(v.name)).map((v) => ({ name: v.name, value: P(simplify(parse(v.expr))) }));
    while (lines.length && lines[lines.length - 1].text === '') lines.pop();
    const { open, close, ret, pad } = L.wrap(/^[A-Za-z_]\w*$/.test(o.fnName || '') ? o.fnName : 'layout', params);
    for (const l of lines) if (l.text) l.text = pad + l.text.replace(/\n/g, `\n${pad}`);
    lines.unshift({ text: open });
    if (!drew && ret && returns.length) {
      const one = ret(returns);
      lines.push(...(pad.length + one.length <= 92 ? [one] : ret(returns, pad).split('\n')).map((text, i) => ({ text: (i ? '' : pad) + text })));
    }
    if (close) lines.push({ text: close });
  }
  while (lines.length && lines[lines.length - 1].text === '') lines.pop();
  return { lines, groupCycle };
}

// ---- languages -------------------------------------------------------------

const smallPow = (n, go) => {
  if (n.b.t === 'num' && (n.b.v === 2 || n.b.v === 3) && (n.a.t === 'var' || n.a.t === 'ref')) {
    const s = go(n.a, 5);
    return Array(n.b.v).fill(s).join('*');
  }
  return null;
};

const expandClamp = (fn, a, map) => {
  if (fn === 'clamp') return `${map.min}(${map.max}(${a[0]}, ${a[1]}), ${a[2]})`;
  return `${map[fn] || fn}(${a.join(', ')})`;
};

function language(lang) {
  const oneLine = (parts, open, close) => {
    const s = `${open} ${parts.join(', ')} ${close}`;
    return s.length <= 76 ? [s] : null;
  };
  if (lang === 'js') {
    const m = { min: 'Math.min', max: 'Math.max', abs: 'Math.abs', floor: 'Math.floor', ceil: 'Math.ceil', round: 'Math.round', sqrt: 'Math.sqrt', pow: 'Math.pow' };
    return {
      c: '//',
      round: (e) => `Math.round(${e})`,
      wrap: (n, ps) => ({
        open: `function ${n}(${ps.map((p) => `${p.name} = ${p.value}`).join(', ')}) {`, close: '}', pad: '  ',
        ret: (names, pad) => (pad ? `return {\n${names.map((x) => `${pad}  ${x},`).join('\n')}\n${pad}};` : `return { ${names.join(', ')} };`),
      }),
      printer: { call: (fn, a) => expandClamp(fn, a, m), pow: smallPow, powOp: '**' },
      assign: (n, e) => `const ${n} = ${e};`,
      func: (n, p, e) => `const ${n} = (${p.join(', ')}) => ${e};`,
      object: (n, fields) => {
        const parts = fields.map((f) => `${f.label}: ${f.params ? `(${f.params.join(', ')}) => ` : ''}${f.body}`);
        const one = oneLine(parts, `const ${n} = {`, '};');
        return one || [`const ${n} = {`, ...parts.map((p) => `  ${p},`), '};'];
      },
    };
  }
  if (lang === 'py') {
    const m = { floor: 'math.floor', ceil: 'math.ceil', sqrt: 'math.sqrt' };
    return {
      c: '#',
      round: (e) => `round(${e})`,
      wrap: (n, ps) => ({
        open: `def ${n}(${ps.map((p) => `${p.name}=${p.value}`).join(', ')}):`, close: '', pad: '    ',
        ret: (names, pad) => (pad ? `return dict(\n${names.map((x) => `${pad}    ${x}=${x},`).join('\n')}\n${pad})` : `return dict(${names.map((x) => `${x}=${x}`).join(', ')})`),
      }),
      printer: { call: (fn, a) => expandClamp(fn, a, { min: 'min', max: 'max', ...m }), pow: smallPow, powOp: '**' },
      assign: (n, e) => `${n} = ${e}`,
      func: (n, p, e) => `def ${n}(${p.join(', ')}): return ${e}`,
      object: (n, fields) => {
        const parts = fields.map((f) => `${f.label}=${f.params ? `lambda ${f.params.join(', ')}: ` : ''}${f.body}`);
        const s = `${n} = SimpleNamespace(${parts.join(', ')})`;
        return s.length <= 76 ? [s] : [`${n} = SimpleNamespace(`, ...parts.map((p) => `    ${p},`), ')'];
      },
    };
  }
  if (lang === 'java') {
    const cast = new Set(['floor', 'ceil', 'sqrt', 'pow']);
    const call = (fn, a) => {
      if (fn === 'clamp') return `Math.min(Math.max(${a[0]}, ${a[1]}), ${a[2]})`;
      if (BUILTINS[fn]) return `${cast.has(fn) ? '(float) ' : ''}Math.${fn}(${a.join(', ')})`;
      // members of an object are methods; standalone functions are lambdas
      return fn.includes('.') ? `${fn}(${a.join(', ')})` : `${fn}.apply(${a.join(', ')})`;
    };
    const lambda = (p) => (p.length === 1 ? 'java.util.function.IntFunction<Float>' : p.length === 2 ? 'java.util.function.BiFunction<Integer, Integer, Float>' : null);
    return {
      c: '//',
      typed: true,
      round: (e) => `Math.round(${e})`,
      assignInt: (n, e) => `int ${n} = ${e};`,
      wrap: (n, ps) => ({ open: `static void ${n}(${ps.map((p) => `float ${p.name}`).join(', ')}) {`, close: '}', pad: '  ', ret: null }),
      printer: {
        call,
        pow: (n, go) => smallPow(n, go) ?? `(float) Math.pow(${go(n.a, 0)}, ${go(n.b, 0)})`,
        num: (v) => (Number.isInteger(v) ? fmtNum(v) : `${fmtNum(v)}f`),
      },
      assign: (n, e) => `float ${n} = ${e};`,
      func: (n, p, e) => (lambda(p) ? `${lambda(p)} ${n} = (${p.join(', ')}) -> (float) (${e});` : `// ${n}(${p.join(', ')}) = ${e}`),
      object: (n, fields) => {
        const data = fields.filter((f) => !f.params).map((f) => `${f.label} = ${f.body}`);
        const fns = fields.filter((f) => f.params).map((f) => `float ${f.label}(${f.params.map((x) => `int ${x}`).join(', ')}) { return ${f.body}; }`);
        const body = [...(data.length ? [`float ${data.join(', ')};`] : []), ...fns];
        const one = `var ${n} = new Object() { ${body.join(' ')} };`;
        if (one.length <= 92) return [one];
        return [`var ${n} = new Object() {`, ...(data.length ? [`  float ${data.join(',\n      ')};`] : []), ...fns.map((f) => `  ${f}`), '};'].join('\n').split('\n');
      },
    };
  }
  if (lang === 'c') {
    const m = { min: 'fminf', max: 'fmaxf', abs: 'fabsf', floor: 'floorf', ceil: 'ceilf', round: 'roundf', sqrt: 'sqrtf', pow: 'powf' };
    return {
      c: '//',
      typed: true,
      round: (e) => `(int) roundf(${e})`,
      assignInt: (n, e) => `int ${n} = ${e};`,
      wrap: (n, ps) => ({ open: `static void ${n}(${ps.map((p) => `float ${p.name}`).join(', ')}) {`, close: '}', pad: '  ', ret: null }),
      printer: {
        call: (fn, a) => expandClamp(fn, a, m),
        pow: (n, go) => smallPow(n, go) ?? `powf(${go(n.a, 0)}, ${go(n.b, 0)})`,
        num: (v) => (Number.isInteger(v) ? fmtNum(v) : `${fmtNum(v)}f`),
      },
      assign: (n, e) => `float ${n} = ${e};`,
      func: (n, p, e) => `static inline float ${n}(${p.map((x) => `int ${x}`).join(', ')}) { return ${e}; }`,
      object: (n, fields, type) => {
        const data = fields.filter((f) => !f.params);
        const T = type === 'circle' ? 'Circle' : type === 'grid' ? 'Grid' : 'Rect';
        const parts = data.map((f) => `.${f.label} = ${f.body}`);
        const out = oneLine(parts, `${T} ${n} = {`, '};') || [`${T} ${n} = {`, ...parts.map((p) => `  ${p},`), '};'];
        for (const f of fields.filter((x) => x.params)) out.push(`static inline float ${n}_${f.label}(${f.params.map((x) => `int ${x}`).join(', ')}) { return ${f.body}; }`);
        return out;
      },
    };
  }
  return {
    c: '#',
    round: (e) => `round(${e})`,
    wrap: (n, ps) => ({ open: `${n}(${ps.map((p) => p.name).join(', ')}):`, close: '', pad: '  ', ret: null }),
    printer: {},
    assign: (n, e) => `${n} = ${e}`,
    func: (n, p, e) => `${n}(${p.join(', ')}) = ${e}`,
    object: (n, fields) => fields.map((f) => `${n}.${f.label}${f.params ? `(${f.params.join(', ')})` : ''} = ${f.body}`),
  };
}
