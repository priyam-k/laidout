# laidout

A parametric layout whiteboard. Draw boxes, guides and circles on a canvas whose
top-left is `0,0`, tie them together with variables and expressions, and copy
out clean formulas for use in code that draws to a plain graphics canvas.

## Run

It is a static site with no build step and no dependencies.

```sh
npm start        # python3 -m http.server 5173, then open http://localhost:5173
npm test         # node --test
```

Any static file server works; opening `index.html` from disk does not, because
the code is loaded as ES modules.

## How it works

- **Variables** (left) are numbers with sliders, formulas such as `W - 2*pad`,
  or functions such as `col(i) = pad + i*(cw + gap)`.
- **Shapes**: rectangle, circle, frame, guide box, vertical/horizontal guide,
  dimension, plus two layout components, stack (flex row/column) and grid.
- Each axis of a box is pinned by two quantities. Switch between `x · w`,
  `x · x1`, `cx · w` and `x1 · w` in the inspector; expressions are rewritten so
  nothing moves.
- Any field takes a number or an expression. Refer to other objects by name:
  `header.y1 + gap`, `content.w/2`, `grid1.cellX(2)`.

### Building constraints graphically

- Drag or resize an edge onto another edge, a guide or a grid cell and it is
  attached (the magnet button turns this off; hold Cmd/Ctrl to skip snapping).
- The dimension tool (`D`) measures between two edges. Type a number, variable
  or expression into it to pin that distance.
- The pink labels on a selected shape are its constraints. Click one to edit it.
- Dragging changes plain numbers and numeric offsets (`a.x1 + 8`). Something
  driven purely by a formula stays put; Alt-drag detaches it.

### Formulas

The panel on the right regenerates as you edit.

- **Inputs only**: every formula in terms of input variables.
- **Auto**: guides, guide boxes, frames and layout containers become named
  intermediates where something uses them; the rest is folded in.
- **Chained**: every reference is kept, so shapes build on each other.

Boxes can be emitted as `x, y, w, h`, `x0, y0, x1, y1` or `cx, cy, w, h`
regardless of how they were pinned while designing; circles as `cx, cy, r` or
`x, y, d`. Output is JavaScript, Python, C or plain text, with `box_x`, `boxX`
or `box.x` naming.

## Code map

| File | Role |
| --- | --- |
| `src/expr.js` | expression tokenizer, parser, printer |
| `src/simplify.js` | symbolic simplifier that keeps formulas short |
| `src/model.js` | document model, evaluation engine, edit operations |
| `src/codegen.js` | formula generation (levels, formats, languages) |
| `src/canvas.js` | drawing, dragging, snapping, dimension tool |
| `src/panels.js` | variables, objects, inspector, formulas, toolbar |
| `src/store.js` | app state, undo history, local storage |
