# LaidOut

**A parametric layout whiteboard.** Draw a UI on a canvas, tie it together with
variables and dimensions, and copy out the formulas that position everything.

**[Open LaidOut → laidout.priyamkabra.com](https://laidout.priyamkabra.com/)**

![A keystrokes HUD laid out in LaidOut, with its dimensions on the canvas and the generated formulas on the right](docs/overview.jpg)

## Why

Real UI toolkits do layout for you. A plain graphics canvas does not: a game
HUD, a Minecraft mod screen, a Pygame menu or an embedded display is drawn with
`fillRect(x, y, w, h)` calls, and working out those numbers means doing
arithmetic in your head and re-running the program to see if you got it right.

LaidOut lets you work that arithmetic out visually. You draw the boxes, say how
they relate ("this far from that edge", "same width as that one", "centred in
this"), and it writes the formulas in terms of your own variables, ready to
paste into code.

## How it works

### 1. Define your inputs

Variables live on the left: plain numbers with sliders (`W`, `pad`, `gap`),
formulas (`W - 2*pad`) or small functions (`col(i) = pad + i*(cw + gap)`).
Drag a slider and the whole layout follows.

### 2. Draw, then pin things down

Draw rectangles, circles, lines, text, frames and guides. A freshly drawn shape
is *free*: it sits wherever you put it. You fix it by saying what it depends on.

- **Snap** an edge onto another edge, a guide or a grid cell, and it attaches.
- **Dimension** (`D`) the gap between two edges and type a number, a variable
  or any expression.
- **Constrain** several shapes at once: equal width, aligned, evenly spaced.
- **Type** into any field. Other objects are available by name:
  `header.y1 + gap`, `content.w/2`, `grid1.cellX(2)`.

Fixed values show as pink labels on the selected shape; click one to edit it in
place. Free values are grey and give way when you add a constraint.

![A selected box showing the constraints that position it, with the same values in the inspector](docs/constraints.jpg)

Stacks (flex rows and columns) and grids handle the common cases without
dimensioning every gap by hand.

### 3. Copy the formulas

The panel on the right regenerates as you edit. Choose how much structure you
want:

- **Inputs only**: every value written in terms of your input variables.
- **Auto**: guides, frames and layout containers become named intermediates
  where something uses them.
- **Chained**: every reference is kept, so shapes build on each other.

Output is JavaScript, Python, Java, C or plain text. Boxes can be written as
`x, y, w, h`, `x0, y0, x1, y1` or `cx, cy, w, h` however you drew them, and you
can round to whole pixels, wrap everything in a function of the inputs, and
emit a draw call per shape from a template such as
`g.fill({x0}, {y0}, {x1}, {y1}, KEY_COLOR);`.

![The same layout resized by its variables, with Java output wrapped in a function and rounded to whole pixels](docs/formulas.jpg)

## Features

- Rectangles, circles, lines, text, frames, guide boxes and guide lines
- Dimensions and equality constraints, solved together as one linear system
- Stack and grid layout components
- Free and fixed values shown on the canvas, as in a CAD sketcher
- Layers with ordering, lock and hide; lock a frame so it stays at `0,0`
- A corner grip on a frame sized by variables, for trying other screen sizes,
  and a warning when a shape collapses to zero or negative size
- Copy and paste, undo, right-click menu, rename by double-click
- Light and dark themes; layouts save to your browser and export as `.json`

Press `?` in the app for every shortcut.

## Try the example

The screenshots show [`examples/keystrokes-hud.laidout.json`](examples/keystrokes-hud.laidout.json),
a keystrokes overlay for a game HUD. Download it, then choose
**☰ → Open a .json file…** in the app. The built-in example
(**☰ → Load the example**) is a simpler header, sidebar and card screen.

## Run it yourself

LaidOut is a static site: plain HTML, CSS and JavaScript modules, with no build
step and no dependencies.

```sh
git clone https://github.com/priyam-k/laidout.git
cd laidout
npm start        # serves on http://localhost:5173 (needs Python 3)
npm test         # unit tests, using Node's built-in test runner
```

Any static file server works. Opening `index.html` straight from disk does
not, because browsers only load JavaScript modules over HTTP.
