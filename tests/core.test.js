import test from 'node:test';
import assert from 'node:assert/strict';
import { parse, print, renameIdent } from '../src/expr.js';
import { simplify, splitBase } from '../src/simplify.js';
import { isFree, setFree, migrate, pasteShapes, reorder, moveLayer, Engine, setAxisMode, setAnchor, adjustExpr, deleteShapes, deleteVar, renameEntity, createShape, addChild, newDoc, addVar } from '../src/model.js';
import { generate } from '../src/codegen.js';
import { demoDoc } from '../src/examples.js';

const simp = (s) => print(simplify(parse(s)));

test('parse/print round trip keeps meaning', () => {
  for (const s of ['a - (b - c)', '-(a + b)*2', 'a/(b*c)', '2^-x', 'box.x1 + grid.cellX(i + 1)', 'min(a, max(b, 3))', 'a % 3']) {
    assert.equal(print(parse(print(parse(s)))), print(parse(s)));
  }
  assert.throws(() => parse('a +'));
  assert.throws(() => parse('a $ b'));
});

test('simplify', () => {
  assert.equal(simp('a.x1 + gap - a.x1'), 'gap');
  assert.equal(simp('pad + (W - 2*pad)/2'), 'W/2');
  assert.equal(simp('(n-1)*gap'), '(n - 1)*gap');
  assert.equal(simp('W/2 - pad/2'), '(W - pad)/2');
  assert.equal(simp('x0 + w - x0'), 'w');
  assert.equal(simp('a*b/a'), 'b');
  assert.equal(simp('(a+b)/(a+b)'), '1');
  assert.equal(simp('5 - 2 - 3'), '0');
  assert.equal(simp('min(a + 0, 2*3)'), 'min(a, 6)');
});

test('simplify preserves value', () => {
  const env = { a: 3.5, b: -2, c: 7, n: 4 };
  const ev = (n) => n.t === 'num' ? n.v : n.t === 'var' ? env[n.name] : n.t === 'neg' ? -ev(n.a)
    : n.op === '+' ? ev(n.a) + ev(n.b) : n.op === '-' ? ev(n.a) - ev(n.b) : n.op === '*' ? ev(n.a) * ev(n.b) : n.op === '/' ? ev(n.a) / ev(n.b) : ev(n.a) ** ev(n.b);
  for (const s of ['(a+b)*(a-b) - a*a', '(a - 2*b - (n-1)*c)/n + c*(n-1)/n', 'a/3*2 - (b - c)/6', '(a+b)^2 - a^2', '2*(a + b/2) - (c - a)*3', 'a/(b+c) + 1']) {
    const ast = parse(s);
    assert.ok(Math.abs(ev(ast) - ev(simplify(ast))) < 1e-9, s + ' -> ' + print(simplify(ast)));
  }
});

test('splitBase finds the reference a position hangs off', () => {
  const r = splitBase(parse('header.y1 + gap'), () => true);
  assert.equal(print(r.base), 'header.y1');
  assert.equal(print(r.offset), 'gap');
  assert.equal(splitBase(parse('pad*2'), () => true), null);
});

test('engine evaluates the demo', () => {
  const doc = demoDoc();
  const e = new Engine(doc);
  assert.deepEqual(e.box(e.byName.get('main')), { x0: 146, y0: 74, x1: 504, y1: 324 });
  assert.deepEqual(e.box(e.byName.get('avatar')), { x0: 464, y0: 24, x1: 496, y1: 56 });
  assert.equal(e.errors.size, 0);
});

test('cycles are reported, not fatal', () => {
  const doc = newDoc();
  const a = createShape(doc, 'rect', { x0: 0, y0: 0, x1: 10, y1: 10 });
  const b = createShape(doc, 'rect', { x0: 0, y0: 0, x1: 10, y1: 10 });
  a.x.x0 = `${b.name}.x1`; b.x.x0 = `${a.name}.x1`;
  const e = new Engine(doc);
  assert.equal(e.box(a), null);
  assert.match(e.errors.get(a.id), /Circular/);
  assert.match(generate(e).text, /Circular/);
});

test('mode switch keeps geometry', () => {
  const doc = demoDoc();
  const before = new Engine(doc);
  const h = doc.shapes.find((s) => s.name === 'header');
  const box = before.box(h);
  setAxisMode(doc, h, 'x', ['x0', 'x1']);
  assert.deepEqual(h.x, { x0: 'content.x0', x1: 'content.x0 + content.w' });
  setAxisMode(doc, h, 'x', ['cx', 'w']);
  assert.deepEqual(new Engine(doc).box(h), box);
});

test('setAnchor switches mode as needed', () => {
  const doc = demoDoc();
  const h = doc.shapes.find((s) => s.name === 'header');
  // both values fixed: nothing can give, so a third is refused
  assert.equal(setAnchor(doc, h, 'x1', 'screen.x1 - 4'), false);
  assert.deepEqual(h.x, { x0: 'content.x0', w: 'content.w' });
  // one fixed, one free: the free one is the one replaced, whatever `keep` says
  const a = createShape(doc, 'rect', { x0: 10, y0: 10, x1: 110, y1: 60, name: 'a' });
  assert.deepEqual(a.free, { x0: true, w: true, y0: true, h: true });
  setAnchor(doc, a, 'x0', 'screen.x0 + pad');
  assert.deepEqual(a.x, { x0: 'screen.x0 + pad', w: '100' });
  assert.equal(setAnchor(doc, a, 'x1', 'screen.x1 - pad', 'size'), true);
  assert.deepEqual(a.x, { x0: 'screen.x0 + pad', x1: 'screen.x1 - pad' });
  assert.equal(a.free.w, undefined);
  // both free: `keep` decides, and what is kept stays free
  setAnchor(doc, a, 'y1', 'screen.y1', 'size');
  assert.deepEqual(a.y, { y1: 'screen.y1', h: '50' });
  assert.equal(isFree(a, 'h'), true);
  const side = doc.shapes.find((s) => s.name === 'sidebar');
  assert.equal(setAnchor(doc, side, 'x0', '5'), false);
  assert.equal(setAnchor(doc, side, 'w', '80'), true);
  assert.equal(side.basis, '80');
});

test('adjustExpr', () => {
  assert.equal(adjustExpr('40', 12), '52');
  assert.equal(adjustExpr('a.x1 + 8', 12), 'a.x1 + 20');
  assert.equal(adjustExpr('a.x1 + 8', -8), 'a.x1');
  assert.equal(adjustExpr('a.x1 - 8', -2), 'a.x1 - 10');
  assert.equal(adjustExpr('pad', 3), null);
});

test('rename and delete rewrite references', () => {
  const doc = demoDoc();
  renameEntity(doc, doc.shapes.find((s) => s.name === 'content'), 'inner');
  renameEntity(doc, doc.vars.find((v) => v.name === 'pad'), 'margin');
  assert.equal(doc.shapes.find((s) => s.name === 'inner').x.x0, 'screen.x0 + margin');
  assert.equal(doc.shapes.find((s) => s.name === 'header').x.x0, 'inner.x0');
  const before = new Engine(doc).box(doc.shapes.find((s) => s.name === 'header'));
  deleteShapes(doc, [doc.shapes.find((s) => s.name === 'inner').id]);
  deleteVar(doc, doc.vars.find((v) => v.name === 'headerH'));
  const e = new Engine(doc);
  assert.deepEqual(e.box(e.byName.get('header')), before);
  assert.equal(e.errors.size, 0);
});

test('codegen levels', () => {
  const e = new Engine(demoDoc());
  const flat = generate(e, { level: 'flat', inputs: false }).text;
  assert.match(flat, /const main_w = W - 2\*pad - sideW - gap;/);
  assert.doesNotMatch(flat, /content_|body_/);
  const auto = generate(e, { level: 'auto', inputs: false }).text;
  assert.match(auto, /const content_w = W - 2\*pad;/);
  assert.match(auto, /const header_w = content_w;/);
  assert.doesNotMatch(auto, /content_x/); // trivial alias folded away
  const chain = generate(e, { level: 'chain', inputs: false }).text;
  assert.match(chain, /const main_x = sidebar_x \+ sidebar_w \+ gap;/);
});

test('codegen formats and languages', () => {
  const e = new Engine(demoDoc());
  assert.match(generate(e, { level: 'flat', rectFmt: 'xyxy' }).text, /const header_x1 = W - pad;/);
  assert.match(generate(e, { level: 'flat', rectFmt: 'cxywh' }).text, /const header_cx = W\/2;/);
  assert.match(generate(e, { level: 'flat', circFmt: 'bbox' }).text, /const avatar_d = headerH - 16;/);
  assert.match(generate(e, { lang: 'py', naming: 'object' }).text, /header = SimpleNamespace\(x=pad, y=pad, w=content.w, h=headerH\)/);
  assert.match(generate(e, { lang: 'c', naming: 'camel' }).text, /float header_h = headerH;/); // avoids clashing with the variable
});

test('generated formulas agree with the engine', () => {
  const doc = demoDoc();
  const g = createShape(doc, 'grid', { x0: 20, y0: 400, x1: 320, y1: 600 });
  g.cols = 'n'; addVar(doc, 'n', '4');
  const r = createShape(doc, 'rect', { x0: 0, y0: 0, x1: 10, y1: 10 });
  r.x = { x0: `${g.name}.cellX(2)`, w: `${g.name}.cellW` };
  const st = createShape(doc, 'stack', { x0: 0, y0: 700, x1: 300, y1: 760 });
  st.justify = 'between'; st.align = 'center';
  addChild(doc, st, null, '40'); addChild(doc, st, null, '60'); addChild(doc, st, null, 'pad*2');
  const e = new Engine(doc);
  for (const level of ['flat', 'auto', 'chain']) for (const rectFmt of ['xywh', 'xyxy', 'cxywh']) {
    const code = generate(e, { level, rectFmt, lang: 'js' }).text;
    const names = [...code.matchAll(/^const (\w+) =/gm)].map((m) => m[1]);
    const vals = new Function(`${code}\nreturn {${names.join(',')}};`)();
    const key = rectFmt === 'xyxy' ? ['x0', 'y0', 'x1', 'y1'] : rectFmt === 'cxywh' ? ['cx', 'cy', 'w', 'h'] : ['x', 'y', 'w', 'h'];
    for (const s of doc.shapes.filter((x) => x.type === 'rect')) {
      key.forEach((k) => {
        const want = e.num(s, k === 'x' ? 'x0' : k === 'y' ? 'y0' : k);
        assert.ok(Math.abs(vals[`${s.name}_${k}`] - want) < 1e-9, `${level}/${rectFmt} ${s.name}_${k}: ${vals[`${s.name}_${k}`]} vs ${want}`);
      });
    }
    assert.ok(Math.abs(vals[`${g.name}_cellX`](3) - e.evaluate(parse(`${g.name}.cellX(3)`))) < 1e-9);
  }
});

test('renameIdent leaves properties alone', () => {
  assert.equal(renameIdent('w + box.w*2 - w', 'w', 'width'), 'width + box.w*2 - width');
});

// ---- constraints ----

const box = (doc, name, x0, w, y0 = 0, h = 40) => { const s = createShape(doc, 'rect', { x0, y0, x1: x0 + w, y1: y0 + h, name }); return s; };
const eq = (doc, lhs, rhs, extra = {}) => Object.assign(createShape(doc, 'eq', { lhs, rhs }), extra);

test('constraint: the later, numeric shape gives way', () => {
  const doc = newDoc();
  const a = box(doc, 'a', 10, 100), b = box(doc, 'b', 200, 60);
  eq(doc, 'b.w', 'a.w');
  eq(doc, 'b.x0', 'a.x1 + 12');
  const e = new Engine(doc);
  assert.deepEqual(e.box(a), { x0: 10, y0: 0, x1: 110, y1: 40 });
  assert.deepEqual(e.box(b), { x0: 122, y0: 0, x1: 222, y1: 40 });
  assert.ok(e.solution().overridden.has(`${b.id}:w`) && e.solution().overridden.has(`${b.id}:x0`));
  assert.equal(e.errors.size, 0);
});

test('constraint: simultaneous equations (three equal boxes filling a span)', () => {
  const doc = newDoc();
  addVar(doc, 'L', '20'); addVar(doc, 'R', '320'); addVar(doc, 'gap', '10');
  box(doc, 'a', 0, 50); box(doc, 'b', 70, 30); box(doc, 'c', 150, 80);
  eq(doc, 'a.x0', 'L'); eq(doc, 'c.x1', 'R');
  eq(doc, 'b.x0', 'a.x1 + gap'); eq(doc, 'c.x0', 'b.x1 + gap');
  eq(doc, 'b.w', 'a.w'); eq(doc, 'c.w', 'b.w');
  const e = new Engine(doc);
  const w = (320 - 20 - 20) / 3;
  for (const [n, x] of [['a', 20], ['b', 20 + w + 10], ['c', 20 + 2 * w + 20]]) {
    const b = e.box(e.byName.get(n));
    assert.ok(Math.abs(b.x0 - x) < 1e-9 && Math.abs(b.x1 - b.x0 - w) < 1e-9, n);
  }
  assert.match(generate(e, { inputs: false }).text, /const a_w = \(R - 2\*gap - L\)\/3;/);
});

test('constraint: formulas beat numbers, constraints beat formulas, conflicts are reported', () => {
  const doc = newDoc();
  addVar(doc, 'side', '77');
  const a = box(doc, 'a', 0, 50), b = box(doc, 'b', 100, 60);
  b.x.w = 'side';
  eq(doc, 'b.w', 'a.w'); // b.w is a formula, a.w a number: a adapts
  let e = new Engine(doc);
  assert.equal(e.num(a, 'w'), 77);
  const c1 = eq(doc, 'a.w', '10');
  e = new Engine(doc);
  assert.equal(e.num(b, 'w'), 10); // now the formula is overridden
  assert.ok(e.solution().overridden.has(`${b.id}:w`));
  const c2 = eq(doc, 'b.w', '99');
  e = new Engine(doc);
  assert.equal(e.solution().status.get(c1.id).state, 'ok');
  assert.equal(e.solution().status.get(c2.id).state, 'conflict');
});

test('constraint: target picks what adjusts; circles and guides take part', () => {
  const doc = newDoc();
  const a = box(doc, 'a', 0, 50), b = box(doc, 'b', 100, 60);
  eq(doc, 'b.w', 'a.w', { target: 'a.w' });
  const c = createShape(doc, 'circle', { x0: 0, y0: 100, x1: 40, y1: 140, name: 'dot' });
  const g = createShape(doc, 'vguide', { pos: 5, name: 'mid' });
  eq(doc, 'mid.x', 'b.cx'); eq(doc, 'dot.cx', 'mid.x'); eq(doc, 'dot.d', 'a.h');
  const e = new Engine(doc);
  assert.equal(e.num(a, 'w'), 60);
  assert.equal(e.num(g, 'x'), 130);
  assert.deepEqual(e.box(c), { x0: 110, y0: 100, x1: 150, y1: 140 });
});

test('constraint: the demo card is centred in a layout cell, in every level', () => {
  const e = new Engine(demoDoc());
  const card = e.box(e.byName.get('card')), main = e.box(e.byName.get('main'));
  assert.equal((card.x0 + card.x1) / 2, (main.x0 + main.x1) / 2);
  for (const level of ['flat', 'auto', 'chain']) {
    const code = generate(e, { level }).text;
    const names = [...code.matchAll(/^const (\w+) =/gm)].map((m) => m[1]);
    const v = new Function(`${code}\nreturn {${names.join(',')}};`)();
    assert.ok(Math.abs(v.card_x - card.x0) < 1e-9 && Math.abs(v.card_y - card.y0) < 1e-9, level);
  }
});

test('java output compiles in shape', () => {
  const doc = demoDoc();
  const g = createShape(doc, 'grid', { x0: 0, y0: 400, x1: 300, y1: 600, name: 'grid1' });
  const r = createShape(doc, 'rect', { x0: 0, y0: 0, x1: 10, y1: 10, name: 'tile' });
  r.x = { x0: 'grid1.cellX(1)', w: 'floor(grid1.cellW*0.75)' };
  void g;
  const e = new Engine(doc);
  const flat = generate(e, { lang: 'java', level: 'auto' }).text;
  assert.match(flat, /float header_w = content_w;/);
  assert.match(flat, /java\.util\.function\.IntFunction<Float> grid1_cellX = \(i\) -> \(float\) \(/);
  assert.match(flat, /float tile_x = grid1_cellX\.apply\(1\);/);
  assert.match(flat, /float tile_w = \(float\) Math\.floor\(0\.75f\*grid1_cellW\);/);
  const obj = generate(e, { lang: 'java', naming: 'object' }).text;
  assert.match(obj, /var header = new Object\(\) \{ float x = pad, y = pad, w = content\.w, h = headerH; \};/);
  assert.match(obj, /x = grid1\.cellX\(1\)/);
});

test('locked objects stay put when a constraint has to move something', () => {
  const doc = newDoc();
  const a = box(doc, 'a', 10, 100), b = box(doc, 'b', 200, 60);
  eq(doc, 'b.x0', 'a.x0'); // by default b (named first) adjusts
  assert.equal(new Engine(doc).num(b, 'x0'), 10);
  b.locked = true;
  const e = new Engine(doc);
  assert.equal(e.num(b, 'x0'), 200);
  assert.equal(e.num(a, 'x0'), 200);
});

test('layer order: a stack moves with its cells', () => {
  const doc = demoDoc();
  const names = () => doc.shapes.map((s) => s.name).join(',');
  reorder(doc, ['s_side'], 'back');
  assert.ok(names().startsWith('body,sidebar,main,screen'));
  reorder(doc, ['s_body'], 'forward');
  assert.ok(names().startsWith('screen,body,sidebar,main,content'));
  moveLayer(doc, 's_card', 's_screen', false);
  assert.ok(names().startsWith('card,screen,body'));
});

test('paste: copies refer to each other, not to the originals', () => {
  const doc = demoDoc();
  const pick = ['s_body', 's_side', 's_main', 's_card', 's_eq1'].map((id) => structuredClone(doc.shapes.find((s) => s.id === id)));
  const ids = pasteShapes(doc, pick, 16, 16);
  const e = new Engine(doc);
  const [body, side, main, card, eq1] = ids.map((id) => e.byId.get(id));
  assert.deepEqual([body.name, side.name, main.name, card.name], ['body1', 'sidebar1', 'main1', 'card1']);
  assert.deepEqual(body.children, [side.id, main.id]);
  assert.equal(main.parent, body.id);
  assert.equal(eq1.lhs, 'card1.cx');
  assert.equal(eq1.rhs, 'main1.cx');
  assert.equal(body.x.x0, 'content.x0'); // outside references are kept
  assert.equal(card.y.y0, '166'); // free numbers are offset
  assert.equal(e.errors.size, 0);
});

test('free values give way to constraints; fixed ones hold', () => {
  const doc = newDoc();
  addVar(doc, 'gap', '10');
  const a = createShape(doc, 'rect', { x0: 0, y0: 0, x1: 100, y1: 50, name: 'a' });
  const c = createShape(doc, 'rect', { x0: 400, y0: 0, x1: 500, y1: 50, name: 'c' });
  const b = createShape(doc, 'rect', { x0: 150, y0: 0, x1: 220, y1: 50, name: 'b' });
  createShape(doc, 'eq', { lhs: 'b.x0', rhs: 'a.x1 + gap' });
  createShape(doc, 'eq', { lhs: 'b.x1', rhs: 'c.x0 - gap' });
  let e = new Engine(doc);
  // b was drawn 70 wide, but that width is free: it stretches to fit
  assert.deepEqual([e.num(b, 'x0'), e.num(b, 'x1')], [110, 390]);
  assert.deepEqual([e.num(a, 'x1'), e.num(c, 'x0')], [100, 400]);
  // fix b's width: now a free neighbour has to move instead
  setFree(b, 'w', false);
  e = new Engine(doc);
  assert.equal(e.num(b, 'w'), 70);
  assert.equal(e.num(b, 'x0'), 110);
  assert.equal(e.num(c, 'x0'), 190);
  // old files: plain numbers become free
  const old = { version: 1, vars: [], shapes: [{ id: 'q', type: 'rect', name: 'q', x: { x0: '5', w: 'W' }, y: { y0: '5', h: '9' } }] };
  assert.deepEqual(migrate(old).shapes[0].free, { x0: true, y0: true, h: true });
});

test('lines: end points are exported, flipped or not', () => {
  const doc = newDoc();
  addVar(doc, 'W', '200');
  const a = createShape(doc, 'line', { x0: 10, y0: 20, x1: 110, y1: 60, name: 'a' });
  const b = createShape(doc, 'line', { x0: 10, y0: 20, x1: 110, y1: 60, name: 'b', flip: true });
  setAnchor(doc, b, 'x1', 'W - 10');
  const e = new Engine(doc);
  assert.equal(e.errors.size, 0);
  const js = generate(e, { level: 'flat', lang: 'js', naming: 'snake', rectFmt: 'xywh' }).text;
  assert.match(js, /a_x0 = 10;[^]*a_y0 = 20;[^]*a_x1 = 110;[^]*a_y1 = 60;/);
  assert.match(js, /b_y0 = 60;[^]*b_x1 = W - 10;[^]*b_y1 = 20;/);
  assert.doesNotMatch(js, /[ab]_w\b/);
});

test('text: exported from its alignment point, with a font size', () => {
  const doc = newDoc();
  addVar(doc, 'fs', '14');
  createShape(doc, 'rect', { x0: 20, y0: 30, x1: 220, y1: 90, name: 'box' });
  const t = createShape(doc, 'text', { x0: 0, y0: 0, x1: 80, y1: 22, name: 'title', ax: 'center', ay: 'middle', size: 16 });
  t.x = { x0: 'box.x0', x1: 'box.x1' };
  t.y = { y0: 'box.y0', h: '2*title.size' };
  t.size = 'fs + 2';
  const u = createShape(doc, 'rect', { x0: 0, y0: 0, x1: 10, y1: 10, name: 'under' });
  u.y = { y0: 'title.y1 + 4', h: '10' };
  renameEntity(doc, doc.vars[0], 'font');
  assert.equal(t.size, 'font + 2');
  const e = new Engine(doc);
  assert.equal(e.errors.size, 0);
  assert.deepEqual([e.num(t, 'size'), e.num(t, 'cx'), e.num(t, 'cy'), e.num(u, 'y0')], [16, 120, 46, 66]);
  for (const level of ['flat', 'auto', 'chain']) {
    const js = generate(e, { level, lang: 'js', naming: 'snake', rectFmt: 'xywh' }).text;
    assert.match(js, /title_size = font \+ 2;/);
    const got = new Function(`${js}; return [title_x, title_y, title_size, under_y];`)();
    assert.deepEqual(got, [120, 46, 16, 66], level);
  }
});

test('codegen: whole pixels, function wrapper and draw templates', () => {
  const e = new Engine(demoDoc());
  const base = { level: 'auto', lang: 'js', naming: 'snake', rectFmt: 'xywh' };
  // whole pixels: every exported value is an integer, and plain sums are left alone
  const doc = demoDoc();
  doc.vars.find((v) => v.name === 'W').expr = '523';
  const e2 = new Engine(doc);
  const js = generate(e2, { ...base, round: true }).text;
  assert.match(js, /const header_x = pad;/);
  assert.match(js, /Math\.round\(/);
  const vals = new Function(`${js}; return [card_x, card_y, card_w, main_w, sidebar_x];`)();
  assert.ok(vals.every(Number.isInteger), String(vals));
  assert.ok(Math.abs(vals[0] - e2.num(doc.shapes.find((s) => s.name === 'card'), 'x0')) <= 1);
  assert.match(generate(e2, { ...base, lang: 'java', round: true }).text, /int card_x = Math\.round\(/);
  assert.match(generate(e2, { ...base, lang: 'c', round: true }).text, /int card_x = \(int\) roundf\(/);
  assert.match(generate(e2, { ...base, lang: 'py', round: true }).text, /card_x = round\(/);

  // wrapper: inputs become parameters with defaults; the result is returned
  const fn = generate(e, { ...base, wrap: true, fnName: 'ui' }).text;
  assert.match(fn, /^function ui\(W = 520, H = 340, pad = 16/);
  assert.doesNotMatch(fn, /const W = /);
  const ui = new Function(`${fn}; return ui;`)();
  assert.equal(ui().header_w, 488);
  assert.equal(ui(620).header_w, 588);
  assert.match(generate(e, { ...base, lang: 'py', wrap: true }).text, /^def layout\(W=520, H=340[^]*\n    return dict\(/);
  assert.match(generate(e, { ...base, lang: 'java', wrap: true }).text, /^static void layout\(float W, float H/);

  // templates: one call per shape, placeholders outside the format are derived
  const tpl = { rect: 'fill({x0}, {y0}, {x1}, {y1}, "{name}");', circle: 'disc({cx}, {cy}, {r});', line: '', text: '' };
  const out = generate(e, { ...base, tpl, wrap: true });
  assert.match(out.text, /fill\(header_x, header_y, header_x \+ header_w, header_y \+ header_h, "header"\);/);
  assert.match(out.text, /disc\(avatar_cx, avatar_cy, avatar_r\);/);
  assert.doesNotMatch(out.text, /return/);
  const calls = [];
  new Function('fill', 'disc', `${out.text}; layout();`)((...a) => calls.push(a), () => {});
  const card = e.box(e.byName.get('card'));
  assert.deepEqual(calls.find((c) => c[4] === 'card').slice(0, 4), [card.x0, card.y0, card.x1, card.y1]);
});
