import { S, on } from './store.js';
import { initCanvas, draw, fitView, resetTransient } from './canvas.js';
import { initPanels } from './panels.js';
import { initTips, initErrors } from './ui.js';

initTips();
initErrors();
initPanels();
initCanvas(document.getElementById('canvas'));
on((kind) => {
  if (kind === 'tool') resetTransient();
  document.body.dataset.tool = S.tool;
  draw();
});
document.body.dataset.tool = S.tool;
requestAnimationFrame(fitView);
