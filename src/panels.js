// Side panels: variables, objects, inspector, formulas, toolbar.
//
// Each panel has a structure signature. When it changes the panel is rebuilt;
// otherwise only its "binders" run, refreshing values in place so that inputs
// keep focus while you type or drag.

import { S, on, emit, checkpoint, dropCheckpoint, undo, redo, canUndo, canRedo, select, setTool, replaceDoc } from './store.js';
import {
  isGuide, hasBox, TYPE_LABEL, MODES, AXES, anchorList, frWeight, isNumeric,
  addVar, deleteVar, renameEntity, validateName, setAxisMode, setCircleMode, addChild, releaseChild,
  wrapInStack, newDoc,
} from './model.js';
import { BUILTINS, fmtNum, isIdent } from './expr.js';
import { generate, isExported } from './codegen.js';
import { icon, TYPE_ICON } from './icons.js';
import { demoDoc } from './examples.js';
import { zoomBy, fitView, deleteSelection, duplicateSelection, applyDim, dimLabel, COLORS } from './canvas.js';

const nice = (v) => (Number.isFinite(v) ? fmtNum(v, 2) : '—');
const shapeOf = (id) => S.engine.byId.get(id);
const varOf = (id) => S.doc.vars.find((v) => v.id === id);

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const k in props) {
    const v = props[k];
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

const iconBtn = (name, title, onclick, cls = '') => h('button', { class: `icon-btn ${cls}`, title, 'aria-label': title, html: icon(name, 16), onclick, type: 'button' });

// ---- autocomplete ---------------------------------------------------------------

let ac = null;
let acState = null;

function suggestions(prefix, obj, params) {
  if (obj != null) {
    const s = S.engine.byName.get(obj);
    if (!s) return [];
    return anchorList(s).filter((a) => a.toLowerCase().startsWith(prefix.toLowerCase())).map((a) => ({ text: a.replace('()', '('), label: a, hint: '' }));
  }
  const p = prefix.toLowerCase();
  const out = [];
  for (const n of params) if (n.toLowerCase().startsWith(p)) out.push({ text: n, label: n, hint: 'param' });
  for (const v of S.doc.vars) if (v.name.toLowerCase().startsWith(p)) out.push({ text: v.params?.length ? v.name + '(' : v.name, label: v.name, hint: v.params?.length ? 'function' : nice(S.engine.varNum(v)) });
  for (const s of S.doc.shapes) if (s.type !== 'dim' && s.name.toLowerCase().startsWith(p)) out.push({ text: s.name + '.', label: s.name, hint: TYPE_LABEL[s.type].toLowerCase() });
  for (const f in BUILTINS) if (f.startsWith(p) && p) out.push({ text: f + '(', label: f + '()', hint: '' });
  return out;
}

function closeAc() {
  if (ac) ac.hidden = true;
  acState = null;
}

function updateAc(input, params) {
  const pos = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, pos);
  const m = /(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*)?$/.exec(before);
  const obj = m[1] ?? null, prefix = m[2] ?? '';
  if (obj == null && !prefix) return closeAc();
  const items = suggestions(prefix, obj, params).filter((it) => it.label !== prefix).slice(0, 9);
  if (!items.length) return closeAc();
  if (!ac) { ac = h('div', { class: 'ac', hidden: true }); document.body.append(ac); }
  const keep = acState && acState.input === input ? Math.min(acState.idx, items.length - 1) : 0;
  acState = { input, items, idx: keep, start: pos - prefix.length, end: pos };
  ac.replaceChildren(...items.map((it, i) => h('div', {
    class: 'ac-item' + (i === keep ? ' on' : ''),
    onmousedown: (e) => { e.preventDefault(); acState.idx = i; acceptAc(); },
  }, h('span', {}, it.label), h('span', { class: 'ac-hint' }, it.hint))));
  const r = input.getBoundingClientRect();
  ac.hidden = false;
  ac.style.left = `${Math.min(r.left, window.innerWidth - 220)}px`;
  ac.style.top = `${r.bottom + 4}px`;
}

function acceptAc() {
  const { input, items, idx, start, end } = acState;
  const it = items[idx];
  input.value = input.value.slice(0, start) + it.text + input.value.slice(end);
  const pos = start + it.text.length;
  input.setSelectionRange(pos, pos);
  closeAc();
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function acKey(e) {
  if (!acState || acState.input !== e.target) return false;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const n = acState.items.length;
    acState.idx = (acState.idx + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
    [...ac.children].forEach((c, i) => c.classList.toggle('on', i === acState.idx));
    e.preventDefault();
    return true;
  }
  if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); acceptAc(); return true; }
  if (e.key === 'Escape') { closeAc(); e.preventDefault(); return true; }
  return false;
}

// ---- expression field -------------------------------------------------------------

function exprField(B, { get, set, key, allowFr = false, params = () => [], cls = '' }) {
  const el = h('input', { class: `expr ${cls}`, spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off' });
  let session = 0;
  const validate = (v) => {
    if (!v) return 'Enter a number or an expression';
    if (allowFr && frWeight(v) !== null) return null;
    return S.engine.check(v, params());
  };
  const mark = (err) => { el.classList.toggle('bad', !!err); el.title = err || ''; };
  const sync = () => {
    if (document.activeElement === el) return;
    const v = get();
    if (v == null) return;
    el.value = v;
    mark(validate(v));
  };
  const push = () => {
    const v = el.value.trim();
    const err = validate(v);
    mark(err);
    if (err || v === get()) return;
    checkpoint(`field:${key}:${session}`);
    set(v);
    emit('doc');
  };
  el.addEventListener('focus', () => { session++; el.select(); });
  el.addEventListener('input', () => { push(); updateAc(el, params()); });
  el.addEventListener('blur', () => { closeAc(); sync(); });
  el.addEventListener('keydown', (e) => {
    if (acKey(e)) return;
    if (e.key === 'Enter' || e.key === 'Escape') { el.blur(); return; }
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && isNumeric(el.value)) {
      e.preventDefault();
      const d = (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1);
      el.value = fmtNum(parseFloat(el.value) + d, 3);
      push();
    }
  });
  B.push(sync);
  sync();
  return el;
}

const row = (label, ...kids) => h('div', { class: 'row' }, h('label', { class: 'row-label' }, label), ...kids);

function valueTag(B, get) {
  const el = h('span', { class: 'val' });
  B.push(() => { el.textContent = get(); });
  return el;
}

function seg(B, options, get, set) {
  const el = h('div', { class: 'seg', role: 'group' });
  const btns = options.map(([value, label, title]) => {
    const b = h('button', { type: 'button', title: title || '', onclick: () => set(value) }, label);
    el.append(b);
    return [value, b];
  });
  B.push(() => { const cur = get(); btns.forEach(([v, b]) => b.classList.toggle('on', v === cur)); });
  return el;
}

function selectBox(B, options, get, set) {
  const el = h('select', { class: 'select', onchange: () => set(el.value) }, options.map(([v, label]) => h('option', { value: v }, label)));
  B.push(() => { el.value = get(); });
  return el;
}

// Text input committed on Enter/blur (names).
function nameField(B, get, commit, cls = '') {
  const el = h('input', { class: `name-input ${cls}`, spellcheck: 'false', autocomplete: 'off' });
  const sync = () => { if (document.activeElement !== el) { el.value = get() ?? ''; el.classList.remove('bad'); el.title = ''; } };
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter') el.blur(); if (e.key === 'Escape') { el.value = get(); el.blur(); } });
  el.addEventListener('blur', () => {
    const v = el.value.trim();
    if (v !== get()) {
      const err = commit(v);
      if (err) { el.classList.add('bad'); el.title = err; setTimeout(sync, 1400); return; }
    }
    sync();
  });
  B.push(sync);
  sync();
  return el;
}

// ---- panel plumbing -----------------------------------------------------------------

const panels = [];
function panel(root, sig, build) {
  const p = { root, sig, build, last: null, binders: [] };
  panels.push(p);
  return p;
}
function refresh(p) {
  const sig = p.sig();
  if (sig !== p.last) {
    p.last = sig;
    p.binders = [];
    p.root.replaceChildren(...[p.build(p.binders)].flat().filter(Boolean));
  }
  for (const b of p.binders) b();
}

// ---- variables --------------------------------------------------------------------

const openRanges = new Set();

function renameVar(id, text) {
  const v = varOf(id);
  const m = /^([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?$/.exec(text);
  if (!m) return 'Use a name like gap, or f(i) for a function';
  const params = m[2] != null ? m[2].split(',').map((x) => x.trim()).filter(Boolean) : [];
  if (!params.every(isIdent)) return 'Parameters must be plain names';
  const err = m[1] !== v.name ? validateName(S.doc, m[1], v) : null;
  if (err) return err;
  checkpoint();
  renameEntity(S.doc, v, m[1]);
  if (params.length) v.params = params; else delete v.params;
  emit('doc');
  return null;
}

function buildVars(B) {
  const list = S.doc.vars.map((v0) => {
    const id = v0.id;
    const slider = h('input', { type: 'range', class: 'slider', 'aria-label': `${v0.name} value` });
    slider.addEventListener('input', () => {
      checkpoint(`slide:${id}`);
      varOf(id).expr = slider.value;
      emit('doc');
    });
    const derived = h('div', { class: 'var-derived' });
    const numIn = (key, title) => {
      const el = h('input', { type: 'number', class: 'num', title, 'aria-label': title });
      el.addEventListener('change', () => { const n = parseFloat(el.value); if (Number.isFinite(n)) { checkpoint(); varOf(id)[key] = n; emit('doc'); } });
      B.push(() => { if (document.activeElement !== el) el.value = varOf(id)?.[key] ?? ''; });
      return el;
    };
    const range = h('div', { class: 'var-range', hidden: !openRanges.has(id) }, h('span', {}, 'min'), numIn('min', 'Slider minimum'), h('span', {}, 'max'), numIn('max', 'Slider maximum'), h('span', {}, 'step'), numIn('step', 'Slider step'));
    const moreBtn = iconBtn('more', 'Slider range', () => { if (openRanges.has(id)) openRanges.delete(id); else openRanges.add(id); range.hidden = !openRanges.has(id); });
    B.push(() => {
      const v = varOf(id);
      if (!v) return;
      const fnVar = !!v.params?.length;
      const numeric = !fnVar && isNumeric(v.expr);
      slider.hidden = !numeric;
      moreBtn.style.visibility = numeric ? '' : 'hidden';
      derived.hidden = numeric;
      if (!numeric) range.hidden = true;
      if (numeric) {
        const val = S.engine.varNum(v);
        slider.min = Math.min(v.min ?? 0, val);
        slider.max = Math.max(v.max ?? 100, val);
        slider.step = v.step || 1;
        slider.value = val;
        slider.style.setProperty('--p', `${((val - slider.min) / Math.max(1e-9, slider.max - slider.min)) * 100}%`);
      } else if (fnVar) {
        derived.textContent = 'function';
      } else {
        const val = S.engine.varNum(v);
        derived.textContent = Number.isFinite(val) ? `= ${nice(val)}` : (S.engine.errors.get('var:' + v.name) || 'invalid');
        derived.classList.toggle('bad-text', !Number.isFinite(val));
      }
    });
    return h('div', { class: 'var' },
      h('div', { class: 'var-top' },
        nameField(B, () => { const v = varOf(id); return v ? v.name + (v.params?.length ? `(${v.params.join(', ')})` : '') : ''; }, (t) => renameVar(id, t), 'var-name'),
        h('span', { class: 'eq' }, '='),
        exprField(B, { key: `var:${id}`, get: () => varOf(id)?.expr, set: (x) => { varOf(id).expr = x; }, params: () => varOf(id)?.params || [] }),
        moreBtn,
        iconBtn('x', 'Delete variable (uses are replaced by its value)', () => { checkpoint(); deleteVar(S.doc, varOf(id)); emit('doc'); }, 'ghost'),
      ),
      slider, derived, range,
    );
  });
  return [
    h('div', { class: 'panel-head' }, h('h2', {}, 'Variables'), iconBtn('plus', 'Add variable', () => { checkpoint(); addVar(S.doc, 'v1', '10'); emit('doc'); })),
    h('div', { class: 'var-list' }, list.length ? list : h('p', { class: 'empty' }, 'Add a variable, then use its name in any field.')),
  ];
}

// ---- objects ------------------------------------------------------------------------

function buildObjects(B) {
  const rows = S.doc.shapes.map((s0) => {
    const id = s0.id;
    const warn = h('span', { class: 'obj-warn', html: icon('warn', 14) });
    const exp = h('button', { class: 'icon-btn tiny', type: 'button', title: 'Include in generated formulas', html: icon('code', 14), onclick: (e) => { e.stopPropagation(); checkpoint(); const s = shapeOf(id); s.export = !isExported(s); emit('doc'); } });
    const el = h('div', { class: 'obj' + (s0.parent ? ' child' : ''), onclick: (e) => select([id], e.shiftKey) },
      h('span', { class: `obj-icon t-${s0.type}`, html: icon(TYPE_ICON[s0.type], 15) }), h('span', { class: 'obj-name' }, s0.name), warn, exp);
    B.push(() => {
      const s = shapeOf(id);
      if (!s) return;
      el.classList.toggle('on', S.sel.has(id));
      exp.classList.toggle('on', isExported(s));
      const err = S.engine.errors.get(id);
      warn.hidden = !err;
      warn.title = err || '';
    });
    return el;
  });
  return [
    h('div', { class: 'panel-head' }, h('h2', {}, 'Objects'), h('span', { class: 'count' }, String(S.doc.shapes.length))),
    h('div', { class: 'obj-list' }, rows.length ? rows : h('p', { class: 'empty' }, 'Pick a tool above and drag on the canvas.')),
  ];
}

// ---- inspector ----------------------------------------------------------------------

const MODE_LABEL = { x0: 'x', x1: 'x1', cx: 'cx', w: 'w', y0: 'y', y1: 'y1', cy: 'cy', h: 'h' };
const modeKey = (dict) => Object.keys(dict).sort().join(',');
const mutate = (id, fn) => { checkpoint(); fn(shapeOf(id)); emit('doc'); };

function renameShape(id, name) {
  const s = shapeOf(id);
  const err = validateName(S.doc, name, s);
  if (err) return err;
  checkpoint();
  renameEntity(S.doc, s, name);
  emit('doc');
  return null;
}

function axisSection(B, id, axis) {
  const s = shapeOf(id);
  const A = AXES[axis];
  const title = axis === 'x' ? 'Horizontal' : 'Vertical';
  const all = [A.start, A.end, A.center, A.size];
  const derived = valueTag(B, () => {
    const sh = shapeOf(id);
    return sh ? all.filter((k) => !(k in sh[axis])).map((k) => `${k} ${nice(S.engine.num(sh, k))}`).join('   ') : '';
  });
  const fields = Object.keys(s[axis]).map((k) => row(k,
    exprField(B, { key: `${id}:${k}`, get: () => shapeOf(id)?.[axis][k], set: (v) => { shapeOf(id)[axis][k] = v; } }),
    valueTag(B, () => nice(S.engine.num(shapeOf(id), k)))));
  const modes = seg(B, MODES[axis].map((m) => [m.slice().sort().join(','), m.map((k) => MODE_LABEL[k]).join(' · '), `Pin ${m.join(' and ')}`]),
    () => modeKey(shapeOf(id)[axis]),
    (v) => { const keys = MODES[axis].find((m) => m.slice().sort().join(',') === v); mutate(id, (sh) => setAxisMode(S.doc, sh, axis, keys)); });
  return h('section', { class: 'sect' }, h('div', { class: 'sect-head' }, h('h3', {}, title), modes), ...fields, h('div', { class: 'derived' }, derived));
}

function circleSection(B, id) {
  const pos = (axis) => {
    const A = AXES[axis];
    const k = Object.keys(shapeOf(id)[axis])[0];
    return [
      h('div', { class: 'sect-head' }, h('h3', {}, axis === 'x' ? 'Horizontal' : 'Vertical'),
        seg(B, [[A.center, 'center'], [A.start, axis === 'x' ? 'left' : 'top'], [A.end, axis === 'x' ? 'right' : 'bottom']], () => Object.keys(shapeOf(id)[axis])[0], (v) => mutate(id, (sh) => setCircleMode(S.doc, sh, axis, v)))),
      row(k, exprField(B, { key: `${id}:${k}`, get: () => shapeOf(id)?.[axis][k], set: (v) => { shapeOf(id)[axis][k] = v; } }), valueTag(B, () => nice(S.engine.num(shapeOf(id), k)))),
    ];
  };
  return h('section', { class: 'sect' }, ...pos('x'), ...pos('y'),
    h('div', { class: 'sect-head' }, h('h3', {}, 'Size')),
    row('r', exprField(B, { key: `${id}:r`, get: () => shapeOf(id)?.r, set: (v) => { shapeOf(id).r = v; } }), valueTag(B, () => nice(S.engine.num(shapeOf(id), 'r')))));
}

function childSection(B, id) {
  const s = shapeOf(id);
  const st = shapeOf(s.parent);
  const mainAxis = st.dir === 'col' ? 'y' : 'x';
  const mainKey = AXES[mainAxis].size, crossKey = AXES[mainAxis === 'x' ? 'y' : 'x'].size;
  const stretch = (st.align || 'stretch') === 'stretch';
  return h('section', { class: 'sect' },
    h('div', { class: 'sect-head' }, h('h3', {}, 'Cell of '), h('button', { class: 'link', type: 'button', onclick: () => select([st.id]) }, st.name),
      h('button', { class: 'btn small', type: 'button', title: 'Take this box out of the stack', onclick: () => mutate(id, (sh) => releaseChild(S.doc, sh)) }, 'Release')),
    row(mainKey, exprField(B, { key: `${id}:basis`, allowFr: true, get: () => shapeOf(id)?.basis, set: (v) => { shapeOf(id).basis = v; } }), valueTag(B, () => nice(S.engine.num(shapeOf(id), mainKey)))),
    stretch ? null : row(crossKey, exprField(B, { key: `${id}:cross`, get: () => shapeOf(id)?.cross, set: (v) => { shapeOf(id).cross = v; } }), valueTag(B, () => nice(S.engine.num(shapeOf(id), crossKey)))),
    h('p', { class: 'hint' }, `Use 1fr, 2fr… to share the free space, or any expression for a fixed size. Position comes from ${st.name}.`),
    h('div', { class: 'derived' }, valueTag(B, () => { const sh = shapeOf(id); return sh ? ['x0', 'y0', 'x1', 'y1'].map((k) => `${MODE_LABEL[k]} ${nice(S.engine.num(sh, k))}`).join('   ') : ''; })));
}

function stackSection(B, id) {
  const f = (k) => exprField(B, { key: `${id}:${k}`, get: () => shapeOf(id)?.[k], set: (v) => { shapeOf(id)[k] = v; } });
  const st = shapeOf(id);
  const kids = st.children.map((cid, i) => {
    const move = (d) => mutate(id, (sh) => { const a = sh.children; const j = i + d; if (j < 0 || j >= a.length) return; [a[i], a[j]] = [a[j], a[i]]; });
    return h('div', { class: 'kid' },
      h('button', { class: 'link', type: 'button', onclick: () => select([cid]) }, shapeOf(cid)?.name || '?'),
      exprField(B, { key: `${cid}:basis`, allowFr: true, get: () => shapeOf(cid)?.basis, set: (v) => { shapeOf(cid).basis = v; } }),
      iconBtn('up', 'Move earlier', () => move(-1), 'ghost'), iconBtn('down', 'Move later', () => move(1), 'ghost'));
  });
  return h('section', { class: 'sect' },
    h('div', { class: 'sect-head' }, h('h3', {}, 'Stack'), seg(B, [['row', 'Row'], ['col', 'Column']], () => shapeOf(id).dir, (v) => mutate(id, (sh) => { sh.dir = v; }))),
    h('div', { class: 'grid2' }, row('gap', f('gap')), row('pad x', f('padX')), row('pad y', f('padY'))),
    row('justify', selectBox(B, [['start', 'Start'], ['center', 'Center'], ['end', 'End'], ['between', 'Space between']], () => shapeOf(id).justify || 'start', (v) => mutate(id, (sh) => { sh.justify = v; }))),
    row('align', selectBox(B, [['stretch', 'Stretch'], ['start', 'Start'], ['center', 'Center'], ['end', 'End']], () => shapeOf(id).align || 'stretch', (v) => mutate(id, (sh) => { sh.align = v; }))),
    h('p', { class: 'hint' }, 'Justify applies when no cell uses fr.'),
    h('div', { class: 'sect-head' }, h('h3', {}, 'Cells'), h('button', { class: 'btn small', type: 'button', onclick: () => mutate(id, (sh) => addChild(S.doc, sh)) }, '+ Add cell')),
    ...kids,
    h('div', { class: 'derived' }, valueTag(B, () => `1fr = ${nice(S.engine.num(shapeOf(id), 'unit'))}`)));
}

function gridSection(B, id) {
  const f = (k) => exprField(B, { key: `${id}:${k}`, get: () => shapeOf(id)?.[k], set: (v) => { shapeOf(id)[k] = v; } });
  const name = shapeOf(id).name;
  return h('section', { class: 'sect' },
    h('div', { class: 'sect-head' }, h('h3', {}, 'Grid')),
    h('div', { class: 'grid2' }, row('cols', f('cols')), row('rows', f('rows')), row('gap x', f('gapX')), row('gap y', f('gapY')), row('pad x', f('padX')), row('pad y', f('padY'))),
    h('div', { class: 'derived' }, valueTag(B, () => { const g = shapeOf(id); return g ? `cellW ${nice(S.engine.num(g, 'cellW'))}   cellH ${nice(S.engine.num(g, 'cellH'))}` : ''; })),
    h('p', { class: 'hint' }, `Place things in a cell with ${name}.cellX(i), ${name}.cellY(j), ${name}.cellW and ${name}.cellH — or drag an edge onto a cell edge.`));
}

function dimSection(B, id) {
  const d = shapeOf(id);
  const end = (p) => (p.id ? `${shapeOf(p.id)?.name}.${MODE_LABEL[p.anchor] || p.anchor}` : 'origin');
  const input = h('input', { class: 'expr', spellcheck: 'false', autocomplete: 'off' });
  const cur = () => { const l = dimLabel(shapeOf(id)); return l.formula || nice(l.value); };
  const sync = () => { if (document.activeElement !== input && shapeOf(id)) { input.value = cur(); input.classList.remove('bad'); input.title = ''; } };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { input.value = cur(); input.blur(); }
    if (e.key !== 'Enter') return;
    const v = input.value.trim();
    const err = v && v !== cur() ? applyDim(id, v) : null;
    input.classList.toggle('bad', !!err);
    input.title = err || '';
    if (!err) input.blur();
  });
  input.addEventListener('blur', sync);
  B.push(sync);
  return h('section', { class: 'sect' },
    h('div', { class: 'sect-head' }, h('h3', {}, d.axis === 'x' ? 'Horizontal distance' : 'Vertical distance')),
    h('p', { class: 'route' }, h('code', {}, end(d.a)), ' → ', h('code', {}, end(d.b))),
    row('set', input, valueTag(B, () => { const sh = shapeOf(id); return sh ? nice(dimLabel(sh).value) : ''; })),
    h('p', { class: 'hint' }, `Type a number or expression and press Enter to pin ${end(d.b)} that far from ${end(d.a)}.`));
}

function buildInspector(B) {
  const ids = [...S.sel].filter((id) => shapeOf(id));
  if (!ids.length) {
    return h('div', { class: 'tips' },
      h('h2', {}, 'Nothing selected'),
      h('ul', {},
        h('li', {}, 'Draw a shape, then type numbers, variables or expressions into its fields.'),
        h('li', {}, 'Drag an edge onto another edge or a guide to attach it.'),
        h('li', {}, h('kbd', {}, 'D'), ' measures between two edges. Type a value to pin the gap.'),
        h('li', {}, 'Click a pink label on the canvas to edit that constraint in place.'),
        h('li', {}, h('kbd', {}, 'Alt'), '-drag detaches a shape from what drives it.')));
  }
  if (ids.length > 1) {
    const rects = ids.map(shapeOf).filter((s) => s.type === 'rect' && !s.parent);
    const wrap = (dir) => { checkpoint(); const st = wrapInStack(S.doc, ids, dir); if (st) S.sel = new Set([st.id]); else dropCheckpoint(); emit('doc'); };
    return [
      h('div', { class: 'insp-head' }, h('h2', {}, `${ids.length} objects`)),
      rects.length > 1 ? h('div', { class: 'btn-row' }, h('button', { class: 'btn', type: 'button', onclick: () => wrap('row') }, 'Stack as row'), h('button', { class: 'btn', type: 'button', onclick: () => wrap('col') }, 'Stack as column')) : null,
      h('div', { class: 'btn-row' }, h('button', { class: 'btn', type: 'button', onclick: duplicateSelection }, 'Duplicate'), h('button', { class: 'btn danger', type: 'button', onclick: deleteSelection }, 'Delete')),
    ];
  }
  const id = ids[0];
  const s = shapeOf(id);
  const out = [
    h('div', { class: 'insp-head' },
      h('span', { class: `obj-icon t-${s.type}`, html: icon(TYPE_ICON[s.type], 16) }),
      nameField(B, () => shapeOf(id)?.name, (v) => renameShape(id, v)),
      s.type === 'dim' ? null : iconBtn('duplicate', 'Duplicate (⌘D)', duplicateSelection, 'ghost'),
      iconBtn('trash', 'Delete', deleteSelection, 'ghost')),
  ];
  const err = h('p', { class: 'error' });
  B.push(() => { const e = S.engine.errors.get(id); err.hidden = !e; err.textContent = e || ''; });
  out.push(err);
  if (s.type === 'dim') out.push(dimSection(B, id));
  else if (isGuide(s)) {
    out.push(h('section', { class: 'sect' }, h('div', { class: 'sect-head' }, h('h3', {}, TYPE_LABEL[s.type])),
      row(s.type === 'vguide' ? 'x' : 'y', exprField(B, { key: `${id}:pos`, get: () => shapeOf(id)?.pos, set: (v) => { shapeOf(id).pos = v; } }), valueTag(B, () => nice(S.engine.num(shapeOf(id), s.type === 'vguide' ? 'x' : 'y'))))));
  } else if (s.type === 'circle') out.push(circleSection(B, id));
  else if (s.parent) out.push(childSection(B, id));
  else out.push(axisSection(B, id, 'x'), axisSection(B, id, 'y'));
  if (s.type === 'stack') out.push(stackSection(B, id));
  if (s.type === 'grid') out.push(gridSection(B, id));

  const foot = h('section', { class: 'sect foot' });
  if (s.type === 'rect' || s.type === 'circle') {
    const sw = COLORS.map((c) => {
      const b = h('button', { class: `swatch c-${c}`, type: 'button', title: c, 'aria-label': `Colour ${c}`, onclick: () => mutate(id, (sh) => { sh.color = c; }) });
      B.push(() => b.classList.toggle('on', (shapeOf(id)?.color || 'slate') === c));
      return b;
    });
    foot.append(h('div', { class: 'swatches' }, sw));
  }
  const cb = h('input', { type: 'checkbox', id: 'exp-toggle', onchange: () => mutate(id, (sh) => { sh.export = cb.checked; }) });
  B.push(() => { const sh = shapeOf(id); if (sh) cb.checked = isExported(sh); });
  foot.append(h('label', { class: 'check', for: 'exp-toggle' }, cb, 'Include in formulas'));
  out.push(foot);
  return out;
}

const inspectorSig = () => {
  const ids = [...S.sel].filter((id) => shapeOf(id));
  if (ids.length !== 1) return ids.join(',');
  const s = shapeOf(ids[0]);
  const parts = [s.id, s.type, s.parent || ''];
  if (hasBox(s)) parts.push(modeKey(s.x), modeKey(s.y));
  if (s.type === 'stack') parts.push(s.dir, s.children.join('.'));
  if (s.parent) { const st = shapeOf(s.parent); parts.push(st?.dir, st?.align); }
  if (s.type === 'dim') parts.push(s.a.id, s.a.anchor, s.b.id, s.b.anchor);
  return parts.join('|');
};

// ---- formulas -----------------------------------------------------------------------

const KEYWORDS = new Set(['const', 'float', 'def', 'return', 'lambda', 'static', 'inline', 'int', 'SimpleNamespace', 'Rect', 'Circle', 'Grid']);
const escHtml = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

function highlight(line, inputs) {
  if (/^\s*(\/\/|#)/.test(line)) return `<span class="cm">${escHtml(line)}</span>`;
  return escHtml(line).replace(/\b(\d+(?:\.\d+)?f?)\b|\b([A-Za-z_][\w]*)\b/g, (m, n, id) => {
    if (n) return `<span class="nu">${n}</span>`;
    if (KEYWORDS.has(id)) return `<span class="kw">${id}</span>`;
    if (inputs.has(id)) return `<span class="in">${id}</span>`;
    return id;
  });
}

function buildFormulas(B) {
  const set = (k) => (v) => { S.opts[k] = v; emit('ui'); };
  const code = h('pre', { class: 'code', tabindex: '0', 'aria-label': 'Generated formulas' });
  const copy = h('button', { class: 'btn small', type: 'button', html: `${icon('copy', 14)}<span>Copy</span>` });
  let text = '';
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(text); } catch {
      const ta = h('textarea'); ta.value = text; document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
    copy.innerHTML = `${icon('check', 14)}<span>Copied</span>`;
    setTimeout(() => { copy.innerHTML = `${icon('copy', 14)}<span>Copy</span>`; }, 1200);
  });
  B.push(() => {
    let res;
    try { res = generate(S.engine, S.opts); } catch (e) { res = { lines: [{ text: `// ${e.message}` }], text: '' }; }
    text = res.text;
    const inputs = new Set(S.doc.vars.filter((v) => !v.params?.length && isNumeric(v.expr)).map((v) => v.name));
    code.innerHTML = res.lines.map((l) => `<span class="ln${l.shape && S.sel.has(l.shape) ? ' hl' : ''}${l.unused ? ' unused' : ''}"${l.shape ? ` data-shape="${l.shape}"` : ''}>${highlight(l.text, inputs) || ' '}</span>`).join('\n');
  });
  code.addEventListener('click', (e) => {
    const ln = e.target.closest('[data-shape]');
    if (ln && !window.getSelection().toString()) select([ln.dataset.shape]);
  });
  const levelHint = h('p', { class: 'hint' });
  B.push(() => {
    levelHint.textContent = {
      flat: 'Every formula uses input variables only.',
      auto: 'Guides, guide boxes, frames and layouts become named intermediates where they are used.',
      chain: 'Every reference is kept: shapes build on each other.',
    }[S.opts.level];
  });
  return [
    h('div', { class: 'panel-head' }, h('h2', {}, 'Formulas'), copy),
    h('div', { class: 'opts' },
      seg(B, [['flat', 'Inputs only'], ['auto', 'Auto'], ['chain', 'Chained']], () => S.opts.level, set('level')),
      levelHint,
      h('div', { class: 'opt-grid' },
        h('label', {}, 'Boxes', selectBox(B, [['xywh', 'x, y, w, h'], ['xyxy', 'x0, y0, x1, y1'], ['cxywh', 'cx, cy, w, h']], () => S.opts.rectFmt, set('rectFmt'))),
        h('label', {}, 'Circles', selectBox(B, [['cr', 'cx, cy, r'], ['bbox', 'x, y, d']], () => S.opts.circFmt, set('circFmt'))),
        h('label', {}, 'Language', selectBox(B, [['js', 'JavaScript'], ['py', 'Python'], ['c', 'C'], ['plain', 'Plain']], () => S.opts.lang, set('lang'))),
        h('label', {}, 'Names', selectBox(B, [['snake', 'box_x'], ['camel', 'boxX'], ['object', 'box.x']], () => S.opts.naming, set('naming'))))),
    code,
  ];
}

// ---- toolbar and controls ---------------------------------------------------------------

const TOOLS = [
  ['select', 'select', 'Select', 'V'], null,
  ['rect', 'rect', 'Rectangle', 'R'], ['circle', 'circle', 'Circle', 'C'], ['frame', 'frame', 'Frame', 'F'], null,
  ['gbox', 'gbox', 'Guide box', 'B'], ['vguide', 'vguide', 'Vertical guide', 'G'], ['hguide', 'hguide', 'Horizontal guide', 'H'], ['dim', 'dim', 'Dimension', 'D'], null,
  ['stack', 'stack', 'Stack (flex row / column)', 'S'], ['grid', 'grid', 'Grid', 'T'],
];

function buildToolbar(B) {
  const btns = TOOLS.map((t) => {
    if (!t) return h('span', { class: 'sep' });
    const [id, ic, label, key] = t;
    const b = h('button', { class: 'tool', type: 'button', title: `${label} (${key})`, 'aria-label': label, html: icon(ic, 19) + `<span class="key">${key}</span>`, onclick: () => setTool(id) });
    B.push(() => b.classList.toggle('on', S.tool === id));
    return b;
  });
  const mag = h('button', { class: 'tool', type: 'button', 'aria-label': 'Attach on snap', html: icon('magnet', 19), onclick: () => { S.attach = !S.attach; emit('ui'); } });
  B.push(() => { mag.classList.toggle('on', S.attach); mag.title = S.attach ? 'Attach on snap is on: dropping an edge on another edge or guide links them' : 'Attach on snap is off: snapping only copies the number'; });
  return [...btns, h('span', { class: 'sep' }), mag];
}

function buildControls(B) {
  const zoom = h('button', { class: 'zoom-val', type: 'button', title: 'Reset zoom to 100%', onclick: () => zoomBy(1 / S.view.z) });
  const u = iconBtn('undo', 'Undo (⌘Z)', undo), r = iconBtn('redo', 'Redo (⇧⌘Z)', redo);
  B.push(() => { zoom.textContent = `${Math.round(S.view.z * 100)}%`; u.disabled = !canUndo(); r.disabled = !canRedo(); });
  return [
    h('div', { class: 'ctl' }, iconBtn('minus', 'Zoom out', () => zoomBy(0.8)), zoom, iconBtn('plus', 'Zoom in', () => zoomBy(1.25)), iconBtn('fit', 'Zoom to fit (⌘0)', fitView)),
    h('div', { class: 'ctl' }, u, r),
  ];
}

function applyTheme() {
  if (S.theme) document.documentElement.dataset.theme = S.theme;
  else delete document.documentElement.dataset.theme;
}

function buildBrand(B) {
  const file = h('input', { type: 'file', accept: '.json,application/json', hidden: true, id: 'import-file' });
  file.addEventListener('change', async () => {
    const f = file.files[0];
    if (!f) return;
    try {
      const doc = JSON.parse(await f.text());
      if (!Array.isArray(doc.vars) || !Array.isArray(doc.shapes)) throw new Error('not a laidout file');
      replaceDoc(doc);
      fitView();
    } catch (e) { window.alert(`Could not open that file: ${e.message}`); }
    file.value = '';
  });
  const save = () => {
    const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(S.doc, null, 2)], { type: 'application/json' })), download: 'layout.laidout.json' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const dark = () => (S.theme ? S.theme === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches);
  const theme = iconBtn('moon', 'Switch theme', () => { S.theme = dark() ? 'light' : 'dark'; applyTheme(); emit('ui'); });
  B.push(() => { theme.innerHTML = icon(dark() ? 'sun' : 'moon', 16); });
  return [
    h('div', { class: 'brand' }, h('span', { class: 'logo', html: '<svg viewBox="0 0 24 24" width="20" height="20"><rect x="3" y="3" width="18" height="18" rx="4" fill="currentColor"/><path d="M8 7v9h8" fill="none" stroke="var(--panel)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>' }), h('span', {}, 'laidout')),
    h('div', { class: 'brand-actions' },
      iconBtn('file', 'New blank layout', () => replaceDoc(newDoc())),
      iconBtn('demo', 'Load the example layout', () => { replaceDoc(demoDoc()); fitView(); }),
      iconBtn('upload', 'Open a saved layout (.json)', () => file.click()),
      iconBtn('download', 'Save layout as .json', save),
      theme, file),
  ];
}

export function initPanels() {
  applyTheme();
  const $ = (id) => document.getElementById(id);
  const docSig = (f) => () => f();
  panel($('brand'), () => '1', buildBrand);
  panel($('vars'), docSig(() => S.doc.vars.map((v) => v.id).join(',')), buildVars);
  panel($('objects'), docSig(() => S.doc.shapes.map((s) => `${s.id}:${s.name}:${s.type}:${s.parent || ''}`).join(',')), buildObjects);
  panel($('inspector'), inspectorSig, buildInspector);
  panel($('formulas'), () => '1', buildFormulas);
  panel($('toolbar'), () => '1', buildToolbar);
  panel($('controls'), () => '1', buildControls);
  const all = () => panels.forEach(refresh);
  const controls = panels[panels.length - 1];
  on((kind) => (kind === 'view' ? refresh(controls) : all()));
  all();
}
