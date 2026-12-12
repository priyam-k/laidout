// Small UI pieces shared by the canvas and the panels: hover tips and the
// context menu.

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

// ---- hover tips ---------------------------------------------------------------
//
// Anything with a `title` gets our own tip instead of the browser's: the
// attribute is moved to data-tip as soon as it appears, so code can keep
// setting `title` as usual.

let tip = null;
let tipTimer = 0;
let tipFor = null;
let lastHidden = 0;

const adopt = (node) => {
  if (!node.hasAttribute('title')) return;
  const t = node.getAttribute('title');
  node.removeAttribute('title');
  if (t) node.dataset.tip = t; else delete node.dataset.tip;
  if (node === tipFor) { if (t) fill(t); else hideTip(); }
};

function fill(text) {
  // "Undo (⌘Z)" -> label plus a key cap
  const m = /^(.*\S)\s+\(([^()]{1,12})\)$/.exec(text);
  tip.replaceChildren(el('span', '', m ? m[1] : text));
  if (m) tip.append(el('kbd', '', m[2]));
}

function place(x, y, above) {
  tip.hidden = false;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  const left = Math.max(8, Math.min(window.innerWidth - w - 8, x - w / 2));
  let top = above ? y - h - 8 : y + 8;
  if (top + h > window.innerHeight - 8) top = y - h - 8 - (above ? 0 : 24);
  if (top < 8) top = 8;
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}

export function hideTip() {
  clearTimeout(tipTimer);
  if (tip && !tip.hidden) { tip.hidden = true; lastHidden = Date.now(); }
  tipFor = null;
}

// Show a tip at a point (used by the canvas, which has no DOM node per shape).
export function showTip(text, x, y) {
  if (!tip) return;
  if (tipFor === text) { place(x, y + 10, false); return; }
  hideTip();
  tipFor = text;
  fill(text);
  place(x, y + 10, false);
}

export function initTips() {
  tip = el('div', 'tip');
  tip.hidden = true;
  tip.setAttribute('role', 'tooltip');
  document.body.append(tip);
  document.querySelectorAll('[title]').forEach(adopt);
  new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'attributes') adopt(m.target);
      else for (const n of m.addedNodes) if (n.nodeType === 1) { adopt(n); n.querySelectorAll('[title]').forEach(adopt); }
    }
  }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['title'] });

  document.addEventListener('mouseover', (e) => {
    const node = e.target.closest?.('[data-tip]');
    if (node === tipFor) return;
    if (typeof tipFor !== 'string') hideTip();
    if (!node) return;
    tipFor = node;
    tipTimer = setTimeout(() => {
      if (tipFor !== node || !node.isConnected || !node.dataset.tip) return;
      fill(node.dataset.tip);
      const r = node.getBoundingClientRect();
      const below = r.bottom + 60 < window.innerHeight;
      place(r.left + r.width / 2, below ? r.bottom : r.top, !below);
    }, Date.now() - lastHidden < 400 ? 0 : 320);
  });
  document.addEventListener('mouseout', (e) => {
    if (tipFor && typeof tipFor !== 'string' && !tipFor.contains(e.relatedTarget)) hideTip();
  });
  for (const type of ['mousedown', 'keydown', 'wheel']) document.addEventListener(type, hideTip, { capture: true, passive: true });
}

// ---- context menu -----------------------------------------------------------------

let menu = null;

export function closeMenu() {
  if (!menu) return;
  menu.remove();
  menu = null;
  document.removeEventListener('pointerdown', outside, true);
  document.removeEventListener('keydown', menuKey, true);
  window.removeEventListener('blur', closeMenu);
  window.removeEventListener('resize', closeMenu);
}

const outside = (e) => { if (menu && !menu.contains(e.target)) closeMenu(); };

function menuKey(e) {
  if (!menu) return;
  const items = [...menu.querySelectorAll('button:not(:disabled)')];
  const at = items.indexOf(document.activeElement);
  if (e.key === 'Escape') closeMenu();
  else if (e.key === 'ArrowDown') items[(at + 1) % items.length]?.focus();
  else if (e.key === 'ArrowUp') items[(at - 1 + items.length) % items.length]?.focus();
  else if (e.key === 'Enter' || e.key === ' ') { if (at >= 0) items[at].click(); }
  else if (e.key !== 'Tab') return;
  e.preventDefault();
  e.stopPropagation();
}

// items: [{ label, key, run, disabled, danger, checked }] with null as a separator
export function openMenu(x, y, items) {
  closeMenu();
  hideTip();
  items = items.filter((it, i) => it || (i > 0 && items[i - 1] && i < items.length - 1));
  if (!items.length) return;
  menu = el('div', 'menu');
  menu.setAttribute('role', 'menu');
  for (const it of items) {
    if (!it) { menu.append(el('div', 'menu-sep')); continue; }
    const b = el('button', 'menu-item' + (it.danger ? ' danger' : ''));
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.disabled = !!it.disabled;
    b.append(el('span', 'menu-check', it.checked ? '✓' : ''), el('span', 'menu-label', it.label));
    if (it.key) b.append(el('span', 'menu-key', it.key));
    b.addEventListener('click', () => { closeMenu(); it.run(); });
    b.addEventListener('mouseenter', () => b.focus());
    menu.append(b);
  }
  menu.addEventListener('contextmenu', (e) => e.preventDefault());
  document.body.append(menu);
  const w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - w - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - h - 8))}px`;
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', menuKey, true);
  window.addEventListener('blur', closeMenu);
  window.addEventListener('resize', closeMenu);
}

export const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';

// ---- inline errors ---------------------------------------------------------------
//
// While a field with a problem has focus, say what the problem is right under
// it (fields mark themselves with the class `bad` and put the reason in `title`).

let errEl = null;
function syncError() {
  const a = document.activeElement;
  const msg = a && a.matches?.('input.bad') && (a.dataset.tip || a.title);
  if (!msg) { errEl.hidden = true; return; }
  errEl.textContent = msg;
  errEl.hidden = false;
  const r = a.getBoundingClientRect();
  const w = errEl.offsetWidth, h = errEl.offsetHeight;
  errEl.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.left))}px`;
  errEl.style.top = `${r.bottom + 4 + h > window.innerHeight - 8 ? r.top - h - 4 : r.bottom + 4}px`;
}
export function initErrors() {
  errEl = el('div', 'field-error');
  errEl.hidden = true;
  errEl.setAttribute('role', 'alert');
  document.body.append(errEl);
  const later = () => setTimeout(syncError, 0);
  for (const type of ['input', 'focusin', 'focusout', 'keyup', 'scroll']) document.addEventListener(type, later, true);
}

// ---- overflow shadows -----------------------------------------------------------
//
// Mark scrollable cards with can-up / can-down so the stylesheet can fade the
// edge that hides more content.

export function watchOverflow(node) {
  const update = () => {
    node.classList.toggle('can-up', node.scrollTop > 2);
    node.classList.toggle('can-down', node.scrollHeight - node.clientHeight - node.scrollTop > 2);
  };
  node.addEventListener('scroll', update, { passive: true });
  new ResizeObserver(update).observe(node);
  new MutationObserver(update).observe(node, { childList: true, subtree: true });
  update();
}

// ---- shortcut sheet --------------------------------------------------------------

const SHEET = [
  ['Tools', [['V', 'Select'], ['R', 'Rectangle'], ['C', 'Circle'], ['N', 'Line'], ['A', 'Text'], ['F', 'Frame'], ['B', 'Guide box'], ['G / H', 'Vertical / horizontal guide'], ['D', 'Dimension'], ['S', 'Stack'], ['T', 'Grid']]],
  ['Objects', [['L', 'Lock or unlock'], ['F2', 'Rename'], ['[  ]', 'Send backward / bring forward'], ['⇧[  ⇧]', 'Send to back / bring to front'], ['Arrows', 'Nudge (⇧ for 10)'], ['⌫', 'Delete'], ['MOD C X V D', 'Copy, cut, paste, duplicate'], ['MOD Z', 'Undo (⇧ to redo)']]],
  ['Mouse', [['Alt-drag', 'Free a fixed shape and move it'], ['MOD -drag', 'Move or draw without snapping'], ['MOD -click', 'Select what is underneath'], ['⇧-drag', 'Keep a new line straight'], ['Double-click', 'Rename, or edit a text or dimension'], ['Right-click', 'Menu'], ['Space-drag', 'Pan'], ['MOD -scroll', 'Zoom']]],
];
let sheet = null;
const sheetOutside = (e) => { if (sheet && !sheet.contains(e.target) && !e.target.closest?.('[data-sheet-toggle]')) toggleSheet(false); };
const sheetKey = (e) => { if (e.key === 'Escape') toggleSheet(false); };
export function toggleSheet(show = !sheet) {
  if (!show) {
    if (!sheet) return;
    sheet.remove();
    sheet = null;
    document.removeEventListener('pointerdown', sheetOutside, true);
    document.removeEventListener('keydown', sheetKey, true);
    return;
  }
  if (sheet) return;
  sheet = el('div', 'sheet card');
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-label', 'Keyboard shortcuts');
  const mod = MOD === '⌘' ? '⌘' : 'Ctrl';
  for (const [title, rows] of SHEET) {
    const col = el('div', 'sheet-col');
    col.append(el('h3', '', title));
    for (const [keys, what] of rows) {
      const r = el('div', 'sheet-row');
      r.append(el('kbd', '', keys.replace('MOD ', mod + (mod === '⌘' ? '' : '+')).replace('+-', '-')), el('span', '', what));
      col.append(r);
    }
    sheet.append(col);
  }
  document.body.append(sheet);
  document.addEventListener('pointerdown', sheetOutside, true);
  document.addEventListener('keydown', sheetKey, true);
}

