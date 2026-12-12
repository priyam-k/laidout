# LaidOut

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
  dimension, constraint, plus two layout components, stack (flex row/column) and grid.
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

### Constraints

A constraint is an equation such as `b.w = a.w` or
`c.x0 - b.x1 = b.x0 - a.x1`. Select several objects and use the Equal, Align
and Even gaps buttons, or add one from a single object and type both sides.

All constraints are solved together as a linear system, symbolically, so three
boxes with equal widths and equal gaps spanning `L` to `R` come out as
`(R - 2*gap - L)/3`. When something has to give, plain numbers give way before
formulas, and locked objects stay where they are. A field a constraint has
taken over is shown struck through; a constraint that contradicts earlier ones
is flagged in the layers list.

### Layers

The list on the left is front-to-back. Drag rows to reorder (or `[` `]`, with
Shift for all the way), lock an object in place (`L`) so it cannot be dragged
or picked on the canvas, or hide it. Cmd/Ctrl-click on the canvas selects what
is underneath the current selection.

### Lines

The line tool (N) draws a segment between two points; hold Shift to keep it
horizontal or vertical. A line is the diagonal of a box, so it is positioned,
dimensioned, snapped and constrained exactly like a rectangle (`x0`, `x1`, `w`,
`cy` and so on refer to that box). Drag an end point to move it, including past
the other end. Formulas always give a line as its two end points, `x0, y0` to
`x1, y1`, in the direction it was drawn.

### Text

The text tool (A) places a label: click for a small one, or drag out the box
it should sit in. Double-click it to type. In the inspector, set the font
size (a number or any formula, available to others as `label.size`) and where
the text sits in its box: left, centre or right, and top, middle or bottom.
The box is positioned and constrained like a rectangle, so a label stretched
over a card and set to centre/middle stays centred in it.

Formulas give a text as the point it is drawn from plus its size: `x`, `y`,
`size`. For centred text `x` is the centre of the box, for right-aligned text
the right edge, and likewise for `y`.

### Free and fixed

Every value that places a shape is either free or fixed, as in a CAD sketcher.

- **Free** is where a shape happens to be after drawing or dragging it. Free
  values follow the mouse and are the first to give way: add a dimension or a
  constraint and the free value is what changes.
- **Fixed** is anything you typed, dimensioned or attached, and every formula.
  A fixed value changes only when you edit it.

On the canvas, fixed values of the selected shape are solid pink labels and
free ones are grey and dashed; a small arrow mark under a shape shows the
directions it can still move. In the inspector each value has a dot: filled is
fixed, dashed is free; click it to switch. Alt-drag frees a shape's position.

A box needs two values per direction. Fix a third (say the right edge of a box
whose left edge is fixed and whose width is free) and it replaces the free
one, so the box resizes. If both are already fixed the change is refused.

### Editing

Cmd/Ctrl+C, X, V and D copy, cut, paste and duplicate; copies of things that
referred to each other refer to the copies. Right-click an object, a layer row
or the empty canvas for a menu (a locked object can be right-clicked to unlock
it). Cmd/Ctrl+Z undoes.

To rename an object, double-click it on the canvas or double-click its name in
the layers list, press F2, or use Rename in the right-click menu. Formulas
and constraints that mention it are updated.

When you type a value into a dimension, the end that moves is the one that is
free: an end already positioned by this dimension, else one placed by plain
numbers. A fixed end is not changed to make room, and a locked end never
moves.

### Formulas

The panel on the right regenerates as you edit.

- **Inputs only**: every formula in terms of input variables.
- **Auto**: guides, guide boxes, frames and layout containers become named
  intermediates where something uses them; the rest is folded in.
- **Chained**: every reference is kept, so shapes build on each other.

Boxes can be emitted as `x, y, w, h`, `x0, y0, x1, y1` or `cx, cy, w, h`
regardless of how they were pinned while designing; circles as `cx, cy, r` or
`x, y, d`. Output is JavaScript, Python, Java, C or plain text, with `box_x`, `boxX`
or `box.x` naming.

**Output options** (folded under the format selectors):

- **Whole pixels** rounds every exported value, and declares it `int` in Java
  and C. Values that are already whole are left alone. Each value is rounded on
  its own, so `x + w` of one box can differ by a pixel from the `x` of its
  neighbour; export boxes as `x0, y0, x1, y1` if edges must meet exactly.
- **Wrap in a function** turns the inputs into parameters (with their current
  values as defaults where the language allows) and returns the results.
- **Draw calls**: a template per kind of shape, such as
  `ctx.fillRect({x}, {y}, {w}, {h});`, emitted once per shape, back to front,
  after the formulas. Any of `{x0} {y0} {x1} {y1} {cx} {cy} {w} {h} {r} {size}
  {name} {text}` works whatever format the formulas use.

### Trying other sizes

A frame whose width or height is an input variable (like the example's
`screen`, sized `W` by `H`) has a grip at its bottom-right corner: drag it to
scrub those variables together. A shape whose width or height comes out zero
or negative is outlined in red on the canvas and flagged in the layers list.

### Window

The two side columns fold away with the buttons at the bottom left, the bar
between the inspector and the formulas drags to share the right column, and
`?` shows every shortcut.

## Code map

| File | Role |
| --- | --- |
| `src/expr.js` | expression tokenizer, parser, printer |
| `src/simplify.js` | symbolic simplifier that keeps formulas short |
| `src/model.js` | document model, evaluation engine, edit operations |
| `src/solve.js` | symbolic linear solver for constraints |
| `src/codegen.js` | formula generation (levels, formats, languages) |
| `src/canvas.js` | drawing, dragging, snapping, dimension tool |
| `src/panels.js` | variables, objects, inspector, formulas, toolbar |
| `src/ui.js` | hover tips, context menu, inline errors, shortcut sheet |
| `src/store.js` | app state, undo history, local storage |
