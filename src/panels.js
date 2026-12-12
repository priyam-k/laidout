// Side panels: variables, objects, inspector, formulas, toolbar.
//
// Each panel has a structure signature. When it changes the panel is rebuilt;
// otherwise only its "binders" run, refreshing values in place so that inputs
// keep focus while you type or drag.

import { S, on, emit, checkpoint, dropCheckpoint, undo, redo, canUndo, canRedo, select, setTool, replaceDoc } from './store.js';
import {
  isGuide, hasBox, TYPE_LABEL, MODES, AXES, anchorList, frWeight, isNumeric,
  addVar, deleteVar, renameEntity, validateName, setAxisMode, setCircleMode, addChild, releaseChild,
  wrapInStack, newDoc, createShape, moveLayer, isFree, setFree, pinSrc,
} from './model.js';
import { BUILTINS, fmtNum, isIdent } from './expr.js';
import { generate, isExported, DEFAULTS } from './codegen.js';
import { icon, TYPE_ICON } from './icons.js';
import { demoDoc } from './examples.js';
import { zoomBy, fitView, deleteSelection, duplicateSelection, applyDim, dimLabel, COLORS, toggleLock, arrange, eqShapes, openObjectMenu, isCollapsed } from './canvas.js';
import { toggleSheet, watchOverflow, openMenu } from './ui.js';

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
  for (const s of S.doc.shapes) if (s.type !== 'dim' && s.type !== 'eq' && s.name.toLowerCase().startsWith(p)) out.push({ text: s.name + '.', label: s.name, hint: TYPE_LABEL[s.type].toLowerCase() });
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

// The free/fixed switch next to a pinned value. Free: the value is only where
// the shape happens to be, so dragging and constraints may change it. Fixed:
// it stays as typed. Typing a value fixes it; fixing keeps the current number.
function pinToggle(B, id, k) {
  const b = h('button', { class: 'pin', type: 'button' });
  b.addEventListener('click', () => {
    const s = shapeOf(id);
    if (!s) return;
    checkpoint();
    if (isFree(s, k)) setFree(s, k, false);
    else {
      if (!isNumeric(pinSrc(s, k))) {
        const v = fmtNum(S.engine.num(s, k === 'pos' ? (s.type === 'vguide' ? 'x' : 'y') : k), 2);
        if (k === 'pos') s.pos = v; else if (k === 'r') s.r = v; else (k in s.x ? s.x : s.y)[k] = v;
      }
      setFree(s, k, true);
    }
    emit('doc');
  });
  B.push(() => {
    const s = shapeOf(id);
    if (!s) return;
    const free = isFree(s, k);
    const over = S.engine.solution().overridden.has(`${id}:${k}`);
    b.classList.toggle('free', free);
    b.classList.toggle('over', over);
    b.title = over ? 'Decided by a constraint' : free ? 'Free: follows dragging and gives way to constraints. Click to fix it at this value' : isNumeric(pinSrc(s, k)) ? 'Fixed. Click to free it' : 'Fixed by a formula. Click to free it (keeps the current number)';
  });
  return b;
}
const fix = (id, k) => { const s = shapeOf(id); if (s) setFree(s, k, false); };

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
  // Enter with a bad name keeps the field open so the reason can be read
  // (it shows under the field); leaving the field gives the name up.
  const tryCommit = () => {
    const v = el.value.trim();
    const err = v !== get() ? commit(v) : null;
    el.classList.toggle('bad', !!err);
    el.title = err || '';
    return !err;
  };
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { if (tryCommit()) el.blur(); } else if (e.key === 'Escape') { el.value = get(); el.blur(); } else { el.classList.remove('bad'); el.title = ''; }
  });
  el.addEventListener('blur', () => { tryCommit(); sync(); });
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

function compactBtn(B) {
  const b = iconBtn('sliders', 'Hide sliders', () => { S.compactVars = !S.compactVars; emit('ui'); });
  B.push(() => {
    b.classList.toggle('on', !S.compactVars);
    b.title = S.compactVars ? 'Show sliders' : 'Hide sliders (more room for layers)';
    document.getElementById('vars').classList.toggle('compact', S.compactVars);
  });
  return b;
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
    h('div', { class: 'panel-head' }, h('h2', {}, 'Variables'), h('span', { class: 'head-actions' }, compactBtn(B), iconBtn('plus', 'Add variable', () => { checkpoint(); addVar(S.doc, 'v1', '10'); emit('doc'); }))),
    h('div', { class: 'var-list' }, list.length ? list : h('p', { class: 'empty' }, 'Add a variable, then use its name in any field.')),
  ];
}

// ---- objects ------------------------------------------------------------------------

let dragLayer = null;

function buildObjects(B) {
  // front-most first, like a layers list; a stack's cells sit under it
  const order = [];
  for (const head of S.doc.shapes.filter((s) => !s.parent).reverse()) {
    order.push(head);
    if (head.type === 'stack') for (const cid of head.children) { const c = shapeOf(cid); if (c) order.push(c); }
  }
  const rows = order.map((s0) => {
    const id = s0.id;
    const flip = (key) => (e) => { e.stopPropagation(); checkpoint(); const s = shapeOf(id); if (s[key]) delete s[key]; else s[key] = true; emit('doc'); };
    const warn = h('span', { class: 'obj-warn', html: icon('warn', 14) });
    const lock = h('button', { class: 'icon-btn tiny', type: 'button', onclick: flip('locked') });
    const eye = h('button', { class: 'icon-btn tiny', type: 'button', onclick: flip('hidden') });
    const exp = s0.type === 'eq' ? null : h('button', { class: 'icon-btn tiny', type: 'button', title: 'Include in generated formulas', html: icon('code', 14), onclick: (e) => { e.stopPropagation(); checkpoint(); const s = shapeOf(id); s.export = !isExported(s); emit('doc'); } });
    const note = s0.type === 'eq' ? h('span', { class: 'obj-note' }) : null;
    const el = h('div', { class: 'obj' + (s0.parent ? ' child' : ''), draggable: s0.parent ? null : 'true', onclick: (e) => select([id], e.shiftKey) },
      h('span', { class: `obj-icon t-${s0.type}`, html: icon(TYPE_ICON[s0.type], 15) }), h('span', { class: 'obj-name' }, s0.name), note, warn, s0.type === 'eq' ? null : lock, eye, exp);
    if (!s0.parent) {
      el.addEventListener('dragstart', (e) => { dragLayer = id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', s0.name); });
      el.addEventListener('dragend', () => { dragLayer = null; });
    }
    el.dataset.id = id;
    el.querySelector('.obj-name').addEventListener('dblclick', (e) => { e.stopPropagation(); renameRow(el, id); });
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); if (!S.sel.has(id)) select([id]); openObjectMenu(e.clientX, e.clientY); });
    const side = (e) => (e.offsetY < el.offsetHeight / 2 ? 'above' : 'below');
    el.addEventListener('dragover', (e) => { if (!dragLayer) return; e.preventDefault(); el.dataset.drop = side(e); });
    el.addEventListener('dragleave', () => { delete el.dataset.drop; });
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      const where = side(e);
      delete el.dataset.drop;
      if (!dragLayer || dragLayer === id) return;
      checkpoint();
      moveLayer(S.doc, dragLayer, id, where === 'above'); // higher in the list is nearer the front
      emit('doc');
    });
    B.push(() => {
      const s = shapeOf(id);
      if (!s) return;
      el.classList.toggle('on', S.sel.has(id));
      el.classList.toggle('dimmed', !!s.hidden);
      exp?.classList.toggle('on', isExported(s));
      lock.innerHTML = icon(s.locked ? 'lock' : 'unlock', 14);
      lock.classList.toggle('on', !!s.locked);
      lock.title = s.locked ? 'Locked in place. Click to unlock' : 'Lock in place';
      eye.innerHTML = icon(s.hidden ? 'eyeoff' : 'eye', 14);
      eye.classList.toggle('on', !!s.hidden);
      eye.title = s.hidden ? 'Hidden. Click to show' : 'Hide';
      if (note) note.textContent = `${s.lhs} = ${s.rhs}`;
      const err = S.engine.errors.get(id) || (isCollapsed(s) ? 'Collapsed: its width or height is zero or negative at the current values' : '');
      warn.hidden = !err;
      warn.title = err || '';
    });
    return el;
  });
  return [
    h('div', { class: 'panel-head' }, h('h2', {}, 'Layers'), h('span', { class: 'count' }, String(S.doc.shapes.length))),
    h('div', { class: 'obj-list' }, rows.length ? rows : h('p', { class: 'empty' }, 'Pick a tool above and drag on the canvas.')),
  ];
}

// ---- inspector ----------------------------------------------------------------------

const MODE_LABEL = { x0: 'x', x1: 'x1', cx: 'cx', w: 'w', y0: 'y', y1: 'y1', cy: 'cy', h: 'h' };
const modeKey = (dict) => Object.keys(dict).sort().join(',');
const mutate = (id, fn) => { checkpoint(); fn(shapeOf(id)); emit('doc'); };

// Edit a name in place in its layers row.
function renameRow(el, id) {
  const label = el.querySelector('.obj-name');
  const s = shapeOf(id);
  if (!label || !s || el.querySelector('.obj-rename')) return;
  const input = h('input', { class: 'obj-rename', type: 'text', spellcheck: 'false' });
  input.value = s.name;
  const wasDraggable = el.draggable;
  el.draggable = false;
  label.hidden = true;
  label.after(input);
  let done = false;
  const finish = (save) => {
    if (done) return;
    const name = input.value.trim();
    const err = save && name !== s.name ? renameShape(id, name) : null;
    if (err) { input.classList.add('bad'); input.title = err; return; }
    done = true;
    input.remove();
    label.hidden = false;
    el.draggable = wasDraggable;
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
    else { input.classList.remove('bad'); input.title = ''; }
  });
  input.addEventListener('blur', () => { finish(true); finish(false); });
  for (const type of ['click', 'dblclick', 'pointerdown']) input.addEventListener(type, (e) => e.stopPropagation());
  el.scrollIntoView({ block: 'nearest' });
  input.focus();
  input.select();
}
window.addEventListener('laidout:rename', (e) => {
  const el = [...document.querySelectorAll('.obj')].find((x) => x.dataset.id === e.detail);
  if (el) renameRow(el, e.detail);
});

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
  const fields = Object.keys(s[axis]).map((k) => {
    const r = row(k,
      exprField(B, { key: `${id}:${k}`, get: () => shapeOf(id)?.[axis][k], set: (v) => { shapeOf(id)[axis][k] = v; fix(id, k); } }),
      valueTag(B, () => nice(S.engine.num(shapeOf(id), k))), pinToggle(B, id, k));
    B.push(() => {
      const over = S.engine.solution().overridden.has(`${id}:${k}`);
      r.classList.toggle('over', over);
      r.title = over ? 'A constraint decides this instead' : '';
    });
    return r;
  });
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
      row(k, exprField(B, { key: `${id}:${k}`, get: () => shapeOf(id)?.[axis][k], set: (v) => { shapeOf(id)[axis][k] = v; fix(id, k); } }), valueTag(B, () => nice(S.engine.num(shapeOf(id), k))), pinToggle(B, id, k)),
    ];
  };
  return h('section', { class: 'sect' }, ...pos('x'), ...pos('y'),
    h('div', { class: 'sect-head' }, h('h3', {}, 'Size')),
    row('r', exprField(B, { key: `${id}:r`, get: () => shapeOf(id)?.r, set: (v) => { shapeOf(id).r = v; fix(id, 'r'); } }), valueTag(B, () => nice(S.engine.num(shapeOf(id), 'r'))), pinToggle(B, id, 'r')));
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

function textSection(B, id) {
  const input = h('input', { class: 'expr plain', type: 'text', spellcheck: 'false' });
  input.addEventListener('focus', () => checkpoint(`text:${id}`));
  input.addEventListener('input', () => { const s = shapeOf(id); if (s) { s.text = input.value; emit('doc'); } });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') input.blur(); });
  B.push(() => { const s = shapeOf(id); if (s && document.activeElement !== input) input.value = s.text ?? ''; });
  const set = (k) => (v) => mutate(id, (sh) => { sh[k] = v; });
  return h('section', { class: 'sect' },
    h('div', { class: 'sect-head' }, h('h3', {}, 'Text')),
    row('text', input),
    row('size', exprField(B, { key: `${id}:size`, get: () => shapeOf(id)?.size, set: (v) => { shapeOf(id).size = v; } }), valueTag(B, () => nice(S.engine.num(shapeOf(id), 'size')))),
    row('across', seg(B, [['left', 'Left'], ['center', 'Center'], ['right', 'Right']], () => shapeOf(id).ax || 'left', set('ax'))),
    row('down', seg(B, [['top', 'Top'], ['middle', 'Middle'], ['bottom', 'Bottom']], () => shapeOf(id).ay || 'top', set('ay'))),
    h('p', { class: 'hint' }, 'The text is placed inside its box. Formulas give the point it is drawn from (for centred text, the centre) and the font size.'));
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
    return null; // the card is hidden; shortcuts live under the ? button
  }
  if (ids.length > 1) {
    const rects = ids.map(shapeOf).filter((s) => s.type === 'rect' && !s.parent);
    const wrap = (dir) => { checkpoint(); const st = wrapInStack(S.doc, ids, dir); if (st) S.sel = new Set([st.id]); else dropCheckpoint(); emit('doc'); };
    return [
      h('div', { class: 'insp-head' }, h('h2', {}, `${ids.length} objects`)),
      constrainSection(ids),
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
  if (s.type === 'eq') { out.push(eqSection(B, id)); return out; }
  if (s.type === 'dim') out.push(dimSection(B, id));
  else if (isGuide(s)) {
    out.push(h('section', { class: 'sect' }, h('div', { class: 'sect-head' }, h('h3', {}, TYPE_LABEL[s.type])),
      row(s.type === 'vguide' ? 'x' : 'y', exprField(B, { key: `${id}:pos`, get: () => shapeOf(id)?.pos, set: (v) => { shapeOf(id).pos = v; fix(id, 'pos'); } }), valueTag(B, () => nice(S.engine.num(shapeOf(id), s.type === 'vguide' ? 'x' : 'y'))), pinToggle(B, id, 'pos'))));
  } else if (s.type === 'circle') out.push(circleSection(B, id));
  else if (s.parent) out.push(childSection(B, id));
  else out.push(axisSection(B, id, 'x'), axisSection(B, id, 'y'));
  if (s.type === 'stack') out.push(stackSection(B, id));
  if (s.type === 'grid') out.push(gridSection(B, id));
  if (s.type === 'text') out.push(textSection(B, id));

  const foot = h('section', { class: 'sect foot' });
  if (s.type === 'rect' || s.type === 'circle' || s.type === 'line' || s.type === 'text') {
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
  const lock = iconBtn('lock', 'Lock in place (L)', toggleLock);
  B.push(() => { const sh = shapeOf(id); if (!sh) return; lock.innerHTML = icon(sh.locked ? 'lock' : 'unlock', 16); lock.classList.toggle('active', !!sh.locked); });
  const addEq = () => {
    const sh = shapeOf(id);
    const prop = isGuide(sh) ? (sh.type === 'vguide' ? 'x' : 'y') : 'w';
    checkpoint();
    const c = createShape(S.doc, 'eq', { lhs: `${sh.name}.${prop}`, rhs: nice(S.engine.num(sh, prop)) });
    S.sel = new Set([c.id]);
    emit('doc');
  };
  out.push(h('section', { class: 'sect foot' },
    h('div', { class: 'arrange' }, lock, iconBtn('front', 'Bring to front (⇧])', () => arrange('front')), iconBtn('up', 'Bring forward (])', () => arrange('forward')), iconBtn('down', 'Send backward ([)', () => arrange('backward')), iconBtn('back', 'Send to back (⇧[)', () => arrange('back'))),
    s.type === 'dim' || s.parent ? null : h('button', { class: 'btn small', type: 'button', title: 'Add an equation involving this object', onclick: addEq }, '+ Constraint')));
  return out;
}

// Quick constraints between the selected objects. The first one selected is
// the reference; the others adjust to it.
function constrainSection(ids) {
  const items = ids.map(shapeOf).filter((s) => hasBox(s) || isGuide(s));
  const ref = items[0];
  const others = items.slice(1).filter((s) => hasBox(s) && !s.parent);
  if (!ref || !others.length) return null;
  const add = (pairs) => {
    if (!pairs.length) return;
    checkpoint();
    for (const [lhs, rhs] of pairs) createShape(S.doc, 'eq', { lhs, rhs });
    emit('doc');
  };
  const same = (anchor) => () => {
    const axis = 'xw'.includes(anchor[0]) ? 'x' : 'y';
    if (isGuide(ref) && ((ref.type === 'vguide') !== (axis === 'x') || anchor === 'w' || anchor === 'h')) return;
    const r = isGuide(ref) ? `${ref.name}.${axis}` : `${ref.name}.${anchor}`;
    add(others.map((o) => [`${o.name}.${anchor}`, r]));
  };
  const gaps = (axis) => () => {
    const [a, b] = axis === 'x' ? ['x0', 'x1'] : ['y0', 'y1'];
    const list = items.filter(hasBox).sort((p, q) => S.engine.num(p, a) - S.engine.num(q, a));
    if (list.length < 3) return;
    const first = `${list[1].name}.${a} - ${list[0].name}.${b}`;
    add(list.slice(2).map((s, i) => [`${s.name}.${a} - ${list[i + 1].name}.${b}`, first]));
  };
  const b = (label, title, fn) => h('button', { class: 'btn small', type: 'button', title, onclick: fn }, label);
  const boxes = hasBox(ref);
  return h('section', { class: 'sect' },
    h('div', { class: 'sect-head' }, h('h3', {}, 'Constrain to'), h('code', {}, ref.name)),
    boxes ? h('div', { class: 'chips' }, h('span', {}, 'Equal'), b('width', 'Same width as the first selected', same('w')), b('height', 'Same height as the first selected', same('h'))) : null,
    h('div', { class: 'chips' }, h('span', {}, 'Align'), b('left', 'Left edges', same('x0')), b('center', 'Horizontal centres', same('cx')), b('right', 'Right edges', same('x1')), b('top', 'Top edges', same('y0')), b('middle', 'Vertical centres', same('cy')), b('bottom', 'Bottom edges', same('y1'))),
    items.filter(hasBox).length > 2 ? h('div', { class: 'chips' }, h('span', {}, 'Even gaps'), b('across', 'Same horizontal gap between neighbours', gaps('x')), b('down', 'Same vertical gap between neighbours', gaps('y'))) : null,
    h('p', { class: 'hint' }, `${ref.name} was selected first, so it stays and the others adjust. Lock an object to keep it put.`));
}

function eqSection(B, id) {
  const f = (k) => exprField(B, { key: `${id}:${k}`, get: () => shapeOf(id)?.[k], set: (v) => { shapeOf(id)[k] = v; } });
  const status = h('p', { class: 'hint' });
  const target = h('select', { class: 'select', onchange: () => { checkpoint(); const c = shapeOf(id); if (target.value) c.target = target.value; else delete c.target; emit('doc'); } });
  B.push(() => {
    const c = shapeOf(id);
    if (!c) return;
    const st = S.engine.solution().status.get(id) || { state: 'error', msg: 'Not solved' };
    status.textContent = st.state === 'ok' ? 'Solved.' : st.msg;
    status.classList.toggle('bad-text', st.state === 'conflict' || st.state === 'error');
    if (document.activeElement === target) return;
    const refs = [];
    for (const side of [c.lhs, c.rhs]) for (const m of side.matchAll(/[A-Za-z_]\w*\.[A-Za-z_]\w*/g)) if (!refs.includes(m[0])) refs.push(m[0]);
    target.replaceChildren(h('option', { value: '' }, 'Automatic'), ...refs.map((r) => h('option', { value: r }, r)));
    target.value = c.target && refs.includes(c.target) ? c.target : '';
  });
  const names = () => eqShapes(shapeOf(id)).map((s) => s.name).join(', ');
  return h('section', { class: 'sect' },
    h('div', { class: 'sect-head' }, h('h3', {}, 'Constraint')),
    h('div', { class: 'equation' }, f('lhs'), h('span', { class: 'eq' }, '='), f('rhs')),
    status,
    row('adjust', target),
    h('p', { class: 'hint' }, 'Both sides can be any expression. The solver changes whichever object is free: plain numbers give way before formulas, and locked objects stay put. Pick "adjust" to choose.'),
    h('div', { class: 'derived' }, valueTag(B, () => (shapeOf(id) ? `relates ${names() || 'nothing'}` : ''))));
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

const KEYWORDS = new Set(['var', 'new', 'Object', 'const', 'float', 'def', 'return', 'lambda', 'static', 'inline', 'int', 'SimpleNamespace', 'Rect', 'Circle', 'Grid']);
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

const titled = (title, el) => { el.title = title; el.setAttribute('aria-label', title); return el; };

// Less-used output settings, folded away by default.
let outputOpen = false;
function outputOptions(B, set) {
  const check = (key, label, title) => {
    const box = h('input', { type: 'checkbox', onchange: () => set(key)(box.checked) });
    B.push(() => { box.checked = !!S.opts[key]; });
    return h('label', { class: 'check', title }, box, label);
  };
  const fnName = h('input', { class: 'expr', spellcheck: 'false', 'aria-label': 'Function name', title: 'Function name' });
  fnName.addEventListener('input', () => { const ok = isIdent(fnName.value.trim()); fnName.classList.toggle('bad', !ok); fnName.title = ok ? 'Function name' : 'Use letters, digits and _'; if (ok) set('fnName')(fnName.value.trim()); });
  B.push(() => { if (document.activeElement !== fnName) fnName.value = S.opts.fnName || 'layout'; fnName.disabled = !S.opts.wrap; });
  const tpl = (kind, label, ph) => {
    const el = h('input', { class: 'expr', spellcheck: 'false', placeholder: ph, 'aria-label': `${label} draw call` });
    el.addEventListener('input', () => set('tpl')({ ...DEFAULTS.tpl, ...S.opts.tpl, [kind]: el.value }));
    B.push(() => { if (document.activeElement !== el) el.value = S.opts.tpl?.[kind] || ''; });
    return row(label, el);
  };
  const body = h('div', { class: 'more-body' },
    row('circles', selectBox(B, [['cr', 'cx, cy, r'], ['bbox', 'x, y, d']], () => S.opts.circFmt, set('circFmt'))),
    check('round', 'Whole pixels', 'Round every exported value to a whole number (int where the language has types)'),
    h('div', { class: 'row' }, check('wrap', 'Wrap in a function', 'Inputs become the function parameters'), fnName),
    h('p', { class: 'hint' }, 'Draw call per shape, e.g. ctx.fillRect({x}, {y}, {w}, {h}); — any of {x0} {y0} {x1} {y1} {cx} {cy} {w} {h} {r} {size} {name} {text} works.'),
    tpl('rect', 'rect', 'ctx.fillRect({x}, {y}, {w}, {h});'), tpl('circle', 'circle', 'ctx.arc({cx}, {cy}, {r}, 0, 7);'),
    tpl('line', 'line', 'line({x0}, {y0}, {x1}, {y1});'), tpl('text', 'text', 'ctx.fillText({text}, {x}, {y});'));
  const d = h('details', { class: 'more' }, h('summary', {}, 'Output options'), body);
  d.open = outputOpen;
  d.addEventListener('toggle', () => { outputOpen = d.open; });
  const dot = d.querySelector('summary');
  B.push(() => { const t = S.opts.tpl || {}; dot.classList.toggle('active', !!(S.opts.round || S.opts.wrap || Object.values(t).some((x) => x && x.trim()) || S.opts.circFmt !== 'cr')); });
  return d;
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
  return [
    h('div', { class: 'panel-head' }, h('h2', {}, 'Formulas'), copy),
    h('div', { class: 'opts' },
      seg(B, [
        ['flat', 'Inputs only', 'Every formula uses input variables only'],
        ['auto', 'Auto', 'Guides, guide boxes, frames and layouts become named intermediates where they are used'],
        ['chain', 'Chained', 'Every reference is kept: shapes build on each other'],
      ], () => S.opts.level, set('level')),
      h('div', { class: 'opt-row' },
        titled('Language', selectBox(B, [['js', 'JavaScript'], ['py', 'Python'], ['java', 'Java'], ['c', 'C'], ['plain', 'Plain']], () => S.opts.lang, set('lang'))),
        titled('How boxes are written', selectBox(B, [['xywh', 'x, y, w, h'], ['xyxy', 'x0, y0, x1, y1'], ['cxywh', 'cx, cy, w, h']], () => S.opts.rectFmt, set('rectFmt'))),
        titled('How values are named', selectBox(B, [['snake', 'box_x'], ['camel', 'boxX'], ['object', 'box.x']], () => S.opts.naming, set('naming')))),
      outputOptions(B, set)),
    code,
  ];
}

// ---- toolbar and controls ---------------------------------------------------------------

const TOOLS = [
  ['select', 'select', 'Select', 'V'], null,
  ['rect', 'rect', 'Rectangle', 'R'], ['circle', 'circle', 'Circle', 'C'], ['line', 'line', 'Line (Shift for straight)', 'N'], ['text', 'text', 'Text', 'A'], ['frame', 'frame', 'Frame', 'F'], null,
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
  const mag = h('button', { class: 'snap-toggle', type: 'button', 'aria-label': 'Attach on snap', html: `${icon('magnet', 15)}<span>Attach</span>`, onclick: () => { S.attach = !S.attach; emit('ui'); } });
  B.push(() => { mag.classList.toggle('on', S.attach); mag.setAttribute('aria-pressed', String(S.attach)); mag.title = S.attach ? 'Attach on snap is on: dropping an edge on another edge or guide links them' : 'Attach on snap is off: snapping only copies the number'; });
  return [...btns, h('span', { class: 'sep' }), mag];
}

function buildControls(B) {
  const zoom = h('button', { class: 'zoom-val', type: 'button', title: 'Reset zoom to 100%', onclick: () => zoomBy(1 / S.view.z) });
  const u = iconBtn('undo', 'Undo (⌘Z)', undo), r = iconBtn('redo', 'Redo (⇧⌘Z)', redo);
  B.push(() => { zoom.textContent = `${Math.round(S.view.z * 100)}%`; u.disabled = !canUndo(); r.disabled = !canRedo(); });
  const left = iconBtn('panelL', 'Variables and layers', () => { S.hideLeft = !S.hideLeft; emit('ui'); });
  const right = iconBtn('panelR', 'Inspector and formulas', () => { S.hideRight = !S.hideRight; emit('ui'); });
  const help = iconBtn('help', 'Shortcuts (?)', () => toggleSheet());
  help.dataset.sheetToggle = '1';
  B.push(() => {
    left.classList.toggle('on', !S.hideLeft); right.classList.toggle('on', !S.hideRight);
    left.title = S.hideLeft ? 'Show variables and layers' : 'Hide variables and layers';
    right.title = S.hideRight ? 'Show inspector and formulas' : 'Hide inspector and formulas';
  });
  return [
    h('div', { class: 'ctl' }, left, right),
    h('div', { class: 'ctl' }, iconBtn('minus', 'Zoom out', () => zoomBy(0.8)), zoom, iconBtn('plus', 'Zoom in', () => zoomBy(1.25)), iconBtn('fit', 'Zoom to fit (⌘0)', fitView)),
    h('div', { class: 'ctl' }, u, r),
    h('div', { class: 'ctl' }, help),
  ];
}

function applyTheme() {
  if (S.theme) document.documentElement.dataset.theme = S.theme;
  else delete document.documentElement.dataset.theme;
}

// The mark: a drafting corner with a box set against it, and the origin
// picked out in the constraint colour.
export const LOGO = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><rect width="24" height="24" rx="6.500" fill="var(--accent)"/><path d="M7.500 6v10.500H18" fill="none" stroke="var(--on-accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><rect x="11" y="6" width="7" height="7" rx="1.800" fill="var(--on-accent)" fill-opacity=".9"/><circle cx="7.500" cy="16.500" r="2.300" fill="#d6246e" stroke="var(--accent)" stroke-width="1.200"/></svg>';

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
  const menuBtn = iconBtn('menu', 'Project', () => {
    const r = menuBtn.getBoundingClientRect();
    openMenu(r.left, r.bottom + 6, [
      { label: 'New blank layout', run: () => replaceDoc(newDoc()) },
      { label: 'Load the example', run: () => { replaceDoc(demoDoc()); fitView(); } },
      null,
      { label: 'Open a .json file…', run: () => file.click() },
      { label: 'Save as .json', run: save },
    ]);
  });
  const theme = iconBtn('moon', 'Switch theme', () => { S.theme = dark() ? 'light' : 'dark'; applyTheme(); emit('ui'); });
  B.push(() => { theme.innerHTML = icon(dark() ? 'sun' : 'moon', 16); });
  return [
    h('div', { class: 'brand' }, h('span', { class: 'logo', html: LOGO }), h('span', {}, 'LaidOut')),
    h('div', { class: 'brand-actions' }, menuBtn, theme, file),
  ];
}

const TOOL_HINT = {
  rect: 'Rectangle: drag to draw, or click for a default size',
  circle: 'Circle: drag to draw, or click for a default size',
  line: 'Line: drag from one end to the other · Shift keeps it straight',
  text: 'Text: click to place a label, or drag the box it sits in',
  frame: 'Frame: drag out the outer bounds of a screen',
  gbox: 'Guide box: drag out an area to build from',
  vguide: 'Vertical guide: click where it should sit',
  hguide: 'Horizontal guide: click where it should sit',
  dim: 'Dimension: click an edge or guide, then a second one, then type the distance',
  stack: 'Stack: drag out a row or column; its cells share the space',
  grid: 'Grid: drag out the area; set columns and rows in the inspector',
};

// Fold the side panels, keep the toolbar centred in what is left, and let the
// splitter set how the right column is shared.
function applyShell() {
  const b = document.body;
  b.classList.toggle('hide-left', S.hideLeft);
  b.classList.toggle('hide-right', S.hideRight);
  const insp = document.getElementById('inspector');
  insp.style.height = S.inspH ? `${S.inspH}px` : '';
  insp.classList.toggle('sized', !!S.inspH);
  const hint = document.getElementById('tool-hint');
  const empty = ![...S.sel].some((id) => shapeOf(id));
  insp.hidden = empty;
  document.getElementById('splitter').hidden = empty;
  const t = TOOL_HINT[S.tool];
  hint.hidden = !t;
  hint.textContent = t ? `${t} · Esc to cancel` : '';
}

function initSplitter() {
  const sp = document.getElementById('splitter'), insp = document.getElementById('inspector');
  let start = null;
  sp.addEventListener('pointerdown', (e) => { start = { y: e.clientY, h: insp.offsetHeight }; sp.setPointerCapture(e.pointerId); e.preventDefault(); });
  sp.addEventListener('pointermove', (e) => {
    if (!start) return;
    const max = insp.parentElement.clientHeight - 130;
    S.inspH = Math.round(Math.max(90, Math.min(max, start.h + e.clientY - start.y)));
    applyShell();
  });
  const end = () => { if (start) { start = null; emit('ui'); } };
  sp.addEventListener('pointerup', end);
  sp.addEventListener('pointercancel', end);
  sp.addEventListener('dblclick', () => { S.inspH = null; emit('ui'); });
}

export function initPanels() {
  applyTheme();
  initSplitter();
  for (const id of ['vars', 'objects', 'inspector']) watchOverflow(document.getElementById(id));
  let wasLeft = S.hideLeft, wasRight = S.hideRight;
  on(() => {
    applyShell();
    if (wasLeft !== S.hideLeft || wasRight !== S.hideRight) { wasLeft = S.hideLeft; wasRight = S.hideRight; fitView(); }
  });
  applyShell();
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
