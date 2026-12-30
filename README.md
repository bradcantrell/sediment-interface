# Sediment Interface

A browser-based sediment-flow sandbox and **OpenFOAM case exporter**. Draw a bed profile, place obstacles in a real-time 2D flow, and export a complete, runnable OpenFOAM case — entirely client-side, no server required.

## What it does

- **Real-time 2D flow.** A depth-averaged solver on a staggered grid, with sediment particles (deposition + erosion) and an aggrading bed. Water is conserved: all of it goes around an obstacle or through a gap. The bed is in the flow, so water speeds up over a drawn rise or a deposit and slows over a hollow. Every object has a height, set with a slider beside it when selected. Under the water it is a sill the river flows over. A wall across the whole river holds the water back until the pond reaches its top, then spills over.
- **Bed profile editor** — draw a longitudinal profile and transverse cross-sections; the bed surface is carved into the exported mesh.
- **A site of your own** — `import surface` reads a surface modeled in Rhino or Blender (an OBJ file, in meters, read in the browser and not uploaded). The whole model is shown from above with a 16:9 site window on it: drag it, turn it and set its length, and the river then runs on the ground inside it at its real size. The grid stays 160 × 90 cells, so the site's length sets the cell size (2.5 m at 400 m, 12.5 m at 2 km). A water level decides what is wet and dry, an optional upstream level slopes the water surface, a discharge in m³/s gives speeds in m/s, and water can come in and go out through any edge of the site, each inflow with its own discharge, so a tributary can join from the side. Whatever else in the model stands on the ground (a pier, a groyne, a sill) comes in as an object that can be moved, turned and given another height. Layers in the model named `inflow` or `outflow` set these openings where they meet the window's edge (`inflow_30` is an inflow of 30 m³/s). With erosion on, the water carries the ground itself (Meyer-Peter and Müller bedload from the real speeds, an Exner bed that conserves sand, slumping at the angle of repose), sped up by a bed speed-up factor. The water surface is a rigid sheet, flat or evenly sloping. The site is saved with the scene, and the OpenFOAM export writes it at real size, leaving out land and water too thin to mesh. `surface.js` is the reader, with its own checks in `dev/surface_checks.js`.
- **Drawing** — a tool bar at the top left holds the tools: select, circle, rectangle, wall, freeform, turn, delete, undo and redo, and the bed editor. Click to place an object or drag to give it its size. Undo (Ctrl or Cmd + Z) covers the objects and the drawn bed. Duplicate (Ctrl or Cmd + D, or Alt-drag) copies an object, and repeat lays it out in a row by number, spacing and direction.
- **Obstacle choreography** — each object has clips on a looping timeline.
- **Scenes as files** — `save scene` writes the drawing and its settings to a file and `open scene` brings it back, on any computer.
- **Zoom** — the mouse wheel zooms in on the pointer, up to 10x. The middle button pans, and so do Alt (Option) with a drag and the arrow keys. A thumbnail at the top left shows where you are and how far in. Shift and the wheel rotate the selected object; `0` zooms back out.
- **Touch and small screens** — one finger places, drags and resizes objects and draws the bed; two fingers pinch to zoom and drag to pan. On a touch screen or a window narrower than 900 px the tool bar moves to the bottom, and below 900 px the sidebar becomes a drawer behind the **controls** button. Resizing the window, or turning a tablet, stretches the whole scene with it, the bed and deposits included. The canvas never gets smaller than 320 × 240.
- **Model tabs** — switch between the river and the coast from the top of the sidebar. Each keeps its own scene in your browser (the objects, the drawn bed, the settings and the view), so coming back finds them where you left them; the run itself starts again.
- **OpenFOAM export** — builds a full case (`blockMeshDict`, `snappyHexMeshDict`, boundary + initial fields, obstacle and bed STLs) and downloads it as a ZIP. The ZIP runs on your own machine with `sh Allrun` (OpenFOAM 14 from openfoam.org, or v2512 or later from openfoam.com) and carries the scene as `scene.json`.
- **Open a scene** — the `open` button reads `scene.json`, or the exported ZIP itself, and puts the drawing and settings back.

## How it is built

The page is three files that load in order and share one script scope.

| File | What it is |
|---|---|
| `index.html` | The interface: canvas, sediment particles, the drawn bed and its editor, deposit, obstacles and their timeline, the 3D view, the sidebar. It knows nothing about how water moves. |
| `model.js` | The model: how the water moves. Here, the river. |
| `site.js` | What this site does with the scene. Here, the OpenFOAM export. |

`index.html` is shared. Other projects run a different kind of water on the same interface by
bringing their own `model.js` and `site.js`. The
[Coastal Sediment Interface](https://github.com/bradcantrell/coastal-sediment-interface) does
this with a wave and beach model and an XBeach export. Those projects copy `index.html` byte
for byte and check the copy against a recorded hash, so a fix to the interface is made once,
here.

## Running the interface

Fully static. Open `index.html` directly in a browser, or serve it from any static host (GitHub Pages, Netlify, `python -m http.server`, etc.). No build step, no backend.

New to it? Press **? guide** in the bottom left corner, or the `?` key, for a walkthrough that lights up each part of the screen and explains it. The key list along the bottom shows whenever the run is paused.

## Running an exported case

Unzip the exported `sediment-openfoam-case.zip`, then:

```bash
blockMesh
snappyHexMesh -overwrite      # carves obstacles + bed from the triSurface STLs
foamRun -solver incompressibleFluid
```

Those are the steps with OpenFOAM 14 from openfoam.org. With openfoam.com (tested on v2512) the last one is
`simpleFoam`. `sh Allrun` works with both. It looks at which one is loaded and uses its names.

It runs those three, then writes the position and volume of every cell at the last time
(`foamPostProcess -func writeCellCentres` and `writeCellVolumes`). After it, `python3 make_result.py`
writes `result.json`: the flow at the last time averaged by volume through the depth onto the river's
first grid (162 by 92 cells with the ring), the inflow speed from `0/U`, and the scene. It needs Python 3
and nothing else, and reads the fields a line at a time. The **open** button reads `result.json` like a
scene file. The scene comes back, and `site.js` shows three maps (OpenFOAM's speed, the live speed
averaged over 6 s, the difference) with the speed difference (rms and bias), the vector difference and
the correlation over the cells wet in both, as shares of each one's inflow speed, or in m/s on a site
with a discharge. The page has a hook for this in `index.html` (RUN RESULTS): a result opens its scene,
and once the page has loaded it goes to the backend's `openResult()`.

## Testing

```bash
node dev/headless_harness.js index.html    # exit 0 = pass
```

The harness loads the three files the way a browser does, with p5 and the DOM mocked, and
checks behaviour: the draw loop runs, sediment moves, the bed editor works through the real
mouse handlers, the model and site extension points are used, the river responds to friction
and to the bed, and the exporter builds a case from the drawn scene. 98 checks. `AGENTS.md`
describes the layers and the testing rules.

## Domain

The flow is worked out on 160 by 90 cells by default. The **grid** box in the sidebar sets it to
322 by 182 or 646 by 366 (with the one-cell border, exactly two and four times the first grid each
way). Speeds are kept in cells of the first grid on every grid, so a speed, a discharge and a grain's
pace on screen are the same on all three, and a scene saved on a finer grid opens on it. Left on **chosen for this machine** the page times its own flow steps: it goes one grid finer while a
step takes under about 2 ms, and comes back from a grid whose steps take over 16 ms. The finer
grids run on the CPU for now: about 6 times slower at 322 by 182 and far slower at 646 by 366. The
coast and the bridge's comparison stay on the first grid.

On a finer grid, in a browser with WebGPU, the flow step runs on the graphics card (`flow_gpu.js`): the
same passes as the CPU's step, with the pressure solved by multigrid-preconditioned conjugate gradient.
The card's faces come back a frame late, which the grains and the bed do not notice. The CPU keeps the
step on the first grid, while a dam holds a pond, and wherever there is no WebGPU. The box under the grid
setting says when the card is in use. `dev/gpu/` holds its checks, which need a real browser:
`solve_check.js` (the solve against the CPU's), `step_check.js` (one step, then sixty, against the
CPU's) and `page_check.js` (the page itself, on the CPU and on the card).

On a finer grid with erosion on, the bed step runs on a worker thread, off the page's frame. It is the
same code: the worker is handed the page's own erosion functions, this step's speeds and the bed, and
gives the bed back. One bed step is out at a time, so on a slow machine the bed takes fewer steps than
the flow. Driven one step at a time it leaves the same bed as the page to the last bit
(`dev/gpu/bed_check.js`, which needs a browser but no card). The first grid keeps its bed step on the page.

On an imported site with a discharge, the water surface can be given or worked out (the button under the
site's settings). Given, it is the level you set, flat or sloping, and the water moves under it as under a
lid. Worked out, the water finds its own surface from that level at the outflow: it slopes down the reach
by what the bed's friction takes, backs up above a narrows, and floods or leaves ground as it rises and
falls. The same solve does both (a semi-implicit free surface, after Casulli 1990), so the step is as long
as the lid's. Hydraulic jumps and bores come out smeared. On the finer grids the card takes this step as it takes the
lid's: the surface is the pressure the card keeps from step to step, and it comes back to the page with the
speeds (`dev/gpu/free_check.js` sets the card's surface beside the CPU's). The worked-out surface is drawn on the site as thin blue lines of equal water height, close
together where the surface falls fast, each marked with its height above the outflow level, and the site's
note gives the interval. Under a worked-out surface a wall is a weir. The water rises behind it, and once it stands over the wall's
top the wall spills by the broad-crested weir formula (q = 1.705 H^1.5 for each meter of crest, less where
the water below drowns it), on the CPU and on the card. A wall askew to the grid spills over its own
length. The site's note says how much goes over walls. An object with its top under the level you set is
raised ground at that height. Under the given surface walls are solid, as before.

An OpenFOAM case of a site with a worked-out surface (the bridge's bake) is drawn in depth under that surface,
as a sloping one is: the depth of water is right everywhere, and ground the surface leaves dry is land. A wall
that spills goes to the case as a sill as far under the lid as the water stands over the wall.
`dev/vof/weir_slice.sh` runs the weir check's wall in OpenFOAM with a real free surface (two fluids).

A site can be sculpted while the river runs (stage 3, step 3a). **raise**, **lower** and **smooth** are a brush
on the ground, as wide as `brush r` and as fast as `sculpt (m/s)` under its middle, with shift turning raise
into lower. What the brush does is a layer of its own (`terrain.sculpt`, meters a cell) over the imported
heights, apart from what the water cuts and builds (`terrain.dz`): **reset bed** undoes the water's work and
keeps the sculpting, **clear** the other way round. It is saved with the scene, carried from grid to grid,
kept when the same window is run again, and an OpenFOAM case is given the sculpted ground. Ground raised
through the water is land and a bank cut under it is water. The note counts the cut and the fill in cubic meters.

Ground can be marked hard (stage 3, step 3b): rock, paving, a revetment. **hard ground** is a mode of the same
brush (shift rubs it off), and a layer of the model whose name starts with rock, hard, paving, paved, pavement,
stone, concrete, riprap or revetment is part of the ground and marks it hard, where it used to come in as an
object. `terrain.hard` is one byte a cell. The bed does not go below hard ground. Sand can lie on it, and a
cell with less than 5 cm of sand carries that share of what the flow could carry, none when bare (the fixed
layer of Struiksma 1999, as Delft3D has it), so sand from upstream crosses rock as a thin sheet. Hard ground
does not slump. It is drawn as a fine hatch, saved with the scene and left out of an OpenFOAM case.

`flow_swe.js` is a second, explicit shallow-water solver for the same grid. No page loads it: it is the
reference the page's free surface is checked against, and is itself checked against cases with known
answers (`node dev/swe/swe_checks.js`). `dev/swe/lid_compare.js` sets a site under the lid beside the same
site under the explicit solver.

The exported domain is a channel 12.8 m long and 2.0 m deep, as wide as the canvas is tall at the same scale (5.77 m on a 1280 × 577 canvas). Obstacles, the drawn bed and the deposit keep the positions they have on the page. A drawn bed maps to up to 0.5 m of relief, and the deposit is added on top, carved by `snappyHexMesh` from `constant/triSurface/bed.stl`.

## License

[MIT](LICENSE)
