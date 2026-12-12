// App state, history and persistence.

import { Engine, tidyFree, migrate } from './model.js';
import { DEFAULTS } from './codegen.js';
import { demoDoc } from './examples.js';

const DOC_KEY = 'laidout.doc.v1';
const UI_KEY = 'laidout.ui.v1';

const load = (key) => {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
};

const ui = load(UI_KEY) || {};

export const S = {
  doc: migrate(load(DOC_KEY) || demoDoc()),
  engine: null,
  sel: new Set(),
  tool: 'select',
  view: { x: 340, y: 110, z: 1 },
  attach: ui.attach ?? true,
  theme: ui.theme || null,
  opts: { ...DEFAULTS, ...(ui.opts || {}) },
  // panels: a side can be folded away; on a narrow window both start folded
  hideLeft: ui.hideLeft ?? (typeof window !== 'undefined' && window.innerWidth < 900),
  hideRight: ui.hideRight ?? (typeof window !== 'undefined' && window.innerWidth < 900),
  compactVars: !!ui.compactVars,
  inspH: ui.inspH || null, // inspector height in px once the splitter has been dragged
};
S.engine = new Engine(S.doc);

const subs = new Set();
export const on = (f) => subs.add(f);

// kinds: 'doc' (document changed), 'sel', 'tool', 'view', 'ui'
export function emit(kind = 'doc') {
  if (kind === 'doc') {
    tidyFree(S.doc);
    S.engine = new Engine(S.doc);
    for (const id of [...S.sel]) if (!S.engine.byId.has(id)) S.sel.delete(id);
    try { localStorage.setItem(DOC_KEY, JSON.stringify(S.doc)); } catch { /* storage full or blocked */ }
  }
  if (kind === 'ui') {
    try { localStorage.setItem(UI_KEY, JSON.stringify({ attach: S.attach, theme: S.theme, opts: S.opts, hideLeft: S.hideLeft, hideRight: S.hideRight, compactVars: S.compactVars, inspH: S.inspH })); } catch { /* ignore */ }
  }
  subs.forEach((f) => f(kind));
}

const undoStack = [];
const redoStack = [];
let lastKey = null;

// Record the current document before changing it. Consecutive checkpoints with
// the same key (typing in one field, dragging one slider) collapse into one step.
export function checkpoint(key = null) {
  if (key && key === lastKey) return;
  lastKey = key;
  undoStack.push(JSON.stringify(S.doc));
  if (undoStack.length > 200) undoStack.shift();
  redoStack.length = 0;
}

export function dropCheckpoint() {
  undoStack.pop();
  lastKey = null;
}

const swap = (from, to) => {
  if (!from.length) return;
  to.push(JSON.stringify(S.doc));
  S.doc = JSON.parse(from.pop());
  lastKey = null;
  emit('doc');
};
export const undo = () => swap(undoStack, redoStack);
export const redo = () => swap(redoStack, undoStack);
export const canUndo = () => undoStack.length > 0;
export const canRedo = () => redoStack.length > 0;

export function replaceDoc(doc) {
  checkpoint();
  S.doc = migrate(doc);
  S.sel.clear();
  emit('doc');
}

export function select(ids, additive = false) {
  if (!additive) S.sel.clear();
  for (const id of ids) S.sel.add(id);
  emit('sel');
}

export function setTool(tool) {
  S.tool = tool;
  emit('tool');
}
