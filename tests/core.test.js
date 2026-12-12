import test from 'node:test';
import assert from 'node:assert/strict';
import { parse, print, renameIdent } from '../src/expr.js';
import { simplify, splitBase } from '../src/simplify.js';
import { Engine, setAxisMode, setAnchor, adjustExpr, deleteShapes, deleteVar, renameEntity, createShape, addChild, newDoc, addVar } from '../src/model.js';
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
  setAnchor(doc, h, 'x1', 'screen.x1 - 4', 'size');
  assert.deepEqual(h.x, { x1: 'screen.x1 - 4', w: 'content.w' });
  setAnchor(doc, h, 'x0', '10', 'opposite');
  assert.deepEqual(h.x, { x0: '10', x1: 'screen.x1 - 4' });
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
