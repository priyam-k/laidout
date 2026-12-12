// Starter documents.

export function demoDoc() {
  const v = (name, expr, max = 100, min = 0) => ({ id: 'v_' + name, name, expr, min, max, step: 1 });
  return {
    version: 2,
    vars: [v('W', '520', 900, 200), v('H', '340', 700, 160), v('pad', '16', 60), v('gap', '10', 40), v('headerH', '48', 120, 20), v('sideW', '120', 260, 40)],
    shapes: [
      { id: 's_screen', type: 'frame', name: 'screen', locked: true, x: { x0: '0', w: 'W' }, y: { y0: '0', h: 'H' } },
      { id: 's_content', type: 'gbox', name: 'content', x: { x0: 'screen.x0 + pad', x1: 'screen.x1 - pad' }, y: { y0: 'screen.y0 + pad', y1: 'screen.y1 - pad' } },
      { id: 's_header', type: 'rect', name: 'header', color: 'blue', x: { x0: 'content.x0', w: 'content.w' }, y: { y0: 'content.y0', h: 'headerH' } },
      { id: 's_avatar', type: 'circle', name: 'avatar', color: 'amber', x: { x1: 'header.x1 - 8' }, y: { cy: 'header.cy' }, r: 'headerH/2 - 8' },
      { id: 's_body', type: 'stack', name: 'body', dir: 'row', padX: '0', padY: '0', gap: 'gap', justify: 'start', align: 'stretch', children: ['s_side', 's_main'], x: { x0: 'content.x0', x1: 'content.x1' }, y: { y0: 'header.y1 + gap', y1: 'content.y1' } },
      { id: 's_side', type: 'rect', name: 'sidebar', color: 'green', parent: 's_body', basis: 'sideW', cross: '40', x: { x0: '0', w: '40' }, y: { y0: '0', h: '40' } },
      { id: 's_main', type: 'rect', name: 'main', color: 'violet', parent: 's_body', basis: '1fr', cross: '40', x: { x0: '0', w: '40' }, y: { y0: '0', h: '40' } },
      { id: 's_card', type: 'rect', name: 'card', color: 'rose', free: { x0: true, y0: true }, x: { x0: '230', w: '180' }, y: { y0: '150', h: '90' } },
      { id: 's_eq1', type: 'eq', name: 'centerX', lhs: 'card.cx', rhs: 'main.cx' },
      { id: 's_eq2', type: 'eq', name: 'centerY', lhs: 'card.cy', rhs: 'main.cy' },
    ],
  };
}
