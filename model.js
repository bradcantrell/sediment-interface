// model.js: the river model for the Sediment Interface.
//
// index.html is the shared interface: the canvas, the sediment particles, the drawn bed, the
// obstacles and their timeline, the 3D view, the sidebar. It knows nothing about how water
// moves. This file is the model that tells it: a real-time 2D depth-averaged flow solver on a
// staggered (MAC) grid for a channel with an inflow on the left and an open outflow on the
// right, with the bed, drawn and deposited, acting on the flow as depth.
//
// It runs in index.html's scope, after it, and registers itself at the bottom of this file
// with registerModel(). See MODEL EXTENSION POINT in index.html for what the interface asks
// of a model. What it shares with the interface: the flow grid (NX, NY, IX, SIZE, cellW,
// cellH), the fields it writes (u, v), the obstacle mask it reads (solid), the bed it reads
// (bedPoints, computeUserBedZ, depoZ, depoGrid, GW, GH, DEPO_CELL), and DT.
//
// Other repos can use this same file unchanged, vendored with index.html. A different
// kind of water (waves, tide) is a different model.js.

// ─────────────────────────────────────────────
// PARAMETERS
// ─────────────────────────────────────────────
const VISC = 0.00005;
// Sediment rules the interface's particle code reads through model.rules.
const MIN_PARTICLE_AGE = 0.8;
const MIN_TRAVEL_X = 100;
const MAX_PARTICLE_AGE = 30;

// Tunable simulation parameters
let inflowVel = 2.5;
let settleThresh = 0.20;
let erosionThresh = 1.0;
let settleProb = 0.012;
// Bed friction (1/s), the slider. A drag on the flow before the pressure solve (macDrag()):
// the river still carries all its water, but shallow and rough ground turn it aside. It also
// slows the water nearest the bed, where the grains travel (nearBed()), so more settles and
// less is lifted.
let friction = 0.0;
// Friction zones: a per-cell coefficient ADDED to the global friction, painted with a brush.
// The water goes around a rough patch, and the grains crossing it slow down, so it gathers
// deposit and resists erosion relative to its surroundings.
let fricGrid = null, fricDampGrid = null, fricDirty = true;
let fricUsed = NaN;   // the global friction fricDampGrid was built with
let fricMode = 0, fricPaint = 1.0, fricRadius = 40;   // 0 = off, 1 = add, 2 = subtract
let fricBuffer = null;

function ensureFricGrid() {
  let n = GW * GH;
  if (!fricGrid || fricGrid.length !== n) {
    fricGrid = new Float32Array(n);
    fricDampGrid = new Float32Array(n);
    fricDirty = true;
  }
  if (!fricBuffer) fricBuffer = createGraphics(width, height);
}

// Bilinear friction at a point (used for display and for anything sampled per particle).
function frictionAt(x, y) {
  if (!fricGrid) return 0;
  let fx = x / DEPO_CELL - 0.5, fy = y / DEPO_CELL - 0.5;
  let i = Math.floor(fx), j = Math.floor(fy);
  if (i < 0 || j < 0 || i >= GW - 1 || j >= GH - 1) return 0;
  let tx = fx - i, ty = fy - j;
  let a = fricGrid[j*GW+i], b = fricGrid[j*GW+i+1];
  let c = fricGrid[(j+1)*GW+i], d = fricGrid[(j+1)*GW+i+1];
  return (a*(1-tx)+b*tx)*(1-ty) + (c*(1-tx)+d*tx)*ty;
}

function paintFriction(x, y, mode) {
  ensureFricGrid();
  let r = Math.max(1, fricRadius / DEPO_CELL), r2 = r*r;
  let ci = x / DEPO_CELL, cj = y / DEPO_CELL;
  let i0 = Math.max(0, Math.floor(ci - r)), i1 = Math.min(GW-1, Math.ceil(ci + r));
  let j0 = Math.max(0, Math.floor(cj - r)), j1 = Math.min(GH-1, Math.ceil(cj + r));
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      let dx = i - ci, dy = j - cj, d2 = dx*dx + dy*dy;
      if (d2 > r2) continue;
      let w = 1 - Math.sqrt(d2) / r;         // soft edge
      let k = j * GW + i;
      let target = (mode === 2) ? 0 : fricPaint;   // subtract blends back toward zero
      fricGrid[k] = fricGrid[k] * (1 - w) + target * w;
    }
  }
  fricDirty = true;
  redrawFricBuffer();
}

function redrawFricBuffer() {
  if (!fricBuffer) return;
  fricBuffer.clear();
  if (!fricGrid) return;
  let step = 8;
  fricBuffer.noStroke();
  for (let py = 0; py < height; py += step) {
    for (let px = 0; px < width; px += step) {
      let f = frictionAt(px, py);
      if (f <= 0.01) continue;
      let t = Math.min(1, f / 3);
      fricBuffer.fill(255, 120, 40, 25 + t * 95);
      fricBuffer.rect(px, py, step, step);
    }
  }
}
// Fraction of settleProb used by the on-bed settle chance (see updateParticles). Sized so a
// particle entering at the inflow can cross the reach rather than depositing within a second.
const BED_SETTLE_ON_BED = 0.25;
let erosionProb = 0.02;

// ─────────────────────────────────────────────
// FLUID SOLVER
// ─────────────────────────────────────────────
// Boundary copy for the cell fields the interface reads (u, v): the inflow and outflow
// columns copy their neighbour, the banks mirror v (b = 2) so nothing crosses them.
function setBnd(b, x) {
  for (let j = 1; j <= NY; j++) { x[IX(0, j)] = x[IX(1, j)]; x[IX(NX+1, j)] = x[IX(NX, j)]; }
  for (let i = 1; i <= NX; i++) {
    x[IX(i, 0)] = b === 2 ? -x[IX(i, 1)] : x[IX(i, 1)];
    x[IX(i, NY+1)] = b === 2 ? -x[IX(i, NY)] : x[IX(i, NY)];
  }
  x[IX(0, 0)] = 0.5 * (x[IX(1, 0)] + x[IX(0, 1)]);
  x[IX(0, NY+1)] = 0.5 * (x[IX(1, NY+1)] + x[IX(0, NY)]);
  x[IX(NX+1, 0)] = 0.5 * (x[IX(NX, 0)] + x[IX(NX+1, 1)]);
  x[IX(NX+1, NY+1)] = 0.5 * (x[IX(NX, NY+1)] + x[IX(NX+1, NY)]);
}

// ── The drawn bed in the flow ──
// The solver is depth-averaged: it conserves discharge (div(h u) = 0, h = water depth), so
// flow speeds up over shallows and more of it goes through the deep part of a section.
//
// Depth is relative, 1 = the full water column, from the same mapping the OpenFOAM export
// uses (bridge/case_generator.js: a 2.0 m channel, and 160 px of drawn bed is 0.5 m of
// relief, clamped there). So 640 px of bed would be the surface, and a drawn bed takes away
// at most a quarter of the depth. Accumulated deposit sits on top of the drawn bed at the
// same scale (up to DEPO_MAX, another quarter), so the flow responds as sediment builds up:
// it runs faster over a growing bar, which in turn slows the settling there.
// The depth is refreshed whenever the bed surface is (every 0.5 s of running, and on edits).
// With no bed drawn and nothing deposited depthGrid is null and every depth is 1.
const WATER_DEPTH_PX = 640;
const BED_RELIEF_MAX_PX = 160;
let depthGrid = null, depthDirty = true;
let depthVersion = 0;                      // counts rebuilds, so the solver knows its face depths are stale
const MIN_DEPTH = 0.05;                    // the shallowest water over a submerged object (10 cm)

// ── A surface brought in from a modelling program (surface.js), 2026-12-10 ──
// With a terrain the river runs on real ground. terrain.z is the ground's height in metres at every flow
// cell (row 0 the window's north edge, NaN where the model has nothing), terrain.cell the cell size in
// metres, terrain.level the water level at the outflow (terrainLevel() for a sloping surface). The water
// surface is still a rigid lid, so the depth of a cell is the level there less the ground, and ground that stands above the water (or less than
// TERRAIN_DRY_M under it), and ground the model does not cover, is dry: solid to the flow and to the
// grains (model.solidCells). Depths go to the solver relative to the deepest water in the window
// (terrain.dref, metres), since div(h u) = 0 only sees ratios of depth.
// Deposit lies on the ground at the scale it always had (640 px to 2 m), so the flow answers to it; the
// drawn bed is left out, the terrain is the bed. An object with its top under the water is raised
// ground up to that top.
// There are no ponds on a terrain: water cut off from the outflow by dry ground stands still (a dam's
// pond and its spill belong to walls with a height, not to land).
// Stage 2, steps 1 and 2 of imported surfaces. No page sets a terrain yet (setTerrain is called by checks).
const TERRAIN_DRY_M = 0.05;
// The bed's roughness on a terrain, Manning's n (s/m^(1/3)): 0.03 is a natural channel, clean and winding;
// 0.02 smooth earth, 0.05 weedy or stony. Bed friction takes g n^2 U^2 / h^(4/3) from the flow, so shallow
// water runs slower: across a section under one slope the speed goes as depth^(2/3). Over one solver step
// the water travels MAC_ADV |u| cells, and the loss over a distance does not depend on how fast it is
// covered, so the drag needs no discharge: u / (1 + G |u|), G = g n^2 MAC_ADV cell / h^(4/3) (macRebuild).
// Without it the water on a shelf ran as fast as in the channel beside it: against OpenFOAM on the
// Torcello channel the speeds agreed in the mean (0.89 and 0.87 m/s) but only 0.55 cell by cell (2026-12-10).
const TERRAIN_MANNING = 0.03;
let terrain = null;
function setTerrain(t) {
  if (t && (!t.z || t.z.length !== NX * NY)) throw new Error('terrain: z must have NX * NY heights');
  terrain = t ? { z: t.z, cell: t.cell, level: t.level, levelUp: (t.levelUp == null ? t.level : t.levelUp), discharge: t.discharge || 0, dref: 1, openings: null,
                  manning: (t.manning == null ? TERRAIN_MANNING : Math.max(0, +t.manning)),
                  erosion: !!t.erosion, grain: +t.grain > 0 ? +t.grain : 0.0005, morfac: +t.morfac > 0 ? +t.morfac : 200, dz: t.dz || null, bedDirty: 0, free: !!t.free, eta: null, wet: null, freeNo: 0, hard: null,
                  inflow: t.inflow ? [Math.min(t.inflow[0], t.inflow[1]), Math.max(t.inflow[0], t.inflow[1])] : null } : null;
  depthDirty = true; solidMaskDirty = true; objSig = null;
  if (mac) mac.built = false;
  if (t && t.openings) setTerrainOpenings(t.openings);
  if (terrain && t.sculpt && t.sculpt.length === NX * NY) terrainSculptSet(t.sculpt);
  if (terrain && t.hard && t.hard.length === NX * NY) terrainHardSet(t.hard);
  if (terrain && terrain.free) terrainFreeStart();
}
// ── Sculpting the ground (stage 3, step 3a, 2026-12-13) ──
// A brush raises, lowers and smooths the imported ground while the river runs. What it does is kept as a
// layer of its own, terrain.sculpt (metres a cell), apart from what the water cuts and builds (terrain.dz):
// 'reset bed' undoes the water's work and leaves the sculpting, 'clear sculpting' the other way round.
// terrain.z is the ground the river runs on, the imported heights (terrain.z0, kept from the first stroke)
// with the sculpting on them, so everything that reads terrain.z reads the sculpted ground. Where the
// model has no ground there is nothing to sculpt.
let sculptMode = 0, sculptRate = 0.5;      // 0 off, 1 raise, 2 lower, 3 smooth; metres a second under the middle of the brush
function terrainSculptSet(s) {
  const T = terrain; if (!T) return;
  if (!T.z0) { T.z0 = T.z; T.z = new Float32Array(T.z0); }
  T.sculpt = s ? Float32Array.from(s) : null;
  if (T.sculpt) for (let q = 0; q < T.z.length; q++) { if (!(T.z0[q] === T.z0[q])) T.sculpt[q] = 0; T.z[q] = T.z0[q] + T.sculpt[q]; }
  else { T.z = T.z0; T.z0 = null; }
  terrainSculptChanged();
}
function terrainSculptChanged() {
  const T = terrain; if (!T) return;
  T.top = undefined; T.sculptNo = (T.sculptNo || 0) + 1;
  let cut = 0, fill = 0;
  if (T.sculpt) for (let q = 0; q < T.sculpt.length; q++) { const v = T.sculpt[q]; if (v > 0) fill += v; else cut -= v; }
  T.sculptCut = cut * T.cell * T.cell; T.sculptFill = fill * T.cell * T.cell;      // m3
  depthDirty = true; solidMaskDirty = true; if (mac) mac.built = false;
}
// One touch of the brush at canvas point (x, y), r pixels wide. mode 1 raises and 2 lowers by amount metres
// under the middle, falling off to nothing at the rim; mode 3 moves the ground a share (amount, 0 to 1) of
// the way to the mean of its neighbours, the ground as it is now with the water's work on it. The flow is
// told by terrainSculptChanged(), which the caller calls when it wants the river to answer (surfSculptFrame).
function terrainSculpt(x, y, r, mode, amount) {
  const T = terrain; if (!T || !(amount > 0)) return 0;
  if (!T.sculpt) { T.z0 = T.z; T.z = new Float32Array(T.z0); T.sculpt = new Float32Array(NX * NY); }
  const ci = x / cellW - 1.5, cj = y / cellH - 1.5, rx = Math.max(0.75, r / cellW), ry = Math.max(0.75, r / cellH);
  const i0 = Math.max(0, Math.ceil(ci - rx)), i1 = Math.min(NX - 1, Math.floor(ci + rx)), j0 = Math.max(0, Math.ceil(cj - ry)), j1 = Math.min(NY - 1, Math.floor(cj + ry));
  if (i1 < i0 || j1 < j0) return 0;
  const gr = (i, j) => { const q = i + NX * j; return T.z[q] + (T.dz ? T.dz[q] : 0); };
  let means = null;
  if (mode === 3) {          // the means first, from the ground before this touch
    means = new Float32Array((i1 - i0 + 1) * (j1 - j0 + 1));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      let sum = 0, n = 0;
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) { const ii = i + a, jj = j + b; if (ii < 0 || jj < 0 || ii >= NX || jj >= NY) continue; const g = gr(ii, jj); if (g === g) { sum += g; n++; } }
      means[(i - i0) + (i1 - i0 + 1) * (j - j0)] = n ? sum / n : NaN;
    }
  }
  let n = 0;
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
    const q = i + NX * j; if (!(T.z0[q] === T.z0[q])) continue;
    const dx = (i - ci) / rx, dy = (j - cj) / ry, d = Math.sqrt(dx * dx + dy * dy); if (d >= 1) continue;
    const w = 0.5 * (1 + Math.cos(Math.PI * d));
    if (mode === 3) { const m = means[(i - i0) + (i1 - i0 + 1) * (j - j0)]; if (m === m) T.sculpt[q] += (m - gr(i, j)) * Math.min(1, amount * w); }
    else T.sculpt[q] += (mode === 2 ? -amount : amount) * w;
    T.z[q] = T.z0[q] + T.sculpt[q]; n++;
  }
  return n;
}
// ── Hard ground (stage 3, step 3b, 2026-12-14) ──
// terrain.hard marks cells the water cannot cut: rock, paving, a revetment. The ground there (as imported
// and sculpted) is a floor the bed does not go below. Sand can lie on it and be taken off again, and a cell
// with less than BED_HARD_LAYER of sand on it carries that share of what the flow could carry, none when it
// is bare (the fixed-layer treatment of Struiksma 1999, as in Delft3D), so sand from upstream crosses rock
// as a thin sheet and bare rock gives nothing to the water. The brush still shapes it: sculpting is the
// designer's hand, not the water's. Cells are marked with the brush or come from the model's layers named
// for it (surfHardName).
const BED_HARD_LAYER = 0.05;
function terrainHardSet(h) {
  const T = terrain; if (!T) return;
  let n = 0; if (h) for (let q = 0; q < h.length; q++) if (h[q]) n++;
  T.hard = n ? Uint8Array.from(h, v => (v ? 1 : 0)) : null;
  terrainHardChanged();
}
function terrainHardChanged() {
  const T = terrain; if (!T) return;
  let n = 0; if (T.hard) for (let q = 0; q < T.hard.length; q++) n += T.hard[q];
  if (!n) T.hard = null;
  T.hardArea = n * T.cell * T.cell; T.hardNo = (T.hardNo || 0) + 1;
}
// the brush marks (on) or rubs off the cells within r pixels of canvas point (x, y); the number changed
function terrainHardPaint(x, y, r, on) {
  const T = terrain; if (!T) return 0;
  if (!T.hard) { if (!on) return 0; T.hard = new Uint8Array(NX * NY); }
  const ci = x / cellW - 1.5, cj = y / cellH - 1.5, rx = Math.max(0.75, r / cellW), ry = Math.max(0.75, r / cellH);
  const i0 = Math.max(0, Math.ceil(ci - rx)), i1 = Math.min(NX - 1, Math.floor(ci + rx)), j0 = Math.max(0, Math.ceil(cj - ry)), j1 = Math.min(NY - 1, Math.floor(cj + ry));
  let n = 0; const to = on ? 1 : 0;
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
    const q = i + NX * j, dx = (i - ci) / rx, dy = (j - cj) / ry;
    if (dx * dx + dy * dy >= 1 || !(T.z[q] === T.z[q]) || T.hard[q] === to) continue;
    T.hard[q] = to; n++;
  }
  return n;
}
function terrainSculptReset() { if (terrain && terrain.sculpt) terrainSculptSet(null); }
// the ground under flow cell (i, j), metres, with deposit and submerged objects; NaN where there is none
function terrainGround(i, j) {
  const q = (i - 1) + NX * (j - 1), z = terrain.z[q];
  return terrain.dz ? z + terrain.dz[q] : z;          // with the bed's own change, where the site erodes
}

// ── The bed moves (imported surfaces, stage 4, 2026-12-11) ──
// With terrain.erosion on and a discharge given, the ground itself is carried by the water, at rates that
// come from the real speeds and depths:
//   - bed shear from the same Manning roughness, as a Shields number: theta = n^2 U^2 / ((s - 1) d h^(1/3)),
//     s = 2.65, d the grain size;
//   - bedload by Meyer-Peter and Mueller, qb = 8 (theta - 0.047)^1.5 sqrt((s - 1) g d^3) m2/s, along the
//     flow, turned down the bed's slope (qb times BED_SLOPE times the slope: a hole fills from its sides);
//   - the bed by Exner, (1 - p) dz/dt = -div q, p = 0.4, the fluxes on the faces of the flow cells, each
//     taken from its upstream cell. What leaves one cell enters the next, so sand is neither made nor lost
//     inside the site; an inflow brings what its first cell can carry (the bed there holds), an outflow
//     takes what arrives;
//   - ground steeper than the angle of repose (32 degrees) slumps to it, cell to cell, a dry bank into
//     the water beside it, so a channel that deepens widens.
// One solver step is MAC_ADV cells of travel at speed 1, so in real time MAC_ADV * cell / scale seconds
// (scale: solver speed to m/s). The bed's time runs faster by terrain.morfac (the bed speed-up: beds move
// over hours and days), held back in any step that would move a cell more than BED_STEP_MAX.
// terrain.dz is the change in metres; terrain.z stays the ground as it was imported.
// Not here: sand in suspension (fine sand in fast water travels further than bedload takes it), grain
// sorting, a supply other than capacity. Ground that cannot erode is terrain.hard (below).
const BED_S = 2.65, BED_POROSITY = 0.4, BED_THETA_C = 0.047, BED_SLOPE = 1.5, BED_REPOSE = Math.tan(32 * Math.PI / 180), BED_STEP_MAX = 0.01;
const BED_HOT_SHARE = 0.02;      // the share of cells, the fastest-changing ones, that are held to BED_STEP_MAX by cutting their fluxes and not by slowing the whole bed
// Sand does not settle into water shallower than this. Under a water surface that cannot rise, a cell that
// fills to the surface goes dry, a dry cell cannot be cut again, and the river is squeezed into what is
// left: at an inflow the margins silted up one by one and the whole discharge ran through two jets at
// 22 m/s (2026-12-11). What a cell has no room for stays in the water and goes on downstream.
const BED_MIN_DEPTH = 0.15;
let bedStats = { time: 0, factor: 0, eroded: 0, filled: 0, in: 0, out: 0, min: 0, max: 0 };
function terrainBedReset() {
  if (!terrain) return;
  terrain.dz = null; terrain.bedDirty = 0;
  bedStats = { time: 0, factor: 0, eroded: 0, filled: 0, in: 0, out: 0, min: 0, max: 0 };
  depthDirty = true; solidMaskDirty = true; if (mac) mac.built = false;
}
// bedload a cell can carry, m2/s, for speed U (m/s) in depth h (m)
function bedloadMPM(U, h, n, d) {
  const theta = n * n * U * U / ((BED_S - 1) * d * Math.cbrt(Math.max(h, TERRAIN_DRY_M)));
  return theta > BED_THETA_C ? 8 * Math.pow(theta - BED_THETA_C, 1.5) * Math.sqrt((BED_S - 1) * 9.81 * d * d * d) : 0;
}
// The k-th smallest of the first n values of a (0-based), the value a sort would put there, found without
// sorting (Hoare's selection; it reorders a). The erosion step sorted every cell's change every step to read
// one value out of it.
function nthSmallest(a, n, k) {
  let lo = 0, hi = n - 1;
  while (lo < hi) {
    const piv = a[(lo + hi) >> 1]; let i = lo, j = hi;
    while (i <= j) { while (a[i] < piv) i++; while (a[j] > piv) j--; if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; } }
    if (k <= j) hi = j; else if (k >= i) lo = i; else break;
  }
  return a[k];
}
function terrainBedStep() {
  const T = terrain, M = mac;
  if (!T || !T.erosion || !M || !M.built || !(terrainDischarge() > 0)) return;
  const k = terrainSpeedScale(), W = NX + 2, n = T.manning > 0 ? T.manning : TERRAIN_MANNING, d = T.grain > 0 ? T.grain : 0.0005, cell = T.cell;
  if (!T.dz) T.dz = new Float32Array(NX * NY);
  if (!T.qb || T.qb.length !== SIZE) { T.qb = new Float32Array(SIZE); T.fx = new Float32Array(SIZE); T.fy = new Float32Array(SIZE); }
  const { qb, fx, fy, dz } = T, act = M.active, dr = T.dref;
  // the ground as it is now, once for the step (it was worked out again for every face that asked)
  if (!T.gnd || T.gnd.length !== SIZE) T.gnd = new Float64Array(SIZE);
  const gnd = T.gnd;
  for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) gnd[IX(i, j)] = terrainGround(i, j);
  const gz = (c) => gnd[c];
  // what each flowing cell can carry
  for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) {
    const c = IX(i, j);
    qb[c] = act[c] ? bedloadMPM(k * Math.hypot(u[c], v[c]), depthGrid[c] * dr, n, d) : 0;
  }
  // hard ground carries only the sand that lies on it
  const hard = T.hard && T.hard.length === NX * NY ? T.hard : null;
  if (hard) for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) {
    const q = (i - 1) + NX * (j - 1); if (!hard[q]) continue;
    const c = IX(i, j), on = dz[q]; qb[c] *= on >= BED_HARD_LAYER ? 1 : (on > 0 ? on / BED_HARD_LAYER : 0);
  }
  // fluxes through the faces, m2/s, positive east and south: the upstream cell's load times the share of its
  // speed across the face, and the slope term down the bed
  fx.fill(0); fy.fill(0);
  for (let j = 1; j <= NY; j++) for (let i = 1; i < NX; i++) {
    const c = IX(i, j); if (!M.openU[c]) continue;
    const up = M.uF[c] >= 0 ? c : c + 1, sp = Math.hypot(u[up], v[up]);
    fx[c] = (sp > 1e-9 ? qb[up] * M.uF[c] / Math.max(sp, Math.abs(M.uF[c])) : 0) - BED_SLOPE * 0.5 * (qb[c] + qb[c + 1]) * (gz(c + 1) - gz(c)) / cell;
  }
  for (let j = 1; j < NY; j++) for (let i = 1; i <= NX; i++) {
    const c = IX(i, j); if (!M.openV[c]) continue;
    const up = M.vF[c] >= 0 ? c : c + W, sp = Math.hypot(u[up], v[up]);
    fy[c] = (sp > 1e-9 ? qb[up] * M.vF[c] / Math.max(sp, Math.abs(M.vF[c])) : 0) - BED_SLOPE * 0.5 * (qb[c] + qb[c + W]) * (gz(c + W) - gz(c)) / cell;
  }
  // the edges: an inflow brings what its cell carries, an outflow takes it
  let qIn = 0, qOut = 0;
  for (const f of M.bIn) { const c = f[3], q = qb[c]; if (f[1]) fx[f[0]] = f[2] * q; else fy[f[0]] = f[2] * q; qIn += q * cell; }
  for (const f of M.bOut) { const c = f[3], q = qb[c]; if (f[1]) fx[f[0]] = -f[2] * q; else fy[f[0]] = -f[2] * q; qOut += q * cell; }
  // the bed's change this step, held to BED_STEP_MAX
  const dtReal = MAC_ADV * GRID_K * cell / k, a0 = dtReal * (T.morfac > 0 ? T.morfac : 1) / ((1 - BED_POROSITY) * cell);
  // The step is sized by the cells that change fastest, but not by the very fastest: one hot spot (a thin
  // inflow, a jet past a pier) used to set the pace of the whole bed, down to no speed-up at all on the
  // tributary test. It is sized so that all but the fastest BED_HOT_SHARE of the cells stay within
  // BED_STEP_MAX, and those few have their fluxes cut to fit, below.
  if (!T.divs || T.divs.length !== NX * NY) T.divs = new Float32Array(NX * NY);
  const divs = T.divs; let nd = 0;
  for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) {
    const c = IX(i, j); if (!act[c]) continue;
    divs[nd++] = Math.abs(fx[c] - fx[c - 1] + fy[c] - fy[c - W]);
  }
  const worst = nd ? nthSmallest(divs, nd, Math.min(nd - 1, Math.floor(nd * (1 - BED_HOT_SHARE)))) : 0;
  const a = worst * a0 > BED_STEP_MAX ? BED_STEP_MAX / worst : a0;
  // room: a cell about to take more sand than brings its water down to BED_MIN_DEPTH, or more than BED_STEP_MAX
  // in one step, has what comes in to it cut to what fits, and a cell about to lose more than BED_STEP_MAX has
  // what leaves it cut the same way. A face's flux is one cell's loss and the next one's gain, so cutting it keeps the sand.
  // (Cutting what goes into a full cell leaves more in the cell upstream of it, which may then be full itself:
  // repeated until every cell fits, or sixteen times.)
  if (!T.room || T.room.length !== SIZE) T.room = new Float32Array(SIZE);
  if (!T.hold || T.hold.length !== SIZE) { T.hold = new Float32Array(SIZE).fill(1); T.room.fill(1); T.todo = new Int32Array(SIZE); T.tight = new Int32Array(SIZE); T.mark = new Uint8Array(SIZE);
    T.sx = new Int32Array(SIZE); T.sy = new Int32Array(SIZE); T.stampNo = 0; }
  const room = T.room, hold = T.hold, mark = T.mark; let todo = T.todo, nTodo = 0, cut = false;
  const tightCells = T.tight;
  // Only cells whose fluxes changed are looked at again. A cell that fitted and whose faces were not touched
  // still fits, so after the first pass the work is the few cells next to a cut and not the whole grid
  // (which, swept sixteen times a step, was most of the erosion step's cost).
  for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) { const c = IX(i, j); if (act[c]) todo[nTodo++] = c; }
  for (let pass = 0; pass < 16 && nTodo; pass++) {
    let nT = 0;
    for (let q = 0; q < nTodo; q++) {
      const c = todo[q]; mark[c] = 0;
      const gain = -a * (fx[c] - fx[c - 1] + fy[c] - fy[c - W]);
      // What a cell may lose (BED_STEP_MAX, and on hard ground no more than the sand on it) and what it may take
      // are met exactly: what leaves is cut to what comes in and the loss allowed, what comes in to what leaves
      // and the room there is. (The factors used to leave what goes the other way out of the sum, BED_STEP_MAX
      // over the net loss and the room over the net gain. A cell that passes far more than it may keep was cut
      // too far: a scour hole below hard ground could not refill and the sand piled up on the rock above it.)
      const outA = a * (Math.max(fx[c], 0) + Math.max(-fx[c - 1], 0) + Math.max(fy[c], 0) + Math.max(-fy[c - W], 0));
      let most = BED_STEP_MAX;
      if (hard) { const hi = c % W, hq = (hi - 1) + NX * ((c - hi) / W - 1); if (hard[hq]) most = Math.min(BED_STEP_MAX, Math.max(0, dz[hq])); }
      if (gain < -most - 1e-9) { hold[c] = outA > 0 ? Math.max(0, (outA + gain + most) / outA) : 0; room[c] = 1; tightCells[nT++] = c; continue; }
      if (gain <= 1e-9) continue;
      const i = c % W, space = Math.min(BED_STEP_MAX, Math.max(0, terrainLevelAt(i, (c - i) / W) - gnd[c] - BED_MIN_DEPTH));
      // (a cell with little water left over it keeps the stricter factor it had: along a shelf that is full from
      // end to end the exact one needs a pass for every cell of the shelf, and sixteen left the shelves dry)
      if (gain > space + 1e-9) { room[c] = space < BED_STEP_MAX ? space / gain : (outA + space) / (outA + gain); hold[c] = 1; tightCells[nT++] = c; }
    }
    if (!nT) break;
    cut = true; bedStats.passes = pass + 1;
    // a face's flux goes into one cell and out of the other: it is cut by the fuller cell's room or the
    // emptying cell's hold, whichever asks for more (each is enough for its own cell: both together froze a
    // step in the bed where it stood). Every factor is from this pass's look.
    nTodo = 0;
    const again = (c) => { const i = c % W, j = (c - i) / W; if (i >= 1 && i <= NX && j >= 1 && j <= NY && act[c] && !mark[c]) { mark[c] = 1; todo[nTodo++] = c; } };
    // each of a tight cell's four faces once, with both its cells' factors: face f lies between cell f and the next one east (x) or south (y)
    const stamp = ++T.stampNo;
    const faceX = (f) => {
      if (T.sx[f] === stamp) return; T.sx[f] = stamp;
      const i = f % W, v = fx[f]; let k = 1;
      if (v > 0) k = Math.min(i < NX ? room[f + 1] : 1, i >= 1 ? hold[f] : 1); else if (v < 0) k = Math.min(i >= 1 ? room[f] : 1, i < NX ? hold[f + 1] : 1);
      if (k !== 1) { fx[f] = v * k; again(f); again(f + 1); }
    };
    const faceY = (f) => {
      if (T.sy[f] === stamp) return; T.sy[f] = stamp;
      const j = (f - f % W) / W, v = fy[f]; let k = 1;
      if (v > 0) k = Math.min(j < NY ? room[f + W] : 1, j >= 1 ? hold[f] : 1); else if (v < 0) k = Math.min(j >= 1 ? room[f] : 1, j < NY ? hold[f + W] : 1);
      if (k !== 1) { fy[f] = v * k; again(f); again(f + W); }
    };
    for (let q = 0; q < nT; q++) { const c = tightCells[q]; faceX(c - 1); faceX(c); faceY(c - W); faceY(c); again(c); }
    for (let q = 0; q < nT; q++) { const c = tightCells[q]; room[c] = 1; hold[c] = 1; }
  }
  if (cut) {
    qIn = 0; qOut = 0;
    for (const f of M.bIn) qIn += Math.abs(f[1] ? fx[f[0]] : fy[f[0]]) * cell;
    for (const f of M.bOut) qOut += Math.abs(f[1] ? fx[f[0]] : fy[f[0]]) * cell;
  }
  let ero = 0, fil = 0;
  for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) {
    const c = IX(i, j); if (!act[c]) continue;
    let ch = -a * (fx[c] - fx[c - 1] + fy[c] - fy[c - W]);
    const q = (i - 1) + NX * (j - 1), was = dz[q];
    dz[q] += ch;
    if (hard && hard[q] && dz[q] < 0 && ch < 0) { dz[q] = Math.min(was, 0); ch = dz[q] - was; }      // (what sixteen passes of cutting left over: the rock holds)
    if (ch < 0) ero -= ch; else fil += ch;
  }
  terrainSlump();
  const A = cell * cell * (1 - BED_POROSITY), tBed = a * (1 - BED_POROSITY) * cell;      // seconds of the bed's time this step
  bedStats.time += tBed; bedStats.factor = tBed / dtReal; bedStats.eroded += ero * A; bedStats.filled += fil * A;
  bedStats.in += qIn * tBed; bedStats.out += qOut * tBed;
  // the water follows the bed: its depth is rebuilt every 12 steps, and what is wet and dry with it
  if (++T.bedDirty >= 12 * GRID_K) {             // (every 12 steps on the first grid; a finer grid's rebuild costs more and its cells' depths change as slowly)
    T.bedDirty = 0;
    let lo = 0, hi = 0; for (let q = 0; q < dz.length; q++) { if (dz[q] < lo) lo = dz[q]; if (dz[q] > hi) hi = dz[q]; }
    bedStats.min = lo; bedStats.max = hi;
    bedDepthFollows();
  }
}
// the page's side of that: depths, wet and dry, and the bed's picture are made again from the bed as it is now
function bedDepthFollows() {
  terrain.top = undefined;
  if (terrain.free && terrain.wet) terrainFreeWet();
  depthDirty = true; solidMaskDirty = true; buildSolidMask();
  if (typeof surfUI !== 'undefined') surfUI.bedSig = '';
}
// Slumping to the angle of repose: between two neighbours, one of them under water, the higher gives the
// lower half of what stands above the repose slope. Two sweeps a step; what one cell loses the other gains.
function terrainSlump() {
  const T = terrain, dz = T.dz, lim = BED_REPOSE * T.cell;
  const wetAt = (i, j) => !terrainDry(i, j);
  for (let sweep = 0; sweep < 2; sweep++) {
    for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) {
      const za = terrainGround(i, j); if (!(za === za)) continue;
      for (const [di, dj] of [[1, 0], [0, 1]]) {
        const i2 = i + di, j2 = j + dj; if (i2 > NX || j2 > NY) continue;
        const zb = terrainGround(i2, j2); if (!(zb === zb)) continue;
        const diff = za - zb; if (Math.abs(diff) <= lim) continue;
        if (!wetAt(i, j) && !wetAt(i2, j2)) continue;          // dry ground beside dry ground keeps its shape
        // a bank that came in steeper than repose (a quay, a cut bank) stands as it was drawn, until the bed makes it steeper
        if (Math.abs(diff) <= Math.abs(T.z[(i - 1) + NX * (j - 1)] - T.z[(i2 - 1) + NX * (j2 - 1)]) + 1e-6) continue;
        const stand = Math.max(lim, Math.abs(T.z[(i - 1) + NX * (j - 1)] - T.z[(i2 - 1) + NX * (j2 - 1)]));
        let move = 0.5 * (Math.abs(diff) - stand) * 0.5 * Math.sign(diff);
        // what slides into water does not fill it past BED_MIN_DEPTH either
        const lowWet = move > 0 ? wetAt(i2, j2) : wetAt(i, j), lowZ = move > 0 ? zb : za, li = move > 0 ? i2 : i, lj = move > 0 ? j2 : j;
        if (lowWet) { const space = Math.max(0, terrainLevelAt(li, lj) - lowZ - BED_MIN_DEPTH); if (Math.abs(move) > space) move = Math.sign(move) * space; }
        if (T.hard) {          // hard ground does not slide: only the sand on it does
          const hq = move > 0 ? (i - 1) + NX * (j - 1) : (i2 - 1) + NX * (j2 - 1);
          if (T.hard[hq]) { const on = Math.max(0, dz[hq]); if (Math.abs(move) > on) move = Math.sign(move) * on; }
        }
        dz[(i - 1) + NX * (j - 1)] -= move; dz[(i2 - 1) + NX * (j2 - 1)] += move;
      }
    }
  }
}
// The water surface over column i: the downstream level, or with an upstream level (levelUp) a plane
// falling from it at the inflow edge to the downstream level at the outflow edge. A river on a gradient
// needs the slope: under one flat level its upstream end is too deep and its downstream end dry.
// The lid is still rigid (the surface does not answer to the flow); it only stops being level.
function terrainLevel(i) { const T = terrain; return T.levelUp + (T.level - T.levelUp) * (Math.min(NX, Math.max(1, i)) - 0.5) / NX; }
// the water surface over cell (i, j): the given one, or with a free surface the one worked out (terrain.eta)
function terrainLevelAt(i, j) { const T = terrain; return T.free && T.eta ? T.eta[(i - 1) + NX * (j - 1)] : terrainLevel(i); }
function terrainDry(i, j) {
  const T = terrain; if (T.free && T.wet) return !T.wet[(i - 1) + NX * (j - 1)];
  const z = terrainGround(i, j); return !(terrainLevel(i) - z >= TERRAIN_DRY_M);
}

// ── A free water surface (roadmap stage 2, 2026-12-13) ──
// Under the lid the water surface is given (terrain.level) and the pressure the solver finds only steers the
// water. With terrain.free the same solve finds the surface: the pressure is the height of the water above
// the outflow level, and each cell may store water by rising (Casulli 1990, a semi-implicit free surface on
// the staggered grid). In the solver's units the cell's balance gains one term,
//     sum of h u out of the cell + sigma (p_new - p_old) = 0,    sigma = k^2 / (g ADV^2 dref),
// k being metres a second per unit of solver speed, ADV the cells travelled per step at speed 1 and dref the
// depth that h is relative to; and the surface stands eta = level + beta p above the datum, beta = k^2 / (g ADV).
// So the matrix has sigma more on its diagonal and the right-hand side sigma p_old. As gravity grows without
// bound sigma goes to nothing and this is the lid again. The step stays the lid's long one (waves are taken
// implicitly), which the explicit solver of flow_swe.js cannot do: it is kept as the reference
// (dev/swe/semi_checks.js). What this gives: a surface that slopes down the reach, water backed up above a
// narrows, ground that floods and dries. Jumps and bores come out smeared and a little slow.
// The depths the solver uses (and what is wet) follow the surface when it has moved by FREE_FOLLOW of the
// depth somewhere, or a cell should flood or dry: a cell floods when the water beside it stands
// TERRAIN_DRY_M above its ground and dries when it holds less than half that.
// Needs a discharge (the speeds must be real ones). On the card the surface is the pressure it keeps from step
// to step (flow_gpu.js, the rhs pass).
// Objects under a worked-out surface. An object's top is given from the water level you set, so it stands
// where it stood when the surface moves. One with its top under that level is raised ground (terrain.objTop,
// metres): the water over it deepens as the surface rises, and it dries like a bank when the surface falls.
//
// Walls as weirs (roadmap step 2c). One with its top above that level is a wall, and stays solid. The water
// behind it rises (it is stored, like any water under this surface), and once it stands over the top the
// wall spills: each cell of water beside the wall is joined to the cell of water across it (a link), and the
// link carries what a broad-crested weir carries, q = 1.705 H^1.5 m2/s for each metre of crest, H the upstream
// surface above the top. Where the water below also stands over the top the weir is drowned and carries less
// (Villemonte 1947: the factor (1 - (H_below / H)^1.5)^0.385). The water is taken from the cell above and
// given to the cell below in the solve's right-hand side, with nothing of its speed: the fall over a wall
// spends it. (Letting the solve carry the water over the wall's top as over ground was tried first: at this
// model's long step the head behind the wall came out 23% low and the crest gained water.)
//
// A wall that runs askew to the grid is a staircase of cells, crossed by links along the rows and along the
// columns: each link counts by how far the wall there runs across it (terrainWallDir), so the crest has its
// own length and not the staircase's.
const WEIR_CD = 1.705, WEIR_RELAX = 0.5, WEIR_MAX_CELLS = 8;
function terrainWalls() {
  const T = terrain; if (!T || !T.free) { if (T) { T.objTop = null; T.wallTop = null; } return false; }
  const sub = new Float32Array(NX * NY).fill(NaN), wall = new Float32Array(NX * NY).fill(NaN), W = NX + 2; let anyS = false, anyW = false;
  for (const ob of obstacles) {
    if (!isObstacleActive(ob)) continue;
    const top = obTop(ob); if (top == null || (top > 0 && !obIsSolid(ob))) continue;
    obstacleCells(ob, (c) => { const i = c % W, j = (c - i) / W; if (i < 1 || i > NX || j < 1 || j > NY) return;
      const q = (i - 1) + NX * (j - 1), z = terrainLevel(i) + top;
      if (top > 0) { if (!(wall[q] >= z)) wall[q] = z; anyW = true; } else { if (!(sub[q] >= z)) sub[q] = z; anyS = true; } });
  }
  const differ = (a, b) => { if (!a !== !b) return true; if (a) for (let q = 0; q < a.length; q++) if (a[q] !== b[q] && (a[q] === a[q] || b[q] === b[q])) return true; return false; };
  const changed = differ(anyS ? sub : null, T.objTop) || differ(anyW ? wall : null, T.wallTop);
  T.objTop = anyS ? sub : null; T.wallTop = anyW ? wall : null;
  return changed;
}
// the ground the water stands on under a worked-out surface: the ground, or the top of a submerged object on it
function terrainFreeGround(i, j) {
  const g = terrainGround(i, j), T = terrain;
  if (T.objTop && g === g) { const w = T.objTop[(i - 1) + NX * (j - 1)]; if (w > g) return w; }
  return g;
}
// how a wall runs at cell q: the direction of the wall's cells around it (the long axis of those within R
// cells), as [|tx|, |ty|]; a blob with no long axis counts 2 / pi each way, the mean over all directions
function terrainWallDir(q, R) {
  const wall = terrain.wallTop, i0 = q % NX, j0 = (q - i0) / NX; let n = 0, mx = 0, my = 0, sxx = 0, syy = 0, sxy = 0;
  for (let j = Math.max(0, j0 - R); j <= Math.min(NY - 1, j0 + R); j++) for (let i = Math.max(0, i0 - R); i <= Math.min(NX - 1, i0 + R); i++) {
    if (!(wall[i + NX * j] === wall[i + NX * j])) continue; n++; mx += i; my += j; sxx += i * i; syy += j * j; sxy += i * j; }
  mx /= n; my /= n; sxx = sxx / n - mx * mx; syy = syy / n - my * my; sxy = sxy / n - mx * my;
  const tr = sxx + syy, df = Math.hypot(sxx - syy, 2 * sxy), big = 0.5 * (tr + df), small = 0.5 * (tr - df);
  if (!(big > 2 * Math.max(small, 0.08))) return [0.6366, 0.6366];
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return [Math.abs(Math.cos(th)), Math.abs(Math.sin(th))];
}
// The links: every run of wall cells along a row or a column with water at both ends. Made with the solver's
// own picture (macRebuild). Each: a and b the cells of water at its ends, top the highest top between them,
// w its share of a cell's width of crest, cells the wall's cells it crosses, q what it carries now (m2/s for
// each metre of crest, positive from a to b).
function terrainWeirBuild() {
  const T = terrain, M = mac, W = NX + 2, old = T.weirs || [], was = new Map();
  for (const L of old) was.set(L.a + ':' + L.b, L);
  T.weirs = [];
  if (!T.pass || T.pass.length !== SIZE) T.pass = new Uint8Array(SIZE);
  if (!terrainFreeOn() || !T.wet || !T.wallTop) return;
  const wall = T.wallTop, isWall = (i, j) => solid[IX(i, j)] && wall[(i - 1) + NX * (j - 1)] === wall[(i - 1) + NX * (j - 1)];
  const water = (i, j) => i >= 1 && i <= NX && j >= 1 && j <= NY && M.active[IX(i, j)] && !solid[IX(i, j)];
  const scan = (alongX) => {
    const nA = alongX ? NY : NX, nB = alongX ? NX : NY, at = (a, b) => (alongX ? [b, a] : [a, b]);
    for (let a = 1; a <= nA; a++) for (let b = 1; b <= nB; b++) {
      let [i, j] = at(a, b); if (!isWall(i, j)) continue;
      const b0 = b; let top = -Infinity; const cells = [];
      while (b <= nB) { [i, j] = at(a, b); if (!isWall(i, j)) break; top = Math.max(top, wall[(i - 1) + NX * (j - 1)]); cells.push(IX(i, j)); b++; }
      const [i1, j1] = at(a, b0 - 1), [i2, j2] = at(a, b);
      if (cells.length > WEIR_MAX_CELLS || !water(i1, j1) || !water(i2, j2)) continue;
      const mid = cells[cells.length >> 1], mi = mid % W, dir = terrainWallDir((mi - 1) + NX * ((mid - mi) / W - 1), Math.min(16, 2 * cells.length + 2));      // (looked at widely enough to see past the wall's own thickness)
      const L = { a: IX(i1, j1), b: IX(i2, j2), top, w: alongX ? dir[1] : dir[0], cells, alongX, q: 0, H: 0 };
      const o = was.get(L.a + ':' + L.b); if (o) { L.q = o.q; L.H = o.H || 0; }          // what it carried goes on
      T.weirs.push(L);
    }
  };
  scan(true); scan(false);
}
// One step of the weirs: what each link carries from the surface as it stands, into the solve's right-hand
// side b (taken from the cell above, given to the cell below). The discharge moves half way to the formula's
// each step: a drowned weir answers sharply to a small change of level, and the level answers a step late.
// (On the card the surface the page reads is a few steps old; the weirs hold steady on it all the same.)
function terrainWeirStep(b) {
  const T = terrain, M = mac, W = NX + 2, ws = T.weirs; T.weirQ = 0;
  if (!ws || !ws.length || !T.eta) return false;
  const k = terrainSpeedScale(), un = 1 / (T.dref * k), eta = T.eta;
  const e = (c) => { const i = c % W; return eta[(i - 1) + NX * ((c - i) / W - 1)]; };
  let any = false;
  for (const L of ws) {
    const ea = e(L.a), eb = e(L.b), up = Math.max(ea, eb), dn = Math.min(ea, eb), H = up - L.top;
    let q = 0;
    if (H > 0.005) { q = WEIR_CD * Math.pow(H, 1.5); const Hd = dn - L.top; if (Hd > 0) q *= Math.pow(Math.max(0, 1 - Math.pow(Hd / H, 1.5)), 0.385); if (eb > ea) q = -q; }
    L.q += WEIR_RELAX * (q - L.q); if (Math.abs(L.q) < 1e-6) L.q = 0;
    L.H = Math.max(0, H);
    if (L.q !== 0) { const f = L.w * L.q * un; b[L.a] -= f; b[L.b] += f; T.weirQ += Math.abs(L.q) * L.w * T.cell; any = true; }
  }
  return any;
}
// For the interface: the wall's cells the water crosses are passable, and carry the speed of the water on the crest.
function terrainWeirShow() {
  const T = terrain, ws = T.weirs, pass = T.pass; if (!pass) return;
  if (T.passAny) { pass.fill(0); T.passAny = false; }
  if (!ws || !ws.length) return;
  const k = terrainSpeedScale();
  for (const L of ws) {
    if (L.q === 0) continue;
    const sp = L.q / Math.max(0.1, 0.667 * (L.H || 0)) / k;          // (the water on a crest stands about two thirds of the head deep)
    for (const c of L.cells) { pass[c] = 1; if (L.alongX) u[c] = sp; else v[c] = sp; }
    T.passAny = true;
  }
}
const FREE_FOLLOW = 0.03, FREE_FOLLOW_MIN = 0.3;      // (in water shallower than 0.3 m the measure is 3% of 0.3 m: the inflow's own unsteadiness moves the surface a few millimetres)
function terrainFreeOn() { const T = terrain; return !!(T && T.free && terrainDischarge() > 0); }
function terrainFreeStart() {
  const T = terrain; T.eta = new Float32Array(NX * NY); T.wet = null; T.etaBuilt = new Float32Array(NX * NY);
  terrainWalls();
  const wet = new Uint8Array(NX * NY);
  for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) { const q = (i - 1) + NX * (j - 1), lv = terrainLevel(i); T.eta[q] = lv; wet[q] = lv - terrainFreeGround(i, j) >= TERRAIN_DRY_M ? 1 : 0; }
  T.wet = wet; T.etaBuilt.set(T.eta); T.freeNo++; T.freeStartNo = (T.freeStartNo || 0) + 1;
}
// what is wet under the surface as it is now; true if any cell changed
function terrainFreeWet() {
  const T = terrain, { eta, wet } = T; let changed = false;
  if (!T.wet0 || T.wet0.length !== wet.length) T.wet0 = new Uint8Array(wet.length);
  const was = T.wet0; was.set(wet);
  for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) {
    const q = (i - 1) + NX * (j - 1), g = terrainFreeGround(i, j);
    if (!(g === g)) { if (wet[q]) { wet[q] = 0; changed = true; } continue; }
    if (was[q]) { if (eta[q] - g < 0.5 * TERRAIN_DRY_M) { wet[q] = 0; changed = true; } continue; }
    let m = -Infinity;
    if (i > 1 && was[q - 1] && eta[q - 1] > m) m = eta[q - 1];
    if (i < NX && was[q + 1] && eta[q + 1] > m) m = eta[q + 1];
    if (j > 1 && was[q - NX] && eta[q - NX] > m) m = eta[q - NX];
    if (j < NY && was[q + NX] && eta[q + NX] > m) m = eta[q + NX];
    if (m - g >= TERRAIN_DRY_M) { wet[q] = 1; eta[q] = m; changed = true; }
  }
  return changed;
}
// after a step: does the solver's picture of the depths need making again?
function terrainFreeFollow() {
  const T = terrain, M = mac, { eta, etaBuilt, wet } = T;
  T.freeSteps = (T.freeSteps || 0) + 1;
  if (T.freeSteps < (GRID_K === 1 ? 1 : 3 * GRID_K)) return;
  // how many cells ask for it. A few always do: the cells along a shore on a sloping surface flood from the
  // water above them and drain again. For those few the depths are made again every sixth step at most; when
  // many ask (water rising over ground, a surface still finding its slope) at once.
  let need = 0, nWet = 0;
  for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) {
    const q = (i - 1) + NX * (j - 1); if (!wet[q]) continue;
    nWet++;
    const g = terrainFreeGround(i, j), d = eta[q] - g;
    if (d < 0.5 * TERRAIN_DRY_M || Math.abs(eta[q] - etaBuilt[q]) > FREE_FOLLOW * Math.max(FREE_FOLLOW_MIN, etaBuilt[q] - g)) { need++; continue; }
    // a dry neighbour the water now stands over
    if ((i < NX && !wet[q + 1] && eta[q] - terrainFreeGround(i + 1, j) >= TERRAIN_DRY_M) || (i > 1 && !wet[q - 1] && eta[q] - terrainFreeGround(i - 1, j) >= TERRAIN_DRY_M) ||
        (j < NY && !wet[q + NX] && eta[q] - terrainFreeGround(i, j + 1) >= TERRAIN_DRY_M) || (j > 1 && !wet[q - NX] && eta[q] - terrainFreeGround(i, j - 1) >= TERRAIN_DRY_M)) need++;
  }
  if (!need || (need < 0.005 * nWet && T.freeSteps < 6 * GRID_K)) return;
  T.freeSteps = 0; terrainFreeWet(); etaBuilt.set(eta); T.freeNo++;
  depthDirty = true; solidMaskDirty = true; buildSolidMask();
  if (typeof surfUI !== 'undefined') surfUI.bedSig = '';
}
// Where the water comes in. By default every wet cell of the inflow edge that reaches the outflow. With
// terrain.inflow = [a, b], metres along that edge from its north end, only the faces between a and b are
// open: a site whose river enters through part of the edge, the rest being still water or another body.
// Water behind the closed part of the edge is still in the flow, it just brings nothing in.
// Openings (imported surfaces, stage 3, 2026-12-11): water may come in and go out through any of the four
// edges. terrain.openings is a list of { edge: 'W' | 'E' | 'N' | 'S', a, b, kind: 'in' | 'out', q }: a and b
// are metres along that edge (from its north end on W and E, from its west end on N and S; left out, the
// whole edge) and q, on an inflow, its discharge in m3/s. With no list the river comes in at the west edge
// (through terrain.inflow if that is set) and leaves at the east, as it always has. With a list, only what
// it names is open; there must be a way out, or nothing flows. When every inflow has a discharge the water
// is shared between them by it and the total is their sum; otherwise each takes what its section carries
// and the total is terrain.discharge.
// edgeKind(edge, n): 0 closed, 1 inflow, 2 outflow, and the opening's index, for face n (1-based) of an edge.
function terrainEdgeKind(edge, n) {
  const T = terrain;
  terrainEdgeKind.k = 0;
  if (!T || !T.openings) {
    if (edge === 'W') return terrainInflowOpen(n) ? 1 : 0;
    return edge === 'E' ? 2 : 0;
  }
  const y = (n - 0.5) * T.cell;
  for (let k = 0; k < T.openings.length; k++) {
    const o = T.openings[k];
    if (o.edge !== edge) continue;
    const a = o.a == null ? -Infinity : Math.min(o.a, o.b == null ? Infinity : o.b), b = o.b == null ? Infinity : Math.max(o.a == null ? -Infinity : o.a, o.b);
    if (y >= a && y <= b) { terrainEdgeKind.k = k; return o.kind === 'out' ? 2 : 1; }
  }
  return 0;
}
function setTerrainOpenings(list) {
  if (!terrain) return;
  terrain.openings = list && list.length ? list.map(o => ({ edge: o.edge, a: o.a == null ? null : +o.a, b: o.b == null ? null : +o.b, kind: o.kind === 'out' ? 'out' : 'in', q: +o.q > 0 ? +o.q : 0 })) : null;
  if (mac) mac.built = false;
}
// The discharge the terrain is given, m3/s: the inflows' own when each has one, else terrain.discharge.
function terrainDischarge() {
  const T = terrain; if (!T) return 0;
  const ins = T.openings ? T.openings.filter(o => o.kind !== 'out') : [];
  if (ins.length && ins.every(o => o.q > 0)) return ins.reduce((p, o) => p + o.q, 0);
  return T.discharge || 0;
}
function terrainInflowOpen(j) {
  const T = terrain;
  if (!T || !T.inflow) return true;
  const y = (j - 0.5) * T.cell;                // the face's centre along the edge
  return y >= T.inflow[0] && y <= T.inflow[1];
}
function setTerrainInflow(seg) {
  if (!terrain) return;
  terrain.inflow = seg ? [Math.min(seg[0], seg[1]), Math.max(seg[0], seg[1])] : null;
  if (mac) mac.built = false;
}
// Speeds in metres a second. The solver runs at the pace the page shows (the inflow speed it is given);
// with a discharge (m3/s) every speed is scaled so that the water entering carries exactly that much:
// terrainSpeedScale() times u, v or a face speed is m/s. With no discharge set the scale is 1.
// the water coming in through the inflow faces, in solver units (speed x relative depth, summed), and their section
function terrainInflowSum() {
  const M = mac; let q = 0, area = 0, width = 0;
  for (const f of M.bIn || []) { const h = f[1] ? M.hU[f[0]] : M.hV[f[0]], sp = Math.abs(f[1] ? M.uF[f[0]] : M.vF[f[0]]); q += sp * h; area += h * terrain.dref * terrain.cell; width += terrain.cell; }
  return { q, area, width };
}
function terrainSpeedScale() {
  const T = terrain, M = mac, Q = terrainDischarge();
  if (!T || !M || !M.built || !(Q > 0)) return 1;
  const q = terrainInflowSum().q * T.dref * T.cell;      // solver speed x depth (m) x width (m)
  return q > 0 ? Q / q : 1;
}
// What the page reports: the discharge, the wetted inflow section, mean and fastest speeds, the share under water.
function terrainStats() {
  const T = terrain, M = mac;
  if (!T || !M || !M.built) return null;
  const k = terrainSpeedScale(), inn = terrainInflowSum();
  let wet = 0, fast = 0, sum = 0, n = 0;
  for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) {
    const c = IX(i, j); if (!solid[c]) wet++;
    if (M.active[c]) { const sp = k * Math.hypot(u[c], v[c]); sum += sp; n++; if (sp > fast) fast = sp; }
  }
  const Q = k * inn.q * T.dref * T.cell;
  // each opening's own: what comes in or goes out through it, m3/s (out is negative)
  const per = (T.openings || []).map(() => 0);
  for (const f of (M.bIn || []).concat(M.bOut || [])) {
    const h = f[1] ? M.hU[f[0]] : M.hV[f[0]], sp = f[1] ? M.uF[f[0]] : M.vF[f[0]];
    if (per.length) per[f[5]] += f[2] * sp * h * k * T.dref * T.cell;
  }
  return { discharge: Q, inflowArea: inn.area, inflowWidth: inn.width, inflowSpeed: inn.area > 0 ? Q / inn.area : 0,
           meanSpeed: n ? sum / n : 0, maxSpeed: fast, wetShare: wet / (NX * NY), deepest: T.dref, scale: k, openings: per };
}
// The ground at a point of the canvas in the interface's bed units (so the readouts' metres are the
// model's own elevations): the terrain between cell centres, the deposit on it; where the model has no
// ground, the highest ground there is.
function terrainShownZ(x, y) {
  const T = terrain; if (!T) return 0;
  if (T.top === undefined) { let m = -Infinity; for (let q = 0; q < T.z.length; q++) if (T.z[q] > m) m = T.z[q]; T.top = isFinite(m) ? m : 0; }
  const fx = Math.min(NX - 1, Math.max(0, x / cellW - 1.5)), fy = Math.min(NY - 1, Math.max(0, y / cellH - 1.5));
  const i = Math.min(NX - 2, Math.floor(fx)), j = Math.min(NY - 2, Math.floor(fy)), tx = fx - i, ty = fy - j;
  const at = (a, b) => { const v = T.z[a + NX * b]; return v === v ? (T.dz ? v + T.dz[a + NX * b] : v) : T.top; };      // the ground as it is now
  const z = (at(i, j) * (1 - tx) + at(i + 1, j) * tx) * (1 - ty) + (at(i, j + 1) * (1 - tx) + at(i + 1, j + 1) * tx) * ty;
  return z * (WATER_DEPTH_PX / WATER_DEPTH_M) + depoZ(x, y);      // 320 bed units to the metre, the deposit's own scale
}
function rebuildTerrainDepth() {
  if (!depthGrid) depthGrid = new Float32Array(SIZE);
  const M_PER_PX = WATER_DEPTH_M / WATER_DEPTH_PX, T = terrain, qx = cellW / 4, qy = cellH / 4;
  let hasDepo = false;
  if (depoGrid) { for (let k = 0; k < depoGrid.length; k++) { if (depoGrid[k] > 0) { hasDepo = true; break; } } }
  const hm = new Float32Array(SIZE);
  let deep = 0;
  for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) {
    const c = IX(i, j);
    if (terrainDry(i, j)) { hm[c] = 0; continue; }
    let z = terrainGround(i, j);
    const lv = terrainLevelAt(i, j);
    if (T.free && T.wet) z = terrainFreeGround(i, j);          // (an object's top stands on the level you set, not on the surface worked out)
    else if (objHasSub && objSubM[c] > -Infinity) z = Math.max(z, lv + objSubM[c]);
    if (hasDepo) { const x = (i + 0.5) * cellW, y = (j + 0.5) * cellH; z += M_PER_PX * 0.25 * (depoZ(x - qx, y - qy) + depoZ(x + qx, y - qy) + depoZ(x - qx, y + qy) + depoZ(x + qx, y + qy)); }
    hm[c] = Math.max(TERRAIN_DRY_M, lv - z);
    if (hm[c] > deep) deep = hm[c];
  }
  T.dref = deep > 0 ? deep : 1;
  for (let j = 0; j <= NY + 1; j++) for (let i = 0; i <= NX + 1; i++) {
    const c = IX(Math.min(NX, Math.max(1, i)), Math.min(NY, Math.max(1, j)));      // boundary cells copy their neighbour
    depthGrid[IX(i, j)] = Math.max(MIN_DEPTH * 0.2, hm[c] / T.dref);
  }
}

// The depth is asked for again whenever the bed surface is redrawn, every few frames, whether or not anything
// that sets it has changed. The solver rebuilds its matrix when depthVersion moves (30 to 40 ms on the finer
// grids), so the version moves only when the depth that comes out is another depth.
let depthWas = null, depthWasRef = NaN;
let depthSoon = false, depthSoonFrame = 0;
const DEPTH_SOON_FRAMES = 30;
function rebuildDepthGrid() {
  depthDirty = false;
  const had = !!depthGrid, ref0 = terrain ? terrain.dref : NaN;
  if (had) { if (!depthWas || depthWas.length !== depthGrid.length) depthWas = new Float32Array(depthGrid.length); depthWas.set(depthGrid); }
  rebuildDepthNow();
  let same = had === !!depthGrid && (!terrain || terrain.dref === ref0) && (!had || depthWas.length === depthGrid.length);
  if (same && had) for (let c = 0; c < depthGrid.length; c++) if (depthGrid[c] !== depthWas[c]) { same = false; break; }
  if (!same) depthVersion++;
}
function rebuildDepthNow() {
  if (terrain) { rebuildTerrainDepth(); return; }
  let hasDepo = false;
  if (depoGrid) { for (let k = 0; k < depoGrid.length; k++) { if (depoGrid[k] > 0) { hasDepo = true; break; } } }
  if (bedPoints.length < 2 && !hasDepo && !objHasSub) { depthGrid = null; return; }
  if (!depthGrid) depthGrid = new Float32Array(SIZE);
  let qx = cellW / 4, qy = cellH / 4;
  for (let j = 0; j <= NY + 1; j++) {
    let y = Math.min(NY, Math.max(1, j)) * cellH;          // boundary cells copy their neighbour
    for (let i = 0; i <= NX + 1; i++) {
      let x = Math.min(NX, Math.max(1, i)) * cellW;
      let z = Math.min(BED_RELIEF_MAX_PX, Math.max(0, computeUserBedZ(x, y)));
      // Deposit is stored on a finer grid than the flow and is spiky particle by particle.
      // Average it over the flow cell so one grain does not put a step in the depth.
      // A submerged object is bed as high as its top; deposit settles on whichever is higher.
      let c = IX(i, j), sub = objHasSub ? objSub[IX(Math.min(NX, Math.max(1, i)), Math.min(NY, Math.max(1, j)))] * WATER_DEPTH_PX : 0;
      if (sub > z) z = sub;
      if (hasDepo) z += 0.25 * (depoZ(x - qx, y - qy) + depoZ(x + qx, y - qy) + depoZ(x - qx, y + qy) + depoZ(x + qx, y + qy));
      depthGrid[c] = Math.max(MIN_DEPTH, 1 - z / WATER_DEPTH_PX);
    }
  }
}

// Friction: global plus painted zones, precomputed into fricDampGrid (a damping factor per
// bed cell, exp(-f DT)) when either the global value or a zone changes, so the solver's inner
// loop is a lookup rather than an exp() per cell per step. False when there is no friction.
function updateFricDamp() {
  if (!(friction > 0 || fricGrid)) return false;
  ensureFricGrid();
  // Any change of the global value (slider, reset, a restored scene) rebuilds the grid.
  if (friction !== fricUsed) fricDirty = true;
  if (fricDirty) {
    for (let j = 0; j < GH; j++) {
      for (let i = 0; i < GW; i++) {
        let f = friction + fricGrid[j * GW + i];
        fricDampGrid[j * GW + i] = f > 0 ? Math.exp(-f * DT) : 1;
      }
    }
    fricDirty = false; fricUsed = friction;
  }
  return true;
}

// ── The staggered (MAC) solver ──
// The normal velocity lives on each face (Harlow and Welch's marker-and-cell grid):
//
//   uF[IX(i, j)]  the face between cells (i, j) and (i+1, j), i = 0..NX. Face 0 is the inflow
//                 edge, face NX the outflow edge.
//   vF[IX(i, j)]  the face between cells (i, j) and (i, j+1), j = 0..NY. Faces 0 and NY are
//                 the banks and stay closed.
//   mac.p         pressure at cell centres.
//
// A face is open only if both of its cells are water and that water is connected to the
// outflow. Closed faces carry nothing. Each step:
//
//   1. inflow on face 0;
//   2. semi-Lagrangian advection of the faces at the particles' speed (MAC_ADV), the
//      backtrace stopping at the first solid cell it meets;
//   3. a small explicit diffusion;
//   4. drag: bed friction (the slider and the painted zones, stronger in shallow water) and
//      the head loss of a narrow opening;
//   5. a pressure solve that drives div(h u) to zero in every cell, h being the face depth
//      from depthGrid (1 with no bed), less what a dammed pond is storing (see below);
//   6. the faces averaged to cell centres into u and v, which is all the interface sees.
//
// The solve is preconditioned conjugate gradients (macSolve()) run to a fixed residual, so the
// answer does not depend, beyond that residual, on where it started. Summed over a column of
// cells, div(h u) = 0 says the discharge through one column of faces equals the discharge
// through the next: conservation along the channel is exact to the solver tolerance, with or
// without obstacles. The collocated solver this replaced (Stam's stable fluids, until
// 2026-11-18) measured divergence across two cells and let water through faces that touch a
// wall; a gap in a wall passed 12-45% of the flow (2026-11-17 stress test, items 5, 20, 21).
// dev/MAC-GRID.md has the comparison.
const MAC_TOL = 1e-3;          // largest |div(h u)| left in any cell, index units (a face at inflow speed carries ~2.5)
const MAC_MAX_ITERS = 400;     // a cap, not the stopping rule; macStats.iters says how many were used
const MAC_MIC_TAU = 0.97, MAC_MIC_SIGMA = 0.25;   // modified incomplete Cholesky, as in Bridson's Fluid Simulation for Computer Graphics
// Advection moves the field as far per step as a particle moves: the interface steps a grain
// by vx * DT * 4 px with vx = u * cellW, so u * 4 * DT cells. (The collocated solver used
// DT * NX, 12.8 cells per unit speed, 40 times as far, which copied a jet far downstream.)
const MAC_ADV = 4 * DT;
// Head loss in a narrow opening. Wall friction and the loss where a flow is squeezed act as a
// drag du/dt = -K_OPEN |u| u / b, b the opening's width across the flow in cells (solid to
// solid, or solid to bank). K_OPEN = 0.25 loses about half the velocity head over each width
// of an opening, an entrance loss of K = 0.5 as in a sharp-edged contraction. In the open
// channel (b = NY) it is a side-wall drag of about 0.2% per step, which the solve gives back.
// (A let, so a check can switch it off and see what it does.)
let K_OPEN = 0.25;
// Object heights. Every object has a top (ob.top, metres above the water surface, set with the
// slider that comes up beside a selected object; obTop() gives OBJECT_TOP_M to objects from
// before 2026-11-18). One with its top under the water is not solid: it is raised bed, which
// the water and the grains pass over (riverObjects(), rebuildDepthGrid()). One standing above
// it is a wall.
//
// Overtopping. In this rigid-lid model water cannot pile up, except behind walls that block
// the whole channel: there the inflow is stored as a pond whose level rises. Sediment settling
// in the pond takes up room too and lifts the water the same way. Once the level passes a
// wall's top (its freeboard, mac.fb, in depth units) the wall spills there, as a broad-crested
// weir, q = WEIR_C * H^1.5 per unit width, H the level above that crest. WEIR_C is the
// textbook 1.705 m^0.5/s, in this model's units (depth 1 = 2 m, speeds in m/s, as the OpenFOAM
// export reads them): 1.705 * 2^1.5 / 2 = 2.41. The wall's cells then carry water H deep, so
// the lowest wall of a blockage spills first.
const WATER_DEPTH_M = 2.0;
const OBJECT_TOP_M = 0.5;          // the default top: half a metre above the water
const WALL_FREEBOARD = OBJECT_TOP_M / WATER_DEPTH_M;   // the default's freeboard, in depth units
const WEIR_C = 2.41;

// Per flow cell, from the active objects: fb, the freeboard of a wall's cell (depth units,
// the tallest object there), and subTop, the top of submerged objects as a fraction of the
// depth above the channel floor (0 where there is none). Rebuilt when the objects change.
let objFb = null, objSub = null, objSubM = null, objSig = '', objHasSub = false;   // objSubM: the top of a submerged object, metres from the water surface (negative)
function riverObjects() {
  if (!objFb || objFb.length !== SIZE) { objFb = new Float32Array(SIZE); objSub = new Float32Array(SIZE); objSubM = new Float32Array(SIZE); objSig = null; }
  const act = obstacles.filter(isObstacleActive);
  const sig = JSON.stringify(act.map(o => [o.type, o.x, o.y, o.w, o.h, o.size, o.rotation, obTop(o), o.points]));
  if (sig === objSig) return false;
  objSig = sig;
  const sub0 = objSub.slice();
  objFb.fill(0); objSub.fill(0); objSubM.fill(-Infinity); objHasSub = false;
  for (const ob of act) {
    const top = obTop(ob);
    if (top > 0) { const fb = top / WATER_DEPTH_M; obstacleCells(ob, (c) => { if (fb > objFb[c]) objFb[c] = fb; }); }
    else {
      const z = Math.max(0, 1 + top / WATER_DEPTH_M);
      obstacleCells(ob, (c) => { if (z > objSub[c]) objSub[c] = z; if (top > objSubM[c]) objSubM[c] = top; });
      objHasSub = true;
    }
  }
  for (let c = 0; c < SIZE; c++) if (objSub[c] !== sub0[c]) { depthDirty = true; break; }
  if (mac) mac.fbVersion = (mac.fbVersion || 0) + 1;
  return true;
}
let mac = null;
let macStats = { iters: 0, residual: 0, active: 0 };

function macAlloc() {
  const f64 = () => new Float64Array(SIZE);
  mac = {
    uF: f64(), vF: f64(), uN: f64(), vN: f64(),
    hU: f64(), hV: f64(), openU: new Uint8Array(SIZE), openV: new Uint8Array(SIZE),
    active: new Uint8Array(SIZE), cells: new Int32Array(NX * NY), nCells: 0,
    Adiag: f64(), Ax: f64(), Ay: f64(), precon: f64(), Lx: f64(), Ly: f64(), colOf: new Int32Array(NX * NY),
    p: f64(), r: f64(), z: f64(), s: f64(), q: f64(),
    dist: new Float32Array(SIZE), bU: new Float32Array(SIZE), bV: new Float32Array(SIZE),
    colD: new Float64Array(NX + 2), colO: new Float64Array(NX + 2), colR: new Float64Array(NX + 2),
    colC: new Float64Array(NX + 2), colX: new Float64Array(NX + 2),
    solidSeen: new Uint8Array(SIZE), depthSeen: -1, built: false,
    uLast: new Float32Array(SIZE), vLast: new Float32Array(SIZE),
    // The pond behind a full blockage (see macPond()).
    pond: new Uint8Array(SIZE), crest: new Uint8Array(SIZE), pondCells: new Int32Array(NX * NY),
    nPond: 0, weirWidth: 0, weirFb: new Float32Array(4 * NX * NY), h0: new Float32Array(SIZE), fbSeen: -1, fbVersion: 0,
    store: 0, level: 0, head: 0, headBuilt: 0, spilling: false, qIn: 0, qSpill: 0,
  };
}

// The freeboard of a wall's cell (the default for a cell no object has claimed yet).
function cellFb(c) { return objFb && objFb[c] > 0 ? objFb[c] : WALL_FREEBOARD; }
function macWet(c) { return !solid[c] || (mac.spilling && mac.crest[c] && mac.level > cellFb(c) + 1e-4); }

// The pond: water reached from the inflow but not connected to the outflow through water,
// and the crest: the solid cells of every obstacle that touches it. Found when the mask
// changes. weirWidth is the number of faces between the pond and its crest (the crest's
// length, in cells), and weirFb the freeboard of the wall on each. The stored volume is kept
// while a pond stays; it goes when the blockage does.
function macPond() {
  const M = mac, W = NX + 2, { pond, crest } = M;
  const reach = new Uint8Array(SIZE), out = new Uint8Array(SIZE), stack = [];
  const fill = (seen, seed) => {
    for (const c of seed) if (!solid[c] && !seen[c]) { seen[c] = 1; stack.push(c); }
    while (stack.length) {
      let c = stack.pop(), i = c % W, j = (c - i) / W;
      if (i > 1 && !solid[c-1] && !seen[c-1]) { seen[c-1] = 1; stack.push(c-1); }
      if (i < NX && !solid[c+1] && !seen[c+1]) { seen[c+1] = 1; stack.push(c+1); }
      if (j > 1 && !solid[c-W] && !seen[c-W]) { seen[c-W] = 1; stack.push(c-W); }
      if (j < NY && !solid[c+W] && !seen[c+W]) { seen[c+W] = 1; stack.push(c+W); }
    }
  };
  const left = [], right = [];
  for (let j = 1; j <= NY; j++) { left.push(IX(1, j)); right.push(IX(NX, j)); }
  fill(reach, left); fill(out, right);
  pond.fill(0); crest.fill(0);
  let n = 0;
  if (!terrain) for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) { let c = IX(i, j); if (reach[c] && !out[c]) { pond[c] = 1; M.pondCells[n++] = c; } }   // on a terrain, water cut off by dry ground stands still
  const had = M.nPond > 0;
  M.nPond = n; M.weirWidth = 0;
  if (!n) { M.store = 0; M.level = 0; M.head = 0; M.spilling = false; return; }
  // The crest: solid cells joined to the pond, through solid cells.
  for (let k = 0; k < n; k++) {
    let c = M.pondCells[k];
    for (const d of [c-1, c+1, c-W, c+W]) {
      let i = d % W, j = (d - i) / W;
      if (i < 1 || i > NX || j < 1 || j > NY || !solid[d]) continue;
      M.weirFb[M.weirWidth++] = cellFb(d);
      if (!crest[d]) { crest[d] = 1; stack.push(d); }
    }
  }
  while (stack.length) {
    let c = stack.pop(), i = c % W, j = (c - i) / W;
    for (const [d, ok] of [[c-1, i > 1], [c+1, i < NX], [c-W, j > 1], [c+W, j < NY]])
      if (ok && solid[d] && !crest[d]) { crest[d] = 1; stack.push(d); }
  }
  // The bed as it was when the pond formed: sediment settling after that lifts the level.
  if (!had) {
    M.store = 0;
    for (let k = 0; k < n; k++) { let c = M.pondCells[k]; M.h0[c] = depthGrid ? depthGrid[c] : 1; }
  }
}

// The pond's level, from the inflow stored this step and the sediment settled in it, and the
// head over the crest that sets the spill. Run each step while there is a pond.
function macPondStep(qIn) {
  const M = mac, n = M.nPond;
  let sed = 0;
  for (let k = 0; k < n; k++) { let c = M.pondCells[k]; sed += M.h0[c] - (depthGrid ? depthGrid[c] : 1); }
  M.qIn = qIn;
  // Each face of the crest spills by its own wall's height.
  let q = 0;
  for (let f = 0; f < M.weirWidth; f++) { const h = M.level - M.weirFb[f]; if (h > 0) q += Math.pow(h, 1.5); }
  M.qSpill = M.head > 0 ? WEIR_C * q : 0;
  M.store = Math.max(0, M.store + (qIn - M.qSpill) * MAC_ADV * GRID_K);
  M.level = (M.store + Math.max(0, sed)) / n;
  let low = Infinity;
  for (let f = 0; f < M.weirWidth; f++) if (M.weirFb[f] < low) low = M.weirFb[f];
  M.head = Math.max(0, M.level - low);   // over the lowest crest
  if (M.head > 1e-4 && M.weirWidth > 0) {
    if (!M.spilling) { M.spilling = true; M.headBuilt = 0; }
  } else if (M.spilling) { M.spilling = false; M.headBuilt = 0; }
}

// The faces, the connected water, the face depths, the pressure matrix and its
// preconditioner, the distance to the nearest solid cell and the width of the opening at
// each face. Rebuilt when the solid mask or the depth grid changes, and while a dam spills
// whenever the depth over its crest has moved by more than 2%.
function macRebuild() {
  const M = mac, H = depthGrid, W = NX + 2;
  M.depthSeen = depthVersion; M.built = true; M.headBuilt = M.spilling ? M.head : 0; M.fbSeen = M.fbVersion;
  const { openU, openV, hU, hV, active } = M;
  // Over a crest the water stands as deep as the level is above that wall's top.
  const hCell = (c) => (solid[c] ? (M.spilling ? Math.min(1, Math.max(0, M.level - cellFb(c))) : 0) : (H ? H[c] : 1));
  // Face depth: the mean of its two cells, or over a crest the depth on the crest (the
  // control of a weir is the water on its crest, not the pond behind it).
  const hFace = (a, b) => (solid[a] || solid[b]) ? Math.min(hCell(a), hCell(b)) : 0.5 * (hCell(a) + hCell(b));
  openU.fill(0); openV.fill(0); active.fill(0);
  // The edges. Each boundary face is closed, an inflow (its speed is given) or an outflow (pressure zero half
  // a cell out). kU holds the kind of the u faces on the west (i = 0) and east (i = NX) edges, kV of the v
  // faces on the north (j = 0) and south (j = NY). The river: west in, east out, the banks closed. A terrain
  // may open any of them (terrainEdgeKind). bIn lists the inflow faces: [face, 1 for a u face, the sign of an
  // inward speed, the cell inside, the opening].
  if (!M.kU) { M.kU = new Uint8Array(SIZE); M.kV = new Uint8Array(SIZE); }
  const { kU, kV } = M; kU.fill(0); kV.fill(0);
  const kindOf = (edge, n) => terrain ? terrainEdgeKind(edge, n) : (edge === 'W' ? 1 : (edge === 'E' ? 2 : 0));
  const bnd = [];                              // [face, isU, inward sign, inside cell, kind, opening]
  for (let j = 1; j <= NY; j++) {
    let k = kindOf('W', j); if (k) bnd.push([IX(0, j), 1, 1, IX(1, j), k, terrainEdgeKind.k | 0]);
    k = kindOf('E', j); if (k) bnd.push([IX(NX, j), 1, -1, IX(NX, j), k, terrainEdgeKind.k | 0]);
  }
  for (let i = 1; i <= NX; i++) {
    let k = kindOf('N', i); if (k) bnd.push([IX(i, 0), 0, 1, IX(i, 1), k, terrainEdgeKind.k | 0]);
    k = kindOf('S', i); if (k) bnd.push([IX(i, NY), 0, -1, IX(i, NY), k, terrainEdgeKind.k | 0]);
  }
  // Water connected to an outflow, found by a flood fill from the cells at the outflow faces. Water cut
  // off from it (a pond inside an obstacle, or a dam's pond until it spills) stands still.
  const stack = [];
  // (under a worked-out surface water behind a wall is not cut off: it comes in, is stored, and rises to the wall's top)
  const fromIn = terrainFreeOn() && !!terrain.wet;
  for (const f of bnd) if (f[4] === 2 || fromIn) { const c = f[3]; if (macWet(c) && !active[c]) { active[c] = 1; stack.push(c); } }
  while (stack.length) {
    let c = stack.pop(), i = c % W, j = (c - i) / W;
    if (i > 1 && macWet(c-1) && !active[c-1]) { active[c-1] = 1; stack.push(c-1); }
    if (i < NX && macWet(c+1) && !active[c+1]) { active[c+1] = 1; stack.push(c+1); }
    if (j > 1 && macWet(c-W) && !active[c-W]) { active[c-W] = 1; stack.push(c-W); }
    if (j < NY && macWet(c+W) && !active[c+W]) { active[c+W] = 1; stack.push(c+W); }
  }
  for (let j = 1; j <= NY; j++) {
    for (let i = 0; i <= NX; i++) {
      let c = IX(i, j);
      openU[c] = (i === 0 || i === NX) ? 0 : (active[c] && active[c+1] ? 1 : 0);
      hU[c] = i === 0 ? hCell(c+1) : (i === NX ? hCell(c) : hFace(c, c+1));
    }
  }
  for (let i = 1; i <= NX; i++) { hV[IX(i, 0)] = hCell(IX(i, 1)); hV[IX(i, NY)] = hCell(IX(i, NY)); }
  // a boundary face is open where its edge is and the cell inside it carries water
  M.bIn = []; M.bOut = [];
  for (const f of bnd) {
    if (!active[f[3]]) continue;
    if (f[1]) { openU[f[0]] = 1; kU[f[0]] = f[4]; } else { openV[f[0]] = 1; kV[f[0]] = f[4]; }
    (f[4] === 1 ? M.bIn : M.bOut).push(f);
  }
  for (let j = 1; j < NY; j++) {
    for (let i = 1; i <= NX; i++) {
      let c = IX(i, j);
      openV[c] = active[c] && active[c+W] ? 1 : 0;
      hV[c] = hFace(c, c+W);
    }
  }
  // bed friction on a terrain (Manning), per face
  if (terrain && terrain.manning > 0) {
    if (!M.mnU) { M.mnU = new Float32Array(SIZE); M.mnV = new Float32Array(SIZE); }
    const G = 9.81 * terrain.manning * terrain.manning * MAC_ADV * GRID_K * terrain.cell, dr = terrain.dref;
    for (let c = 0; c < SIZE; c++) {
      M.mnU[c] = openU[c] ? G / Math.pow(Math.max(TERRAIN_DRY_M, hU[c] * dr), 4 / 3) : 0;
      M.mnV[c] = openV[c] ? G / Math.pow(Math.max(TERRAIN_DRY_M, hV[c] * dr), 4 / 3) : 0;
    }
    M.manning = true;
  } else M.manning = false;
  // The inflow's speeds. On a terrain the edge is not one depth: shallow water comes in slower, as
  // depth^(2/3) (Manning, one slope along the edge), the deepest face of all at the set speed. (At one speed
  // for every face a shelf beside the channel sent a fast sheet along the edge, 2026-12-10.) Where every
  // inflow has its own discharge, each is scaled so that it carries its share. f[6] is the face's factor.
  M.inDeep = 1e-9;
  for (const f of M.bIn) { const h = f[1] ? hU[f[0]] : hV[f[0]]; if (h > M.inDeep) M.inDeep = h; }
  const ins = terrain && terrain.openings ? terrain.openings : null, shares = ins && ins.filter(o => o.kind !== 'out').every(o => o.q > 0);
  const carry = {};
  for (const f of M.bIn) {
    const h = f[1] ? hU[f[0]] : hV[f[0]];
    f[6] = terrain ? Math.pow(h / M.inDeep, 2 / 3) : 1;
    carry[f[5]] = (carry[f[5]] || 0) + f[6] * h;
  }
  if (shares) {
    let top = 0; const w = {};
    for (const k in carry) { w[k] = ins[k].q / carry[k]; if (w[k] > top) top = w[k]; }
    for (const f of M.bIn) f[6] *= w[f[5]] / top;          // the inflow that runs fastest for its section at the set speed
  }
  // A p = -div: for each cell, the sum over its open faces of h_f (p_c - p_neighbour). The
  // inflow face has its speed given, so it holds no pressure; the outflow face sees p = 0 one
  // half cell out (the ghost is -p_c), so it counts twice.
  // a free surface: each cell stores water by rising (see "A free water surface")
  M.sigma = 0; M.beta = 0;
  if (terrainFreeOn()) {
    let carry = 0; for (const f of M.bIn) carry += f[6] * (f[1] ? hU[f[0]] : hV[f[0]]);
    const k = carry > 0 ? terrainDischarge() / (inflowVel * carry * terrain.dref * terrain.cell) : 0, ADV = MAC_ADV * GRID_K;
    if (k > 0) { M.sigma = k * k / (9.81 * ADV * ADV * terrain.dref); M.beta = k * k / (9.81 * ADV); }
  }
  const { Adiag, Ax, Ay, precon, cells } = M;
  Adiag.fill(0); Ax.fill(0); Ay.fill(0); precon.fill(0); M.Lx.fill(0); M.Ly.fill(0);
  let n = 0;
  for (let j = 1; j <= NY; j++) {
    for (let i = 1; i <= NX; i++) {
      let c = IX(i, j);
      if (!active[c]) continue;
      cells[n++] = c;
      let d = 0;
      // an inflow face has its speed given and holds no pressure; an outflow face sees p = 0 half a cell
      // out (the ghost is -p_c), so it counts twice
      if (openU[c-1]) { if (i > 1) d += hU[c-1]; else if (kU[c-1] === 2) d += 2 * hU[c-1]; }
      if (openU[c]) { if (i < NX) { d += hU[c]; Ax[c] = -hU[c]; } else if (kU[c] === 2) d += 2 * hU[c]; }
      if (openV[c-W]) { if (j > 1) d += hV[c-W]; else if (kV[c-W] === 2) d += 2 * hV[c-W]; }
      if (openV[c]) { if (j < NY) { d += hV[c]; Ay[c] = -hV[c]; } else if (kV[c] === 2) d += 2 * hV[c]; }
      Adiag[c] = d + M.sigma;
    }
  }
  if (terrain) terrainWeirBuild();
  M.nCells = n; M.mg = null; M.rebuildNo = (M.rebuildNo || 0) + 1;            // the multigrid levels are built from this matrix when a finer grid asks for them
  // (the incomplete Cholesky factors and the column sums are the first grid's solver's: the finer grids use
  // multigrid, on the CPU or on the card, and do not pay for them)
  for (let k = 0; GRID_K === 1 && k < n; k++) {
    let c = cells[k];
    let a = Ax[c-1] * precon[c-1], b = Ay[c-W] * precon[c-W];
    let e = Adiag[c] - a * a - b * b
          - MAC_MIC_TAU * (Ax[c-1] * Ay[c-1] * precon[c-1] * precon[c-1] + Ay[c-W] * Ax[c-W] * precon[c-W] * precon[c-W]);
    if (e < MAC_MIC_SIGMA * Adiag[c]) e = Adiag[c];
    precon[c] = e > 0 ? 1 / Math.sqrt(e) : 0;
  }
  for (let k = 0; GRID_K === 1 && k < n; k++) { let c = cells[k]; M.Lx[c] = Ax[c] * precon[c]; M.Ly[c] = Ay[c] * precon[c]; M.colOf[k] = c % W; }
  // The column-sum system, for the preconditioner's coarse correction (see macSolve()):
  // A summed over each column of cells, a tridiagonal matrix with one unknown per column.
  // colD is its diagonal, colO couples column i to column i+1.
  M.colD.fill(0); M.colO.fill(0);
  for (let k = 0; GRID_K === 1 && k < n; k++) {
    let c = cells[k], i = c % W;
    M.colD[i] += Adiag[c] + 2 * Ay[c];
    M.colO[i] += Ax[c];
  }
  // Chebyshev distance, in cells, from each cell to the nearest cell that blocks the flow
  // (capped), two chamfer passes. The advection backtrace uses it to take long steps through
  // open water. A spilling crest does not block.
  const D = M.dist, CAP = 1e4;
  for (let c = 0; c < SIZE; c++) D[c] = macWet(c) ? CAP : 0;
  for (let j = 1; j <= NY; j++)
    for (let i = 1; i <= NX; i++) {
      let c = IX(i, j);
      if (!D[c]) continue;
      D[c] = Math.min(D[c], D[c-1] + 1, D[c-W] + 1, D[c-W-1] + 1, D[c-W+1] + 1);
    }
  for (let j = NY; j >= 1; j--)
    for (let i = NX; i >= 1; i--) {
      let c = IX(i, j);
      if (!D[c]) continue;
      D[c] = Math.min(D[c], D[c+1] + 1, D[c+W] + 1, D[c+W+1] + 1, D[c+W-1] + 1);
    }
  // The width of the opening across the flow at each face, in cells: for a u face the run of
  // water down its column (the smaller of its two cells' runs), for a v face the run along
  // its row. The banks bound a run as a solid does.
  const run = M.r;   // free outside macSolve()
  for (let i = 1; i <= NX; i++) {
    let j = 1;
    while (j <= NY) {
      if (!macWet(IX(i, j))) { run[IX(i, j)] = 0; j++; continue; }
      let j1 = j; while (j1 + 1 <= NY && macWet(IX(i, j1 + 1))) j1++;
      for (let q = j; q <= j1; q++) run[IX(i, q)] = j1 - j + 1;
      j = j1 + 1;
    }
  }
  for (let j = 1; j <= NY; j++)
    for (let i = 0; i <= NX; i++) {
      let c = IX(i, j);
      M.bU[c] = i === 0 ? run[c+1] : (i === NX ? run[c] : Math.min(run[c], run[c+1]));
    }
  for (let j = 1; j <= NY; j++) {
    let i = 1;
    while (i <= NX) {
      if (!macWet(IX(i, j))) { run[IX(i, j)] = 0; i++; continue; }
      let i1 = i; while (i1 + 1 <= NX && macWet(IX(i1 + 1, j))) i1++;
      for (let q = i; q <= i1; q++) run[IX(q, j)] = i1 - i + 1;
      i = i1 + 1;
    }
  }
  for (let j = 1; j < NY; j++)
    for (let i = 1; i <= NX; i++) { let c = IX(i, j); M.bV[c] = Math.min(run[c], run[c+W]); }
  M.r.fill(0);
}

// Bilinear samples of the face fields at a point in cell-index coordinates (cell (i, j) has
// its centre at (i, j)). u faces sit at (i + 0.5, j), v faces at (i, j + 0.5).
function macSampleU(F, x, y) {
  let fx = Math.min(NX, Math.max(0, x - 0.5)), fy = Math.min(NY, Math.max(1, y));
  let i0 = Math.min(NX - 1, Math.floor(fx)), j0 = Math.min(NY - 1, Math.floor(fy));
  let sx = fx - i0, sy = fy - j0, c = IX(i0, j0), W = NX + 2;
  return (1-sx)*(1-sy)*F[c] + sx*(1-sy)*F[c+1] + (1-sx)*sy*F[c+W] + sx*sy*F[c+W+1];
}
function macSampleV(F, x, y) {
  let fx = Math.min(NX, Math.max(1, x)), fy = Math.min(NY, Math.max(0, y - 0.5));
  let i0 = Math.min(NX - 1, Math.floor(fx)), j0 = Math.min(NY - 1, Math.floor(fy));
  let sx = fx - i0, sy = fy - j0, c = IX(i0, j0), W = NX + 2;
  return (1-sx)*(1-sy)*F[c] + sx*(1-sy)*F[c+1] + (1-sx)*sy*F[c+W] + sx*sy*F[c+W+1];
}

// Where the water now at (x, y) came from, moving back by (dx, dy). The path is walked in
// steps no longer than the distance to the nearest blocking cell allows, and stops at the
// last point before one, so a backtrace never jumps a wall.
const macTrace = { x: 0, y: 0 };
function macBacktrace(x, y, dx, dy) {
  const D = mac.dist, L = Math.max(Math.abs(dx), Math.abs(dy));
  let t = 0;
  // A non-finite speed would make every step zero long and never finish. It gives a
  // non-finite point instead, which carries through to u and v, where the interface sees it
  // and restarts the flow.
  if (!Number.isFinite(L)) { macTrace.x = NaN; macTrace.y = NaN; return macTrace; }
  while (t < 1 && L > 1e-9) {
    let ci = Math.min(NX, Math.max(1, Math.floor(x + 0.5))), cj = Math.min(NY, Math.max(1, Math.floor(y + 0.5)));
    let d = D[IX(ci, cj)];
    let s = d >= 2 ? d - 1.01 : 0.5;                 // cells this step may cover
    let f = Math.min(1 - t, s / L);
    let nx = x + f * dx, ny = y + f * dy;
    if (nx < 0.5 || nx > NX + 0.5 || ny < 0.5 || ny > NY + 0.5) {
      // Leaving the domain: stop at its edge (the inflow, the outflow or a bank).
      nx = Math.min(NX + 0.5, Math.max(0.5, nx)); ny = Math.min(NY + 0.5, Math.max(0.5, ny));
      let ni = Math.min(NX, Math.max(1, Math.floor(nx + 0.5))), nj = Math.min(NY, Math.max(1, Math.floor(ny + 0.5)));
      if (D[IX(ni, nj)] > 0) { x = nx; y = ny; }
      break;
    }
    let ni = Math.floor(nx + 0.5), nj = Math.floor(ny + 0.5);
    if (D[IX(ni, nj)] === 0) break;
    x = nx; y = ny; t += f;
  }
  macTrace.x = x; macTrace.y = y;
  return macTrace;
}

// Conjugate gradients on A p = b over the connected water, preconditioned with MIC(0),
// started from the last step's pressure, stopped when no cell is left with more than MAC_TOL.
// Because it is run to a residual, carrying the pressure over only saves iterations.
// ── A multigrid preconditioner, for the finer grids ──
// The incomplete-Cholesky preconditioner below needs more iterations the finer the grid (3 at 160 by 90, 14 at
// 322 by 182, 37 at 646 by 366 on the open river, each a pass over every cell), and it cannot run on a
// graphics card. Multigrid needs about the same few whatever the grid: ten from a cold start at 646 by 366,
// against a thousand for plain conjugate gradient (measured on the page's own systems, 2026-12-12).
//
// The levels are made by aggregation: each 2 by 2 block of cells becomes one cell of the next level, and its
// matrix is the sum of the block's (Galerkin, with a prolongation that gives a coarse cell's value to its four
// cells). That needs nothing regular of the domain: dry cells, objects and uneven depths just fall into the
// sums. Its coarse correction is known to undershoot, so it is scaled by MG_OVER. One cycle is a red-black
// Gauss-Seidel sweep, the coarse correction, and the same sweep in the opposite colour order, which keeps it
// symmetric, as conjugate gradient needs. It is used on grids finer than the first (GRID_K > 1); the first
// grid keeps the solver it was checked with.
const MG_OVER = 1.6, MG_COARSEST = 4, MG_COARSE_SWEEPS = 30;
function mgLevel(nx, ny, D, ax, ay) {
  const n = (nx + 2) * (ny + 2), f = () => new Float64Array(n);
  return { nx, ny, W: nx + 2, D: D || f(), ax: ax || f(), ay: ay || f(), inv: f(), x: f(), r: f(), b: f() };
}
function mgBuild() {
  const M = mac, Ls = [mgLevel(NX, NY, M.Adiag, M.Ax, M.Ay)];
  while (Math.min(Ls[Ls.length - 1].nx, Ls[Ls.length - 1].ny) > MG_COARSEST) {
    const F = Ls[Ls.length - 1], C = mgLevel(Math.ceil(F.nx / 2), Math.ceil(F.ny / 2)), FW = F.W, CW = C.W;
    for (let j = 1; j <= F.ny; j++) for (let i = 1; i <= F.nx; i++) {
      const c = i + j * FW; if (!(F.D[c] > 0)) continue;
      const I = (i + 1) >> 1, J = (j + 1) >> 1, k = I + J * CW;
      C.D[k] += F.D[c];
      // a coupling inside the block joins the block's own sum (it stands in both its cells' rows); one that
      // crosses to the next block is the coarse coupling
      if (F.ax[c] !== 0) { if (((i + 2) >> 1) === I) C.D[k] += 2 * F.ax[c]; else C.ax[k] += F.ax[c]; }
      if (F.ay[c] !== 0) { if (((j + 2) >> 1) === J) C.D[k] += 2 * F.ay[c]; else C.ay[k] += F.ay[c]; }
    }
    Ls.push(C);
  }
  for (const L of Ls) for (let c = 0; c < L.D.length; c++) L.inv[c] = L.D[c] > 0 ? 1 / L.D[c] : 0;
  M.mg = Ls;
}
// one sweep of Gauss-Seidel over the cells of one colour, then the other (first: the colour swept first)
function mgSweep(L, x, b, first) {
  const W = L.W, { D, ax, ay, inv, nx, ny } = L;
  for (let pass = 0; pass < 2; pass++) {
    const col = pass === 0 ? first : 1 - first;
    for (let j = 1; j <= ny; j++) for (let i = 1 + ((j + col) & 1); i <= nx; i += 2) {
      const c = i + j * W;
      if (D[c] > 0) x[c] = (b[c] - (ax[c] * x[c + 1] + ax[c - 1] * x[c - 1] + ay[c] * x[c + W] + ay[c - W] * x[c - W])) * inv[c];
    }
  }
}
// One cycle on level l for A x = b, from x = 0. Returns the level's x.
function mgCycle(Ls, l, b) {
  const L = Ls[l], x = L.x, W = L.W; x.fill(0);
  if (l === Ls.length - 1) {
    for (let s = 0; s < MG_COARSE_SWEEPS; s++) mgSweep(L, x, b, 0);
    for (let s = 0; s < MG_COARSE_SWEEPS; s++) mgSweep(L, x, b, 1);
    return x;
  }
  mgSweep(L, x, b, 0);
  const C = Ls[l + 1], CW = C.W, bc = C.b, { D, ax, ay, nx, ny } = L; bc.fill(0);
  for (let j = 1; j <= ny; j++) { const J = (j + 1) >> 1; for (let i = 1; i <= nx; i++) { const c = i + j * W; if (!(D[c] > 0)) continue;
    bc[((i + 1) >> 1) + J * CW] += b[c] - (D[c] * x[c] + ax[c] * x[c + 1] + ax[c - 1] * x[c - 1] + ay[c] * x[c + W] + ay[c - W] * x[c - W]); } }
  const xc = mgCycle(Ls, l + 1, bc);
  for (let j = 1; j <= ny; j++) { const J = (j + 1) >> 1; for (let i = 1; i <= nx; i++) { const c = i + j * W; if (D[c] > 0) x[c] += MG_OVER * xc[((i + 1) >> 1) + J * CW]; } }
  mgSweep(L, x, b, 1);
  return x;
}
function macSolve(b) {
  const M = mac, { Adiag, Ax, Ay, Lx, Ly, precon, cells, colOf, p, r, z, s, q } = M, n = M.nCells, W = NX + 2;
  const { colD, colO, colR, colC, colX } = M;
  // MIC(0) alone handles short-range error well and the channel-long part badly: the
  // pressure that tells water upstream about an obstacle took 60 of 85 iterations. So the
  // preconditioner also solves the column-sum system exactly (one unknown per column) and
  // adds that correction, uniform down each column (an additive two-level preconditioner;
  // still symmetric, so CG holds). Returns r . z, which CG needs next.
  const applyPrecon = (rr, out) => {
    colR.fill(0);
    for (let k = 0; k < n; k++) colR[colOf[k]] += rr[cells[k]];
    let prevC = 0, prevX = 0;
    for (let i = 1; i <= NX; i++) {
      let lo = colO[i-1], den = colD[i] - lo * prevC;
      if (!(den > 1e-12)) { colC[i] = 0; colX[i] = 0; prevC = 0; prevX = 0; continue; }
      colC[i] = colO[i] / den;
      colX[i] = (colR[i] - lo * prevX) / den;
      prevC = colC[i]; prevX = colX[i];
    }
    for (let i = NX - 1; i >= 1; i--) colX[i] -= colC[i] * colX[i+1];
    for (let k = 0; k < n; k++) {
      let c = cells[k];
      out[c] = (rr[c] - Lx[c-1] * out[c-1] - Ly[c-W] * out[c-W]) * precon[c];
    }
    for (let k = n - 1; k >= 0; k--) {
      let c = cells[k];
      out[c] = (out[c] - Lx[c] * out[c+1] - Ly[c] * out[c+W]) * precon[c];
    }
    let dot = 0;
    for (let k = 0; k < n; k++) { let c = cells[k]; out[c] += colX[colOf[k]]; dot += out[c] * rr[c]; }
    return dot;
  };
  const applyMic = applyPrecon;
  // on a finer grid: one multigrid cycle
  const useMg = GRID_K > 1;
  if (useMg && !M.mg) mgBuild();
  const applyMg = (rr, out) => {
    const x = mgCycle(M.mg, 0, rr); let dot = 0;
    for (let k = 0; k < n; k++) { const c = cells[k]; out[c] = x[c]; dot += x[c] * rr[c]; }
    return dot;
  };
  const precondition = useMg ? applyMg : applyMic;
  // Inactive cells hold zero in every vector, so the stencils can read them freely.
  z.fill(0); s.fill(0); q.fill(0); r.fill(0);
  for (let c = 0; c < SIZE; c++) if (!M.active[c]) p[c] = 0;
  let rmax = 0, bmax = 0;
  for (let k = 0; k < n; k++) {
    let c = cells[k];
    r[c] = b[c] - (Adiag[c] * p[c] + Ax[c] * p[c+1] + Ax[c-1] * p[c-1] + Ay[c] * p[c+W] + Ay[c-W] * p[c-W]);
    let a = Math.abs(r[c]); if (a > rmax) rmax = a;
    a = Math.abs(b[c]); if (a > bmax) bmax = a;
  }
  // Start from zero when that is the better guess. Always when there is nothing to solve:
  // still water started from the last pressure was left moving at the tolerance, about 1e-3.
  if (bmax <= MAC_TOL || bmax < rmax) {
    for (let k = 0; k < n; k++) { let c = cells[k]; p[c] = 0; r[c] = b[c]; }
    rmax = bmax;
  }
  let it = 0;
  if (rmax > MAC_TOL) {
    let rho = precondition(r, z);
    for (let k = 0; k < n; k++) { let c = cells[k]; s[c] = z[c]; }
    for (it = 1; it <= MAC_MAX_ITERS; it++) {
      let sq = 0;
      for (let k = 0; k < n; k++) {
        let c = cells[k];
        let y = Adiag[c] * s[c] + Ax[c] * s[c+1] + Ax[c-1] * s[c-1] + Ay[c] * s[c+W] + Ay[c-W] * s[c-W];
        q[c] = y; sq += s[c] * y;
      }
      if (!(sq > 0)) break;
      let alpha = rho / sq;
      rmax = 0;
      for (let k = 0; k < n; k++) { let c = cells[k]; p[c] += alpha * s[c]; r[c] -= alpha * q[c]; let a = Math.abs(r[c]); if (a > rmax) rmax = a; }
      if (rmax <= MAC_TOL) break;
      let rhoNew = precondition(r, z);
      let beta = rhoNew / rho; rho = rhoNew;
      for (let k = 0; k < n; k++) { let c = cells[k]; s[c] = z[c] + beta * s[c]; }
    }
  }
  macStats.iters = it; macStats.residual = rmax; macStats.active = n;
}

// Drag before the solve, so it shapes the flow rather than taking water out of it. Bed
// friction is the slider plus the painted zones, f, as a decay exp(-f DT / h) per step:
// bed shear spread over the water column, so shallow water feels it more (h = 1 is the full
// depth, where it is exp(-f DT) as before). With a fixed inflow the discharge stays; what
// friction changes is where the water goes, around a painted patch and away from shallows
// into the deep channel. (Applied after the solve, as before 2026-11-18, it drained a little
// water out of every painted cell each step.) What it does to sediment is in nearBed().
// Then the head loss of a narrow opening (K_OPEN), implicit so it cannot reverse a face.
function macDrag() {
  const M = mac, W = NX + 2, { uF, vF, openU, openV, hU, hV, bU, bV } = M;
  const fric = updateFricDamp();
  // Under a free surface the opening's loss is left out. Under the lid the solve gives back what it takes in
  // open water; with a surface that answers, it is head lost all along the reach (a straight channel 175 m
  // wide stood 23 cm high at its inflow where bed friction alone makes 17), and the squeeze at a narrows
  // is in the surface itself.
  const kOpen = M.sigma > 0 ? 0 : K_OPEN;
  for (let j = 1; j <= NY; j++) {
    let gj = Math.min(GH - 1, Math.floor(j * cellH / DEPO_CELL));
    for (let i = 1; i <= NX; i++) {
      let c = IX(i, j);
      if (!openU[c]) continue;
      let x = uF[c];
      if (fric) {
        let gi = Math.min(GW - 1, Math.floor((i + 0.5) * cellW / DEPO_CELL));
        let d = fricDampGrid[gj * GW + gi], h = hU[c];
        if (d !== 1) x *= (h === 1 ? d : Math.pow(d, 1 / Math.max(h, 0.05)));
      }
      if (M.manning) x /= 1 + M.mnU[c] * Math.abs(x);
      uF[c] = x / (1 + kOpen * Math.abs(x) * MAC_ADV * GRID_K / Math.max(1, bU[c]));
    }
  }
  for (let j = 1; j < NY; j++) {
    let gj = Math.min(GH - 1, Math.floor((j + 0.5) * cellH / DEPO_CELL));
    for (let i = 1; i <= NX; i++) {
      let c = IX(i, j);
      if (!openV[c]) continue;
      let x = vF[c];
      if (fric) {
        let gi = Math.min(GW - 1, Math.floor(i * cellW / DEPO_CELL));
        let d = fricDampGrid[gj * GW + gi], h = hV[c];
        if (d !== 1) x *= (h === 1 ? d : Math.pow(d, 1 / Math.max(h, 0.05)));
      }
      if (M.manning) x /= 1 + M.mnV[c] * Math.abs(x);
      vF[c] = x / (1 + kOpen * Math.abs(x) * MAC_ADV * GRID_K / Math.max(1, bV[c]));
    }
  }
}

// ── What the flow step on a graphics card is given (flow_gpu.js, createStep) ──
// The faces as the solver has them after macRebuild(): for each, whether it is open, the kind of a boundary
// face, the depth there, and the three drags of macDrag() as the factors it applies.
function macGpuFields() {
  const M = mac, W = NX + 2, FU = new Float32Array(SIZE * 6), FV = new Float32Array(SIZE * 6);
  const fric = updateFricDamp(), ko = (M.sigma > 0 ? 0 : K_OPEN) * MAC_ADV * GRID_K;      // (under a free surface the opening drag is left out, as in macDrag)
  const damp = (d, h) => (d !== 1 ? (h === 1 ? d : Math.pow(d, 1 / Math.max(h, 0.05))) : 1);
  for (let j = 0; j <= NY + 1; j++) for (let i = 0; i <= NX + 1; i++) {
    const c = IX(i, j), a = c * 6;
    FU[a] = M.openU[c]; FU[a + 1] = M.kU ? M.kU[c] : 0; FU[a + 2] = M.hU[c]; FU[a + 3] = 1;
    FV[a] = M.openV[c]; FV[a + 1] = M.kV ? M.kV[c] : 0; FV[a + 2] = M.hV[c]; FV[a + 3] = 1;
    if (fric) {
      const gjU = Math.min(GH - 1, Math.floor(j * cellH / DEPO_CELL)), giU = Math.min(GW - 1, Math.floor((i + 0.5) * cellW / DEPO_CELL));
      const gjV = Math.min(GH - 1, Math.floor((j + 0.5) * cellH / DEPO_CELL)), giV = Math.min(GW - 1, Math.floor(i * cellW / DEPO_CELL));
      FU[a + 3] = damp(fricDampGrid[gjU * GW + giU], M.hU[c]); FV[a + 3] = damp(fricDampGrid[gjV * GW + giV], M.hV[c]);
    }
    FU[a + 4] = M.manning ? M.mnU[c] : 0; FV[a + 4] = M.manning ? M.mnV[c] : 0;
    FU[a + 5] = ko / Math.max(1, M.bU[c]); FV[a + 5] = ko / Math.max(1, M.bV[c]);
  }
  return { FU, FV, dist: Float32Array.from(M.dist) };
}
// This frame's speed on every inflow face, as velocityStep() sets it: the west column's by row, the east
// column's, the north row's by column, the south row's.
function macGpuBnd() {
  const M = mac, W = NX + 2, out = new Float32Array(2 * (NY + 2) + 2 * (NX + 2));
  for (const f of M.bIn) {
    const c = f[0], i = c % W, j = (c - i) / W;
    const sp = f[2] * (M.evenInflow ? 1 : f[6]) * (inflowVel + (noise((f[1] ? j : i) / GRID_K * 0.15, simTime * 0.3) - 0.5) * 0.3);
    if (f[1]) out[(i === 0 ? 0 : NY + 2) + j] = sp; else out[2 * (NY + 2) + (j === 0 ? 0 : NX + 2) + i] = sp;
  }
  return out;
}
function velocityStep() {
  const objChanged = riverObjects();   // a top or a submerged object may have changed the depth
  if (depthSoon && typeof frameCount === 'number' && (GRID_K === 1 || frameCount - depthSoonFrame >= DEPTH_SOON_FRAMES || frameCount < depthSoonFrame)) { depthDirty = true; depthSoon = false; depthSoonFrame = frameCount; }
  if (depthDirty) rebuildDepthGrid();
  if (!mac) macAlloc();
  const M = mac, W = NX + 2;
  const { uF, vF, uN, vN } = M;
  // The mask (an object placed, moved, timed in or out) or the depth changed.
  let maskChanged = !M.built;
  if (!maskChanged) for (let c = 0; c < SIZE; c++) if (solid[c] !== M.solidSeen[c]) { maskChanged = true; break; }
  if (maskChanged || objChanged) { M.solidSeen.set(solid); macPond(); }
  // A pond fills with the inflow it holds back.
  if (M.nPond) {
    let qIn = 0;
    for (let j = 1; j <= NY; j++) { let c = IX(1, j); if (M.pond[c]) qIn += inflowVel * (depthGrid ? depthGrid[c] : 1); }
    macPondStep(qIn);
  }
  let rebuilt = maskChanged || M.depthSeen !== depthVersion || M.fbSeen !== M.fbVersion
             || (M.spilling ? Math.abs(M.head - M.headBuilt) > 0.02 * M.head : M.headBuilt !== 0);
  if (rebuilt) macRebuild();
  const { openU, openV, hU, hV } = M;
  // The interface owns u and v. If anything other than this solver wrote them since the last
  // step (R, a restart after a non-finite flow, a check setting a field), the faces are taken
  // from what is there now, each the mean of its two cells.
  let written = false;
  for (let c = 0; c < SIZE; c++) if (u[c] !== M.uLast[c] || v[c] !== M.vLast[c]) { written = true; break; }
  if (written) {
    for (let j = 1; j <= NY; j++) for (let i = 0; i <= NX; i++) { let c = IX(i, j); uF[c] = 0.5 * (u[c] + u[c+1]); }
    for (let j = 0; j <= NY; j++) for (let i = 1; i <= NX; i++) { let c = IX(i, j); vF[c] = 0.5 * (v[c] + v[c+W]); }
  }
  if (rebuilt || written) {
    for (let c = 0; c < SIZE; c++) { if (!openU[c]) uF[c] = 0; if (!openV[c]) vF[c] = 0; }
  }
  // on a finer grid, with a graphics card: the rest of the step is the card's
  if (riverGpuActive()) {
    if (rebuilt) riverGpu.sync = true;
    // what was written is taken in now: until the card's next faces come back nothing else marks it as seen,
    // and every frame would find it written again and send the card's step away
    if (written) { M.uLast.set(u); M.vLast.set(v); }
    riverGpuStep(written || !riverGpu.wasGpu); riverGpu.wasGpu = true; return;
  }
  riverGpu.wasGpu = false;

  // Advection: each open face takes the value found where its water was one step ago. Speeds are in cells of
  // the first grid (index.html, GRID_K), so on a finer grid the water travels GRID_K times as many cells.
  const ADV = MAC_ADV * GRID_K;
  for (let j = 1; j <= NY; j++) {
    for (let i = 1; i <= NX; i++) {
      let c = IX(i, j);
      if (!openU[c]) { uN[c] = 0; continue; }
      let ip = Math.min(i + 1, NX);
      let vc = 0.25 * (vF[c-W] + vF[c] + vF[IX(ip, j-1)] + vF[IX(ip, j)]);
      let b = macBacktrace(i + 0.5, j, -ADV * uF[c], -ADV * vc);
      uN[c] = macSampleU(uF, b.x, b.y);
    }
  }
  for (let j = 1; j < NY; j++) {
    for (let i = 1; i <= NX; i++) {
      let c = IX(i, j);
      if (!openV[c]) { vN[c] = 0; continue; }
      let uc = 0.25 * (uF[c-1] + uF[c] + uF[c-1+W] + uF[c+W]);
      let b = macBacktrace(i, j + 0.5, -ADV * uc, -ADV * vF[c]);
      vN[c] = macSampleV(vF, b.x, b.y);
    }
  }
  // Inflow: the set speed with a little noise along the edge, on the inflow faces.
  // The boundary faces are not advected: an outflow face keeps the speed the last projection gave it (the
  // east edge's is advected above, as it always was), a closed one carries nothing, and an inflow face is set.
  for (let j = 1; j <= NY; j++) { const c = IX(0, j); uN[c] = M.kU[c] === 2 ? uF[c] : 0; const e = IX(NX, j); if (M.kU[e] !== 2) uN[e] = 0; }
  for (let i = 1; i <= NX; i++) { const a = IX(i, 0), b = IX(i, NY); vN[a] = M.kV[a] === 2 ? vF[a] : 0; vN[b] = M.kV[b] === 2 ? vF[b] : 0; }
  for (const f of M.bIn) {
    const c = f[0], n = (c % W) + (c - c % W) / W;          // along the edge: the row on W and E, the column on N and S
    const sp = f[2] * (M.evenInflow ? 1 : f[6]) * (inflowVel + (noise((f[1] ? (c - c % W) / W : c % W) / GRID_K * 0.15, simTime * 0.3) - 0.5) * 0.3);   // evenInflow: a check lets it in at one speed
    if (f[1]) uN[c] = sp; else vN[c] = sp;
  }
  // Diffusion, one explicit step (DT * VISC * NX * NY, about 0.06, well inside the explicit
  // limit of 0.25). A closed neighbour stands in the face's own value, so walls are free-slip;
  // their drag is K_OPEN's.
  // (On a finer grid the same viscosity is a larger number here, past the limit at four times the cells each
  // way: it is held at 0.2, so the finest grid smooths a little less than its viscosity asks.)
  const a = Math.min(0.2, DT * VISC * NX * NY);
  for (let j = 1; j <= NY; j++) {
    for (let i = 1; i <= NX; i++) {
      let c = IX(i, j);
      if (!openU[c]) { uF[c] = 0; continue; }
      let x = uN[c];
      let L = openU[c-1] ? uN[c-1] : x, R = (i < NX && openU[c+1]) ? uN[c+1] : x;
      let B = openU[c-W] ? uN[c-W] : x, T = openU[c+W] ? uN[c+W] : x;
      uF[c] = x + a * (L + R + B + T - 4 * x);
    }
    uF[IX(0, j)] = uN[IX(0, j)];
    if (M.kU[IX(NX, j)] === 1) uF[IX(NX, j)] = uN[IX(NX, j)];      // an inflow at the east edge is as it was set
  }
  for (let i = 1; i <= NX; i++) { vF[IX(i, 0)] = vN[IX(i, 0)]; vF[IX(i, NY)] = vN[IX(i, NY)]; }
  for (let j = 1; j < NY; j++) {
    for (let i = 1; i <= NX; i++) {
      let c = IX(i, j);
      if (!openV[c]) { vF[c] = 0; continue; }
      let x = vN[c];
      let L = openV[c-1] ? vN[c-1] : x, R = openV[c+1] ? vN[c+1] : x;
      let B = openV[c-W] ? vN[c-W] : x, T = openV[c+W] ? vN[c+W] : x;
      vF[c] = x + a * (L + R + B + T - 4 * x);
    }
  }

  macDrag();

  // Projection: div(h u) of each connected cell, solved away. A spilling pond keeps what it
  // stores (inflow less spill), spread over its cells, so only the spill goes on downstream.
  const b = M.uN;   // free again: reused for the right-hand side
  b.fill(0);
  const sink = (M.spilling && M.nPond) ? (M.qIn - M.qSpill) / M.nPond : 0;
  for (let k = 0; k < M.nCells; k++) {
    let c = M.cells[k];
    b[c] = -(hU[c] * uF[c] - hU[c-1] * uF[c-1] + hV[c] * vF[c] - hV[c-W] * vF[c-W]);
    if (sink && M.pond[c]) b[c] -= sink;
  }
  const free = M.sigma > 0 && terrain && terrain.eta ? terrain : null;
  if (free) {                                  // the surface as it stands is where the solve starts from, and what each cell already stores
    const P = M.p, eta = free.eta, lv = free.level, ib = 1 / M.beta;
    for (let k = 0; k < M.nCells; k++) { const c = M.cells[k], i = c % W, q = (i - 1) + NX * ((c - i) / W - 1); P[c] = (eta[q] - lv) * ib; b[c] += M.sigma * P[c]; }
  }
  if (free) terrainWeirStep(b);
  macSolve(b);
  const P = M.p;
  if (free) {
    const eta = free.eta, lv = free.level, be = M.beta;
    for (let k = 0; k < M.nCells; k++) { const c = M.cells[k], i = c % W; eta[(i - 1) + NX * ((c - i) / W - 1)] = lv + be * P[c]; }
  }
  for (let j = 1; j <= NY; j++) {
    for (let i = 1; i < NX; i++) { let c = IX(i, j); if (openU[c]) uF[c] -= P[c+1] - P[c]; }
    let c = IX(NX, j); if (openU[c] && M.kU[c] === 2) uF[c] += 2 * P[c];
    c = IX(0, j); if (openU[c] && M.kU[c] === 2) uF[c] -= 2 * P[c+1];
  }
  for (let i = 1; i <= NX; i++) {
    let c = IX(i, 0); if (openV[c] && M.kV[c] === 2) vF[c] -= 2 * P[c+W];
    c = IX(i, NY); if (openV[c] && M.kV[c] === 2) vF[c] += 2 * P[c];
  }
  for (let j = 1; j < NY; j++)
    for (let i = 1; i <= NX; i++) { let c = IX(i, j); if (openV[c]) vF[c] -= P[c+W] - P[c]; }

  macFinish();
}
// The end of a step, the CPU's or the card's: the faces handed to the interface as cell speeds, and the bed moved.
function macFinish() {
  const M = mac, W = NX + 2, { uF, vF } = M;
  // To the interface: each cell the mean of its two faces in each direction. A spilling crest
  // carries water, so its cells get a speed too (see model.passable).
  for (let j = 1; j <= NY; j++)
    for (let i = 1; i <= NX; i++) {
      let c = IX(i, j);
      if (!macWet(c)) { u[c] = 0; v[c] = 0; continue; }
      u[c] = 0.5 * (uF[c-1] + uF[c]);
      v[c] = 0.5 * (vF[c-W] + vF[c]);
    }
  if (terrain && terrain.pass) terrainWeirShow();
  setBnd(1, u); setBnd(2, v);
  M.uLast.set(u); M.vLast.set(v);
  if (terrain && terrain.erosion) bedStep();
  if (M.sigma > 0 && terrain && terrain.eta) terrainFreeFollow();
}

// ── The bed step on another thread (a worker) ──
// On a finer grid the bed step is most of a frame (74 ms at 646 by 366 on a desktop computer), and the flow step
// beside it is on the card. So there the bed is moved by a worker, off the page's frame: the same functions as
// above, handed over as their own text (nothing is written twice), given this step's speeds and the bed, and
// giving the bed back. One step is out at a time; a flow step that ends while the worker is still busy moves no
// bed of its own (bedWorker.skipped), so the bed takes as many steps a second as one core gives it. Driven one step at a
// time, each answer waited for, the bed is the same to the last bit as without the worker (dev/gpu/bed_check.js).
// The first grid, a browser with no workers and node keep the bed step where it was.
const bedWorker = { want: false, state: 'off', W: null, busy: false, pending: false, id: 0, T: null, M: null, key: '', sent: null, steps: 0, skipped: 0, ms: 0 };
function bedWorkerWant(on) { bedWorker.want = !!on; }
// the worker's whole program: the constants, its own copies of what the functions read, and the functions
function bedWorkerSource() {
  const C = { TERRAIN_DRY_M, TERRAIN_MANNING, BED_S, BED_POROSITY, BED_THETA_C, BED_SLOPE, BED_REPOSE, BED_STEP_MAX, BED_HOT_SHARE, BED_MIN_DEPTH, BED_HARD_LAYER, MAC_ADV };
  return ['const ' + Object.keys(C).map(k => k + ' = ' + C[k]).join(', ') + ';',
    'let NX = 0, NY = 0, SIZE = 0, GRID_K = 1, u, v, depthGrid, mac, terrain = null, bedStats, scaleNow = 1, follow = false;',
    'const IX = (i, j) => i + j * (NX + 2), terrainDischarge = () => 1, terrainSpeedScale = () => scaleNow, bedDepthFollows = () => { follow = true; };',
    bedloadMPM, nthSmallest, terrainBedStep, terrainSlump, terrainGround, terrainLevel, terrainLevelAt, terrainDry, bedWorkerTurn, 'onmessage = bedWorkerTurn;'].join('\n');
}
// (runs in the worker) one step: what holds between rebuilds comes only when it changed, the rest every time
function bedWorkerTurn(e) {
  const m = e.data, t0 = performance.now();
  if (m.fixed) {
    const f = m.fixed; NX = f.nx; NY = f.ny; SIZE = (NX + 2) * (NY + 2);
    terrain = terrain && terrain.z.length === f.z.length ? terrain : {};      // its work arrays are kept while the grid is
    terrain.z = f.z; terrain.hard = f.hard || null; depthGrid = f.depth;
    mac = { built: true, active: f.active, openU: f.openU, openV: f.openV, bIn: f.bIn, bOut: f.bOut };
  }
  Object.assign(terrain, m.site); terrain.dz = m.dz; terrain.eta = m.eta || null; terrain.wet = m.wet || null;
  GRID_K = m.k; scaleNow = m.scale; u = m.u; v = m.v; mac.uF = m.uF; mac.vF = m.vF; bedStats = m.stats; follow = false;
  terrainBedStep();
  postMessage({ id: m.id, dz: terrain.dz, stats: bedStats, bedDirty: terrain.bedDirty, follow, ms: performance.now() - t0 }, [terrain.dz.buffer]);
}
function bedWorkerStart() {
  const B = bedWorker;
  try {
    const url = URL.createObjectURL(new Blob([bedWorkerSource()], { type: 'text/javascript' }));
    B.W = new Worker(url); URL.revokeObjectURL(url);
  } catch (err) { B.state = 'failed'; B.W = null; console.warn('The bed step stays on the page: no worker (' + err + ')'); return false; }
  B.W.onmessage = (e) => {
    const m = e.data, T = terrain; B.busy = false;
    // a bed that was reset, restored or replaced while its step was out keeps what it was given
    if (m.id !== B.id || T !== B.T || !T || !T.dz || T.dz !== B.sent) return;
    T.dz.set(m.dz); bedStats = m.stats; T.bedDirty = m.bedDirty; B.steps++; B.ms = m.ms;
    if (m.follow) bedDepthFollows();
    // a flow step ended while this one was out: the bed's next step starts now, from the speeds as they are, and
    // not at the end of the next flow step (which left the worker idle half the time). After new depths were
    // asked for it waits for them.
    else if (B.pending) bedStep();
  };
  B.W.onerror = (e) => { B.state = 'failed'; B.busy = false; try { B.W.terminate(); } catch (x) {} B.W = null; console.warn('The bed step is back on the page: its worker failed (' + (e && e.message) + ')'); };
  B.state = 'ready'; B.T = null; B.busy = false;
  return true;
}
function bedStep() {
  const B = bedWorker, T = terrain, M = mac;
  if (!(B.want && GRID_K > 1 && B.state !== 'failed' && typeof Worker !== 'undefined')) { terrainBedStep(); return; }
  if (!T || !T.erosion || !M || !M.built || !(terrainDischarge() > 0)) return;
  if (B.busy) { B.skipped++; B.pending = true; return; }
  if (!B.W && !bedWorkerStart()) { terrainBedStep(); return; }
  if (!T.dz) T.dz = new Float32Array(NX * NY);
  const key = [M.rebuildNo, depthVersion, NX, NY, T.hardNo || 0].join();
  const msg = { id: ++B.id, k: GRID_K, scale: terrainSpeedScale(), u, v, uF: M.uF, vF: M.vF, dz: T.dz, stats: bedStats,
                site: { cell: T.cell, level: T.level, levelUp: T.levelUp, manning: T.manning, grain: T.grain, morfac: T.morfac, dref: T.dref, erosion: true, bedDirty: T.bedDirty, free: !!(T.free && T.eta) } };
  if (T.free && T.eta) { msg.eta = T.eta; msg.wet = T.wet; }
  if (B.T !== T || B.M !== M || B.key !== key) {
    msg.fixed = { nx: NX, ny: NY, z: T.z, hard: T.hard || null, depth: depthGrid, active: M.active, openU: M.openU, openV: M.openV, bIn: M.bIn, bOut: M.bOut };
    B.T = T; B.M = M; B.key = key;
  }
  B.busy = true; B.pending = false; B.sent = T.dz;
  B.W.postMessage(msg);                     // (a copy of each array is what crosses to the worker)
}

// ── The flow step on a graphics card (flow_gpu.js) ──
// On a finer grid, where the browser has WebGPU, the step above is run on the card: the same passes, checked
// against it (dev/gpu/step_check.js). What comes back from a card comes a frame late, so a step is asked for in
// one frame and its faces are taken in the next: the grains and the bed read speeds one frame old, which they do
// not notice. Everything that decides what the step is given stays here (objects, depths, ponds, the matrix),
// and whenever the card cannot be used the CPU step runs as before: a pond behind a dam, no WebGPU, the first
// grid, a card that failed.
const riverGpu = { want: false, state: 'off', G: null, nx: 0, ny: 0, rebuildSeen: -1, fricSeen: NaN, sync: true, gen: 0,
                   flight: 0, seq: 0, seqIn: 0, asked: 0, result: null, iters: 8, ms: 0, steps: 0 };
function riverGpuWant(on) { riverGpu.want = !!on; if (on && riverGpu.state === 'off') riverGpuInit(); riverGridLabel(); }
function riverGpuInit() {
  const g = riverGpu;
  if (typeof navigator === 'undefined' || !navigator.gpu || typeof document === 'undefined') { g.state = 'none'; return; }
  g.state = 'starting';
  const start = async () => {
    // the stronger card where there are two; some browsers answer that request with nothing, so then any card
    const ad = (await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })) || (await navigator.gpu.requestAdapter());
    if (!ad) { g.state = 'none'; return; }
    g.card = ad.info ? [ad.info.vendor, ad.info.architecture].filter(Boolean).join(' ') : '';
    const dev = await ad.requestDevice();
    dev.lost.then(() => { g.state = 'failed'; });
    dev.addEventListener('uncapturederror', (e) => { console.warn('The graphics card step failed and the CPU took over: ' + e.error.message); g.state = 'failed'; });
    g.G = FLOWGPU.createStep(dev); g.nx = 0; g.state = 'ready'; riverGridLabel();
  };
  const fail = () => { g.state = 'failed'; };
  if (typeof FLOWGPU !== 'undefined') { start().catch(fail); return; }
  const sc = document.createElement('script'); sc.src = 'flow_gpu.js'; sc.onload = () => start().catch(fail); sc.onerror = fail;
  document.head.appendChild(sc);
}
function riverGpuActive() { const g = riverGpu, M = mac; return g.want && g.state === 'ready' && GRID_K > 1 && !!M && !M.nPond && !M.spilling; }
// One frame of the step on the card. dirty: the faces here were changed by something other than the card.
//
// A card's answer takes about two frames to come back to the page, however fast the card is. So a step is
// asked for every frame without waiting for the last one's answer: the flow itself lives on the card and
// moves on there, and what comes back is only for the grains and the bed, which read speeds a few frames old.
// Up to RIVER_GPU_FLIGHT steps are out at once, and the newest answer in is the one taken.
//
// When the card has to be given something new (the matrix was rebuilt, the faces were written here), no more
// steps are asked for until those that are out have come back, so that what is sent is the newest state. A
// rebuild of the matrix is not a reason to throw the steps in flight away (the depth changes every few frames
// as the grains settle): their faces are taken, the faces the new mask closes are stopped, and the card is
// given the faces again with its new fields. Faces written by something else do send them away.
let RIVER_GPU_FLIGHT = 3;          // (a let, so a check can ask for one step at a time)
// what the weirs move this step, for the card's right-hand side (null when no wall spills and none did)
function riverGpuSrc() {
  const g = riverGpu, M = mac, T = terrain;
  if (!(M.sigma > 0 && T && T.eta && T.weirs && T.weirs.length)) { if (!g.srcOn) return null; g.srcOn = false; return new Float32Array(SIZE); }
  if (!g.src || g.src.length !== SIZE) g.src = new Float32Array(SIZE);
  g.src.fill(0); const any = terrainWeirStep(g.src);
  if (!any && !g.srcOn) return null;
  g.srcOn = any; return g.src;
}
function riverGpuStep(dirty) {
  const g = riverGpu, M = mac;
  if ((g.nx !== NX || g.ny !== NY) && g.flight > 0) { g.gen++; g.result = null; return; }      // steps for the old grid are still out: its buffers are not taken from under them
  if (g.nx !== NX || g.ny !== NY) { g.G.setGrid(NX, NY); g.nx = NX; g.ny = NY; g.rebuildSeen = -1; dirty = true; }
  const startNo = terrain && terrain.free ? terrain.freeStartNo || 0 : -1;
  if (startNo !== g.freeStartSeen) { g.freeStartSeen = startNo; dirty = true; }      // the surface was started again here: what the card holds is the old one
  if (dirty) { g.sync = true; g.gen++; g.result = null; }           // the steps in flight were from another state: their faces are not taken
  if (g.result) {
    const out = g.result; g.result = null;
    M.uF.set(out.uF); M.vF.set(out.vF);
    // a free surface: the card's pressure is the surface. Only in the cells that were water when the card was
    // given its fields: a cell flooded here since then keeps the level it was flooded to.
    // (by the scale the card was given its surface in: after the depths are made again the page's scale is
    // another one, and steps still out are in the old)
    if (out.p && M.sigma > 0 && terrain && terrain.eta && g.act && g.beta > 0) {
      const eta = terrain.eta, lv = terrain.level, be = g.beta, W = NX + 2, act = g.act;
      for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) { const c = i + j * W; if (act[c]) eta[(i - 1) + NX * (j - 1)] = lv + be * out.p[c]; }
    }
    for (let c = 0; c < SIZE; c++) { if (!M.openU[c] && M.uF[c] !== 0) { M.uF[c] = 0; g.sync = true; } if (!M.openV[c] && M.vF[c] !== 0) { M.vF[c] = 0; g.sync = true; } }
    macStats.iters = g.iters; macStats.residual = out.residual; macStats.active = M.nCells;
    // as many iterations as the residual asks for: it cannot be looked at while the card works
    // (it aims at half the tolerance: with steps in flight the count answers a few frames late)
    if (!(out.residual <= 0.5 * MAC_TOL)) g.iters = Math.min(20, g.iters + 2); else if (out.residual < 0.05 * MAC_TOL && g.iters > 3) g.iters--;
    g.steps++;
    macFinish();
    if (!Number.isFinite(out.residual)) { g.sync = true; g.gen++; }
    // the watch may change the grid, and then this step's grid is gone (mac is another one): nothing more is
    // asked of the card for it. Going on from here once counted a step out that was never sent, and with a
    // step out for ever the new grid was never given to the card: the river stood still (seen 2026-12-17).
    if (gridAuto) { riverGridWatch(g.ms); if (mac !== M) return; }
  }
  const fricNow = (friction > 0 || fricGrid) ? (fricDirty ? NaN : friction) : 0;
  const fields = g.rebuildSeen !== M.rebuildNo || !(fricNow === g.fricSeen);
  if (fields || g.sync) {
    if (g.flight > 0) return;                       // what is out comes back first
    if (fields) {
      const F = macGpuFields(); F.levels = FLOWGPU.buildLevels(NX, NY, M.Adiag, M.Ax, M.Ay);
      g.G.setFields(F); g.rebuildSeen = M.rebuildNo; g.fricSeen = (friction > 0 || fricGrid) ? friction : 0;
      g.act = Uint8Array.from(M.active);
    }
    // under a free surface the card is given the surface too, as the pressure its solve starts from and the
    // water each cell holds; under the lid the card's own last pressure is kept, as a start
    const free = M.sigma > 0 && terrain && terrain.eta;
    if (free) {
      const P = M.p, eta = terrain.eta, lv = terrain.level, ib = 1 / M.beta, W = NX + 2;
      P.fill(0);
      for (let k = 0; k < M.nCells; k++) { const c = M.cells[k], i = c % W; P[c] = (eta[(i - 1) + NX * ((c - i) / W - 1)] - lv) * ib; }
      g.G.setFaces(M.uF, M.vF, P); g.beta = M.beta;
    } else if (g.wasFree) g.G.setFaces(M.uF, M.vF, null);          // back under the lid: not from the surface's pressure
    else g.G.setFaces(M.uF, M.vF);
    g.wasFree = !!free; g.sync = false;
  }
  if (g.flight >= RIVER_GPU_FLIGHT) return;
  // (what the step is given is made before the step is counted as out: an error here must not leave one counted)
  const ask = { adv: MAC_ADV * GRID_K, visc: Math.min(0.2, DT * VISC * NX * NY), bnd: macGpuBnd(), iterations: g.iters, sigma: M.sigma, pressure: M.sigma > 0, src: riverGpuSrc() };
  const gen = g.gen, seq = ++g.seq, t0 = performance.now();
  g.flight++; g.asked++;
  g.G.step(ask)
    .then((out) => { g.flight--; g.ms = performance.now() - t0; if (gen === g.gen && seq > g.seqIn) { g.result = out; g.seqIn = seq; } })
    .catch((e) => { g.flight--; g.state = 'failed'; console.warn('The graphics card step failed and the CPU took over: ' + (e && e.message)); });
}

// What the slider does to sediment. In a real river a rougher bed, carrying the same
// discharge, runs deeper and slower: by Manning's equation the depth goes as n^0.6 and the
// speed as n^-0.6. This rigid-lid model cannot deepen, so the slowing is given to the rules
// that decide settling and lifting: they compare the speed times (1 + f)^-0.6 with their
// thresholds, f the friction there (the slider plus any painted zone), read as Manning's n
// raised by the factor 1 + f (friction 1 doubles it). The grains still move with the
// depth-mean flow, so the supply coming down the reach stays the same. (Slowing the grains
// themselves was tried: fewer arrived, and the deposit fell as friction rose.)
// Turbulent spreading of the grains. A river mixes across its width at a rate
// eps = E u* h, E about 0.15 in a straight channel and up to 0.6 or more around bends and
// obstacles (Fischer et al. 1979, Mixing in Inland and Coastal Waters), u* the shear velocity,
// about 0.06 of the mean speed. Taken as a constant over the reach, eps = SPREAD_E U h with U
// the inflow speed and h the 2 m depth: a rate that varied with the local speed would need a
// drift term, or the walk would pile grains into slow water by itself. Each frame a grain moves
// U * MAC_ADV cells, so its random step has sigma = sqrt(2 SPREAD_E h U MAC_ADV) cells, h in
// cells. Without it a grain followed its streamline and almost none got into the slow water
// behind an object.
//
// SPREAD_E = 0.01, about 0.17 u* h, near Fischer's straight-channel value. The interface
// carries the walk as an eddy velocity that lasts SPREAD_FRAMES = 60 frames, about 360 px of
// travel at the default inflow, two depths: eddies of the depth's size, which is what mixes a
// river across. First shipped at 0.02 and 10 frames, which shook the grains: their step
// turned nine times as much from frame to frame as with no spread (0.133 against 0.015 of the
// step), and it showed on the page. At 0.01 and 60 it turns 0.023, and 0.079 in slow water,
// less than the 0.126 with none, and the box behind a circle still gets 264 against 16.
let SPREAD_E = 0.01;
let SPREAD_FRAMES = 60;
function spread(p) {
  if (!(SPREAD_E > 0) || !(inflowVel > 0)) return 0;
  const hCells = WATER_DEPTH_M / (12.8 / (NX + 2));     // the export's 12.8 m reach over the grid
  return Math.sqrt(2 * SPREAD_E * hCells * inflowVel * GRID_K * MAC_ADV) * cellW;
}

function nearBed(x, y) {
  let f = friction + frictionAt(x, y);
  return f > 0 ? Math.pow(1 + f, -0.6) : 1;
}

// ─────────────────────────────────────────────
// SEDIMENT ENTERING THE REACH
// ─────────────────────────────────────────────
// Sediment comes in with the water, at the inflow edge.
// On a terrain: just inside an open inflow face, picked by how much water it brings, heading in.
function terrainSpawn() {
  const M = mac;
  if (!terrain || !M || !M.built || !M.bIn || !M.bIn.length) return null;
  const W = NX + 2, wt = (f) => (f[1] ? M.hU[f[0]] : M.hV[f[0]]) * Math.max(Math.abs(f[1] ? M.uF[f[0]] : M.vF[f[0]]), 1e-6);
  let tot = 0; for (const f of M.bIn) tot += wt(f);
  let r = random(0, tot), pick = M.bIn[M.bIn.length - 1];
  for (const f of M.bIn) { r -= wt(f); if (r <= 0) { pick = f; break; } }
  const c = pick[3], i = c % W, j = (c - i) / W;          // the cell inside the face; flow cell (i, j) spans i to i + 1 cells
  const along = random(0.05, 0.95), into = random(0, 2), sp = random(inflowVel * 0.5, inflowVel * 1.2), side = random(-0.3, 0.3);
  if (pick[1]) return pick[2] > 0 ? { x: (i + into) * cellW, y: (j + along) * cellH, vx: sp * cellW, vy: side * cellH }
                                  : { x: (i + 1 - into) * cellW, y: (j + along) * cellH, vx: -sp * cellW, vy: side * cellH };
  return pick[2] > 0 ? { x: (i + along) * cellW, y: (j + into) * cellH, vx: side * cellW, vy: sp * cellH }
                     : { x: (i + along) * cellW, y: (j + 1 - into) * cellH, vx: side * cellW, vy: -sp * cellH };
}
function spawnParticle() {
  const t = terrainSpawn();
  if (t) { t.born = simTime - random(0, MAX_PARTICLE_AGE); return t; }
  let x = random(cellW, cellW * 3), y = random(cellH, height - cellH);
  return { x, y, vx: random(inflowVel*0.5, inflowVel*1.2) * cellW, vy: random(-0.3,0.3)*cellH, born: simTime - random(0, MAX_PARTICLE_AGE) };
}

// A replacement for a particle that left or settled. Over a drawn bed it enters where the
// bed is, so the supply follows the channel that was drawn.
function respawnParticle() {
  const t = terrainSpawn();
  if (t) { t.born = simTime - random(0, MAX_PARTICLE_AGE); return t; }
  let spawnX = random(cellW, cellW*3), spawnY;
  if (bedPoints.length >= 2) {
    let yLo=cellH, yHi=height-cellH, found=false;
    for (let sy=cellH; sy<height-cellH; sy+=4) { if(bedZ(spawnX,sy)>5){if(!found){yLo=sy;found=true;}yHi=sy;} }
    spawnY = found && yHi>yLo ? random(yLo,yHi) : random(cellH,height-cellH);
  } else { spawnY = random(cellH, height-cellH); }
  return { x:spawnX, y:spawnY, vx:random(inflowVel*0.5,inflowVel*1.5)*cellW, vy:random(-0.2,0.2)*cellH, born:simTime - random(0, MAX_PARTICLE_AGE) };
}

// ─────────────────────────────────────────────
// A SURFACE ON THE PAGE  (imported surfaces, stage 2 step 5, 2026-12-10)
// ─────────────────────────────────────────────
// 'import surface' reads an OBJ file (surface.js, loaded when first needed). The whole model is then shown
// from above with the site window on it: drag inside the window to move it, the round handle to turn it,
// a corner to change its length; the left edge, drawn bright with an arrow, is where the river comes in.
// 'run on it' makes the terrain from the ground inside the window and the river runs on it. The numbers
// beside it are the site's length, the water level at the outflow, an upstream level if the surface is to
// slope, the discharge, and the part of the inflow edge the river comes through.
// While a surface is loaded the drawn bed is not used and the bed editor is closed (sculpting on a
// terrain is for later). The scene keeps the terrain itself (the heights at the flow cells, to the
// millimetre), not the mesh: a saved scene opens without the file, but its window cannot be moved.
// (The tool itself, reading the file and placing the window, is surface_ui.js, shared with the other models.)
Object.assign(surfUI, { bedCanvas: null, bedSig: '', levelUp: null, discharge: 0, inflow: null, manning: TERRAIN_MANNING,
                        openings: null, byHand: false, erosion: false, grain: 0.5, morfac: 200, free: false });     // openings: null for the river's own (in at the left edge, out at the right); byHand once the list has been edited; grain in mm, as the box has it

// On the running site: a thin line along the canvas's edge at every open face, blue where water comes in, amber where it leaves.
function surfDrawOpenings() {
  const M = mac; if (!M || !M.built || !M.bIn) return;
  const g = drawingContext, W = NX + 2;
  g.save(); g.lineWidth = 3;
  for (const [list, col] of [[M.bIn, 'rgba(120,220,255,0.9)'], [M.bOut, 'rgba(255,190,90,0.9)']]) {
    g.strokeStyle = col; g.beginPath();
    for (const f of list) {
      const c = f[3], i = c % W, j = (c - i) / W;
      if (f[1]) { const x = (f[2] > 0 ? i : i + 1) * cellW; g.moveTo(x, j * cellH); g.lineTo(x, (j + 1) * cellH); }
      else { const y = (f[2] > 0 ? j : j + 1) * cellH; g.moveTo(i * cellW, y); g.lineTo((i + 1) * cellW, y); }
    }
    g.stroke();
  }
  g.restore();
}
// The openings: where water comes in and goes out. The model's own markers (layers named inflow or outflow,
// read by SURFACE.openings) set them and follow the window as it is moved, until the list is edited by
// hand. With an inflow marked and no outflow, the right edge is the way out; with an outflow marked and no
// inflow, the left edge is the way in.
function surfMarked() {
  const U = surfUI;
  if (!U.mesh || !U.win || U.byHand || typeof SURFACE === 'undefined' || !SURFACE.openings) return;
  const list = SURFACE.openings(U.mesh, U.win).map(o => ({ edge: o.edge, a: o.a, b: o.b, kind: o.kind, q: o.q }));
  if (!list.length) { U.openings = null; return; }
  if (!list.some(o => o.kind === 'out')) list.push({ edge: 'E', a: null, b: null, kind: 'out', q: 0 });
  if (!list.some(o => o.kind === 'in')) list.unshift({ edge: 'W', a: null, b: null, kind: 'in', q: 0 });
  U.openings = list;
}
// the list as it is shown and edited: with none named, the river's own two
function surfOpeningList() {
  const U = surfUI;
  if (U.openings) return U.openings;
  return [{ edge: 'W', a: U.inflow ? U.inflow[0] : null, b: U.inflow ? U.inflow[1] : null, kind: 'in', q: 0 }, { edge: 'E', a: null, b: null, kind: 'out', q: 0 }];
}
const SURF_EDGES = { W: 'left', N: 'top', E: 'right', S: 'bottom' };
function surfRenderOpenings() {
  const box = document.getElementById('surf-openings'); if (!box) return;
  const ni = 'style="flex:1;min-width:0;width:2.6em;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:2px;color:rgba(255,200,100,0.8);font:9px \'Courier New\',monospace;padding:2px 3px"';
  const sel = 'style="background:#12121c;border:1px solid rgba(255,255,255,0.1);border-radius:2px;color:rgba(255,200,100,0.8);font:9px \'Courier New\',monospace;padding:1px"';
  const num = (v) => (v == null ? '' : String(Math.round(v * 10) / 10));
  box.innerHTML = surfOpeningList().map((o, k) =>
    `<div class="ctrl-row" data-k="${k}"><select data-f="kind" ${sel}><option value="in"${o.kind !== 'out' ? ' selected' : ''}>in</option><option value="out"${o.kind === 'out' ? ' selected' : ''}>out</option></select>` +
    `<select data-f="edge" ${sel}>${Object.keys(SURF_EDGES).map(e => `<option value="${e}"${o.edge === e ? ' selected' : ''}>${SURF_EDGES[e]}</option>`).join('')}</select>` +
    `<input type="number" data-f="a" min="0" step="1" placeholder="from" value="${num(o.a)}" ${ni}><input type="number" data-f="b" min="0" step="1" placeholder="to" value="${num(o.b)}" ${ni}>` +
    (o.kind !== 'out' ? `<input type="number" data-f="q" min="0" step="1" placeholder="m³/s" value="${o.q ? num(o.q) : ''}" ${ni}>` : `<span style="flex:1;min-width:0;width:2.6em"></span>`) +
    `<button class="reset-btn" data-f="del" title="remove this opening">×</button></div>`).join('');
}
// an edit in the list: the openings are now the user's own
function surfEditOpening(k, field, value) {
  const U = surfUI, list = surfOpeningList().map(o => Object.assign({}, o));
  if (field === 'add') list.push({ edge: 'N', a: null, b: null, kind: 'in', q: 0 });
  else if (field === 'del') list.splice(k, 1);
  else if (field === 'kind' || field === 'edge') list[k][field] = value;
  else { const v = parseFloat(value); list[k][field] = isFinite(v) ? Math.max(0, v) : (field === 'q' ? 0 : null); }
  U.openings = list; U.byHand = true; U.inflow = null;
  surfRenderOpenings(); surfRefresh();
}

// Layers of the model named for hard ground (rock, hard, paving, paved, pavement, stone, concrete, riprap,
// revetment, at the start of the name) are part of the ground and mark it hard, where they are the top surface.
function surfHardName(name) { return /^\s*(hard|rock|pav(ing|ed|ement)|stone|concrete|rip-?rap|revetment)/i.test(name || ''); }
function surfGroundGrid(win) {
  const U = surfUI, F = SURF_FINE;
  const hardNames = U.mesh.groups.filter(g => g.tris.length && surfHardName(g.name)).map(g => g.name);
  U.hardModel = null;
  if (!hardNames.length) return SURFACE.heightGrid(U.mesh, win, NX * F, NY * F);
  const ground = SURFACE.terrainGroups(U.mesh).filter(n => !hardNames.includes(n));
  const fine = SURFACE.heightGrid(U.mesh, win, NX * F, NY * F, { groups: ground.concat(hardNames) });
  const hz = SURFACE.heightGrid(U.mesh, win, NX * F, NY * F, { groups: hardNames }).z, m = new Uint8Array(NX * NY);
  for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) {
    let n = 0;
    for (let b = 0; b < F; b++) for (let a = 0; a < F; a++) { const q = (i * F + a) + fine.nx * (j * F + b); if (hz[q] === hz[q] && hz[q] >= fine.z[q] - 1e-4) n++; }
    if (n * 2 > F * F) m[i + NX * j] = 1;
  }
  U.hardModel = m;
  return fine;
}
function surfHardStart(kept) {          // the marks a site starts with: the model's, and what was painted and kept
  const m = surfUI.hardModel; if (!m && !kept) return null;
  const out = new Uint8Array(NX * NY);
  for (let q = 0; q < out.length; q++) out[q] = ((m && m[q]) || (kept && kept[q])) ? 1 : 0;
  return out;
}
function surfApply() {
  const U = surfUI;
  if (!U.mesh || !U.win) return false;
  surfMarked();
  U.fine = surfGroundGrid(U.win);
  if (U.fresh) { obstacles = []; selectedIdx = -1; U.fresh = false; }     // moving the window later keeps what was placed on the site
  // run again on the window the site was cut with: the sculpting stays. Another window is other ground.
  const same = terrain && terrain.sculpt && terrain.sculpt.length === NX * NY && U.shownWin && ['cx', 'cy', 'length', 'width', 'rotation'].every(k => (U.shownWin[k] || 0) === (U.win[k] || 0));
  U.sculptRestore = same ? terrain.sculpt : null;
  U.hardRestore = surfHardStart(terrain && terrain.hard && terrain.hard.length === NX * NY && U.shownWin && ['cx', 'cy', 'length', 'width', 'rotation'].every(k => (U.shownWin[k] || 0) === (U.win[k] || 0)) ? terrain.hard : null);
  U.shownWin = Object.assign({}, U.win);          // the window this site was cut with: the wireframe is drawn for it
  surfStart(surfCellGrid(U.fine), U.win.length / NX);
  U.structures = surfStructures();
  surfPlace(false);
  undoReset();
  return true;
}
// What stands on the ground in the model (stage 5): each structure becomes an object of the page's own, a
// freeform shape with the structure's outline from above, where it stands inside the window, its top as far
// above or below the water there as the model has it. From then on it is an object like any drawn here: it
// can be moved, turned, resized, given another height, timed, deleted. Running on the window again puts the
// model's structures back where the model has them (ob.fromModel marks them); what was drawn by hand stays.
function surfStructures() {
  const U = surfUI;
  if (!U.mesh || !U.win || typeof SURFACE === 'undefined' || !SURFACE.structures) return 0;
  obstacles = obstacles.filter(o => !o.fromModel);
  const w = U.win, co = Math.cos(w.rotation || 0), si = Math.sin(w.rotation || 0), cell = w.length / NX;
  const toCanvas = (x, y) => { const dx = x - w.cx, dy = y - w.cy, u = dx * co + dy * si + w.length / 2, v = w.width / 2 - (-dx * si + dy * co);      // u from the west edge, v from the north
    return [(1 + u / cell) * cellW, (1 + v / cell) * cellH]; };
  let n = 0;
  for (const st of SURFACE.structures(U.mesh)) {
    if (surfHardName(st.name)) continue;          // hard ground, not an object
    const pts = st.outline.map(p => toCanvas(p[0], p[1]));
    let cx = 0, cy = 0; for (const p of pts) { cx += p[0]; cy += p[1]; } cx /= pts.length; cy /= pts.length;
    if (cx < cellW || cx > width - cellW || cy < cellH || cy > height - cellH) continue;          // it stands outside the window
    const col = Math.min(NX, Math.max(1, Math.floor(cx / cellW)));
    obstacles.push({ type: 'poly', x: cx, y: cy, rotation: 0, points: pts.map(p => ({ x: p[0] - cx, y: p[1] - cy })), clips: [{ start: 0, dur: Infinity }],
                     top: Math.round((st.top - terrainLevel(col)) * 100) / 100, name: st.name, fromModel: true });
    n++;
  }
  selectedIdx = -1; solidMaskDirty = true; buildSolidMask(); objSig = null;
  return n;
}
// A terrain goes under the river: the bed drawing becomes the terrain's, the bed editor closes, the run starts again.
// The flow grid changed (index.html, setFlowGrid): everything sized by it is made again. A site is cut again
// from its mesh if the model is in memory, and otherwise its heights are carried over cell by cell; what the
// water has cut and built is carried over the same way.
let riverGridQuiet = false;            // a restore is about to set the site itself
// The page picks its own grid (chosen from the site and the machine, and the user can set it).
// It times its flow steps. With time to spare it goes one grid finer, and if a grid turns out too slow it
// comes back and does not try that one again until the scene is another scene (a site run or removed).
// Machines and scenes differ fivefold at the same grid (roadmap step 1b), so it is measured, not guessed.
let GRID_FINER_MS = 2.2;             // go finer while a step takes less than this: the next grid costs 4 to 7 times as much
let GRID_SLOW_MS = 16;               // come back when a step takes more than this (a frame also draws, 6 to 7 ms)
let gridAuto = false, gridMs = 0, gridFrames = 0, gridCeiling = 4;
function riverGridAuto(on) {
  gridAuto = !!on; gridMs = 0; gridFrames = 0; gridCeiling = 4;
  if (typeof document !== 'undefined') { const el = document.getElementById('grid-k'); if (el) el.value = gridAuto ? 'auto' : String(GRID_K); riverGridLabel(); }
}
function riverGridLabel() {
  if (typeof document === 'undefined') return;
  const el = document.getElementById('grid-auto-now'), card = riverGpu.want && riverGpu.state === 'ready' && GRID_K > 1;
  if (el) el.textContent = (gridAuto ? `${NX} by ${NY}` : '') + (card ? (gridAuto ? ', ' : '') + 'on the graphics card' : '');
}
function riverGridWatch(ms) {
  if (typeof paused !== 'undefined' && paused) return;
  gridFrames++;
  if (gridFrames <= 90) return;                                   // the solver has not settled on a new grid yet
  gridMs += (ms - gridMs) * (gridFrames === 91 ? 1 : 0.05);
  if (gridFrames < 180) return;
  const at = FLOW_GRIDS.indexOf(GRID_K);
  if (gridMs > GRID_SLOW_MS && at > 0) { gridCeiling = FLOW_GRIDS[at - 1]; gridFrames = 0; setFlowGrid(gridCeiling); }
  else if (gridMs < GRID_FINER_MS && at < FLOW_GRIDS.length - 1 && FLOW_GRIDS[at + 1] <= gridCeiling) { gridFrames = 0; setFlowGrid(FLOW_GRIDS[at + 1]); }
}
function riverCells(a, onx, ony) {
  const out = new Float32Array(NX * NY);
  for (let j = 0; j < NY; j++) { const oj = Math.min(ony - 1, Math.floor((j + 0.5) * ony / NY));
    for (let i = 0; i < NX; i++) out[i + NX * j] = a[Math.min(onx - 1, Math.floor((i + 0.5) * onx / NX)) + onx * oj]; }
  return out;
}
function riverGridChanged(k, from) {
  const onx = 162 * from - 2, ony = 92 * from - 2, T = terrain, U = surfUI;
  mac = null; depthGrid = null; depthDirty = true; objSig = null;
  if (T && !riverGridQuiet) {
    const dz = T.dz ? riverCells(T.dz, onx, ony) : null;
    U.sculptRestore = T.sculpt ? riverCells(T.sculpt, onx, ony) : null;
    const hardKept = T.hard ? Uint8Array.from(riverCells(T.hard, onx, ony)) : null;
    let z, cell = T.cell * onx / NX;
    if (U.mesh && U.shownWin) { U.fine = surfGroundGrid(U.shownWin); z = surfCellGrid(U.fine); cell = U.shownWin.length / NX; }
    else { z = riverCells(T.z0 || T.z, onx, ony); U.fine = null; U.hardModel = null; }
    U.hardRestore = surfHardStart(hardKept);
    terrain = null;                       // the old grid's site is not read again
    U.dzRestore = dz; surfStart(z, cell);
  }      // (with no site the flow is kept: setFlowGrid has carried it to the new grid, and the grains and the sand stay)
  if (typeof document !== 'undefined') { const el = document.getElementById('grid-k'); if (el) el.value = gridAuto ? 'auto' : String(k); riverGridLabel(); }
  gridFrames = 0;
}
function surfStart(z, cell) {
  const U = surfUI;
  setTerrain({ z, cell, level: U.level, levelUp: U.levelUp, discharge: U.discharge, inflow: U.inflow, manning: U.manning, openings: U.openings,
               erosion: U.erosion, grain: U.grain / 1000, morfac: U.morfac, dz: U.dzRestore || null, free: U.free, sculpt: U.sculptRestore || null, hard: U.hardRestore || null });
  U.dzRestore = null; U.sculptRestore = null; U.hardRestore = null;
  model.renderBed = surfRenderBed; model.shownBedZ = terrainShownZ; U.bedSig = '';
  gridCeiling = 4; gridFrames = 0;       // another scene: the page may try the finer grids again
  model.bedTotal = (z, x, y) => depoZ(x, y);       // the drawn bed is not on the site: the grains feel the deposit only
  // the site has a true shape: the canvas takes the grid's proportions, so its cells are square on the screen
  if (!model.canvasAspect) { model.canvasAspect = (NX + 2) / (NY + 2); if (typeof windowResized === 'function') windowResized(); }
  if (typeof bedMode !== 'undefined' && bedMode) toggleBedMode();
  const bb = document.getElementById('toggle-bed'); if (bb) bb.style.display = 'none';
  depoGrid.fill(0); deposited = [];
  buildSolidMask(); solidMaskDirty = true; restartFlow(false);
  velocityStep();                        // the open inflow faces are known once the flow has been solved: the grains start there
  initParticles(false);
  updateBedBuffer(); surfSyncControls();
}
function surfRemove() {
  const U = surfUI;
  surfPlace(false);
  U.mesh = null; U.win = null; U.shownWin = null; U.wires = null; U.fine = null; U.ov = null; U.openings = null; U.byHand = false; U.inflow = null; U.erosion = false; U.free = false; sculptMode = 0; U.sculptAt = null; U.hardModel = null;
  if (terrain) {
    setTerrain(null); delete model.renderBed; delete model.shownBedZ; delete model.bedTotal;
    delete model.canvasAspect; if (typeof windowResized === 'function') windowResized();
    const bb = document.getElementById('toggle-bed'); if (bb) bb.style.display = '';
    depoGrid.fill(0); deposited = [];
    buildSolidMask(); solidMaskDirty = true; restartFlow(false); initParticles(false); updateBedBuffer();
  }
  surfSyncControls(); surfNote('');
  undoReset();
}
// The water level, the slope, the discharge or the inflow changed: the same ground, read again.
function surfRefresh() {
  const U = surfUI;
  if (!terrain) return;
  terrain.level = U.level; terrain.levelUp = U.levelUp == null ? U.level : U.levelUp; terrain.discharge = U.discharge || 0; terrain.manning = U.manning;
  terrain.erosion = U.erosion; terrain.grain = U.grain / 1000; terrain.morfac = U.morfac;
  if (terrain.free !== !!U.free) { terrain.free = !!U.free; terrain.eta = null; terrain.wet = null; }
  if (terrain.free) terrainFreeStart();          // a new level, slope or discharge: the surface starts again from the given one
  setTerrainInflow(U.inflow); setTerrainOpenings(U.openings);
  depthDirty = true; solidMaskDirty = true; buildSolidMask(); if (mac) mac.built = false; U.bedSig = '';
  updateBedBuffer();
}
// The bed as the page draws it: the terrain, water by depth and land by height, with the deposit over it.
function surfRenderBed(g) {
  const U = surfUI, T = terrain;
  if (!T) return;
  const grid = (U.fine && U.fine.z.length === NX * NY * SURF_FINE * SURF_FINE) ? U.fine : { z: T.z, nx: NX, ny: NY };
  const drawn = !!(T.free && T.eta && T.wet && U.showSurface !== false);          // a worked-out surface is drawn, and followed as it moves
  const sig = [grid.nx, T.level, T.levelUp, T.dz ? bedStats.time : 0, T.freeNo, drawn ? U.etaDraw : -1, T.sculptNo || 0, T.hardNo || 0].join();
  if (!U.bedCanvas) U.bedCanvas = document.createElement('canvas');
  if (sig !== U.bedSig) {
    U.bedCanvas.width = grid.nx; U.bedCanvas.height = grid.ny;
    const c = U.bedCanvas.getContext && U.bedCanvas.getContext('2d');
    if (c && c.createImageData) {
      const im = c.createImageData(grid.nx, grid.ny), per = grid.nx / NX, rg = surfRange(grid.z);      // the range of the ground as imported
      const cellOf = (q) => Math.floor((q % grid.nx) / per) + NX * Math.floor(Math.floor(q / grid.nx) / per);
      // the sculpting on the picture's own grid (the picture is finer than the flow cells: between their centres)
      let sc = null;
      if (T.sculpt && grid.z !== T.z) {
        sc = (U.sculptFine && U.sculptFine.length === grid.z.length) ? U.sculptFine : (U.sculptFine = new Float32Array(grid.z.length));
        for (let b = 0; b < grid.ny; b++) { const fy = Math.min(NY - 1, Math.max(0, (b + 0.5) / per - 0.5)), j = Math.min(NY - 2, Math.floor(fy)), ty = fy - j;
          for (let a = 0; a < grid.nx; a++) { const fx = Math.min(NX - 1, Math.max(0, (a + 0.5) / per - 0.5)), i = Math.min(NX - 2, Math.floor(fx)), tx = fx - i, k = i + NX * j;
            sc[a + grid.nx * b] = (T.sculpt[k] * (1 - tx) + T.sculpt[k + 1] * tx) * (1 - ty) + (T.sculpt[k + NX] * (1 - tx) + T.sculpt[k + NX + 1] * tx) * ty; } }
      }
      for (let q = 0; q < grid.z.length; q++) {
        const ci = Math.floor((q % grid.nx) / per), cj = Math.floor(Math.floor(q / grid.nx) / per), d = (T.dz ? T.dz[ci + NX * cj] : 0);
        surfColour(grid.z[q] + d + (sc ? sc[q] : 0), rg[0], rg[1], im.data, q * 4);
        // where the bed has moved: cut ground toward red, built ground toward pale yellow, by how far (full at half a metre)
        if (d < -0.02 || d > 0.02) { const t = Math.min(0.7, Math.abs(d) / 0.5), k4 = q * 4, to = d < 0 ? [215, 70, 60] : [255, 232, 140];
          for (let b = 0; b < 3; b++) im.data[k4 + b] += (to[b] - im.data[k4 + b]) * t; }
        // where it was sculpted: filled ground toward green, cut ground toward violet, more faintly (full at a metre)
        const sv = sc ? sc[q] : (T.sculpt ? T.sculpt[ci + NX * cj] : 0);
        if (sv < -0.02 || sv > 0.02) { const t = Math.min(0.45, 0.15 + Math.abs(sv) * 0.3), k4 = q * 4, to = sv < 0 ? [150, 120, 205] : [140, 205, 150];
          for (let b = 0; b < 3; b++) im.data[k4 + b] += (to[b] - im.data[k4 + b]) * t; }
        // hard ground: a fine dark hatch, over whatever else the ground shows
        if (T.hard && T.hard[ci + NX * cj] && ((q % grid.nx) + Math.floor(q / grid.nx)) % 3 === 0) { const k4 = q * 4; for (let b = 0; b < 3; b++) im.data[k4 + b] *= 0.5; }
      }
      // the water's edge, as a line: the ground as it is now against the water surface over it
      surfShore(im.data, grid.nx, grid.ny, (q) => { const cq = cellOf(q); return grid.z[q] + (sc ? sc[q] : 0) + (T.dz ? T.dz[cq] : 0) < terrainLevelAt(cq % NX + 1, Math.floor(cq / NX) + 1); });
      c.putImageData(im, 0, 0);
    }
    U.bedSig = sig;
  }
  const ctx = g.drawingContext;
  if (ctx && ctx.drawImage) {
    ctx.save(); ctx.imageSmoothingEnabled = true; ctx.globalAlpha = 0.85;
    ctx.drawImage(U.bedCanvas, cellW, cellH, NX * cellW, NY * cellH);                 // flow cell (i, j) spans i cellW to (i + 1) cellW
    // the mesh as it was modelled, over the height map
    const wire = surfWireCanvas('site', U.shownWin, NX * cellW, NY * cellH);       // the window the site was cut with
    if (wire) { ctx.globalAlpha = 1; ctx.drawImage(wire, cellW, cellH, NX * cellW, NY * cellH); }
    ctx.restore();
    // a worked-out water surface: thin lines of equal height on the water, close together where it falls
    // fast, each marked once with its height above the outflow level. A blue the ground's slate does not have.
    U.etaStep = 0; U.etaTop = 0;
    if (drawn && ctx.beginPath) {
      // (the range without its extremes, as for the ground: a few cells at a shore stand apart from the rest)
      const eta = T.eta, wet = T.wet, vs = [];
      for (let q = 0; q < eta.length; q++) if (wet[q]) vs.push(eta[q]);
      vs.sort((a, b) => a - b);
      const lo = vs.length ? vs[Math.floor(vs.length * 0.01)] : 0, hi = vs.length ? vs[Math.floor(vs.length * 0.99)] : 0;
      if (hi > lo) {
        if (!U.etaRel || U.etaRel.length !== eta.length) U.etaRel = new Float32Array(eta.length);
        for (let q = 0; q < eta.length; q++) U.etaRel[q] = eta[q] - T.level;
        U.etaStep = U.etaStepNow = surfContourStep(hi - lo, U.etaStepNow); U.etaTop = hi - T.level;
        const lines = surfContourLines(U.etaRel, wet, NX, NY, U.etaStep), X = (x) => (x + 1.5) * cellW, Y = (y) => (y + 1.5) * cellH;
        ctx.save(); ctx.strokeStyle = 'rgba(24, 92, 156, 0.85)'; ctx.fillStyle = 'rgba(16, 72, 130, 1)'; ctx.lineWidth = 1.2; ctx.font = 'bold 10px monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        const marks = [];
        for (const ln of lines) {
          const s = ln.seg; ctx.beginPath();
          for (let k = 0; k < s.length; k += 4) { ctx.moveTo(X(s[k]), Y(s[k + 1])); ctx.lineTo(X(s[k + 2]), Y(s[k + 3])); }
          ctx.stroke();
          if (s.length >= 40 && ctx.fillText) {          // (a line of a few cells is not marked)
            const k = 4 * Math.floor(s.length / 8), v = ln.level, t = (v > 0 ? '+' : '') + (U.etaStep < 0.01 ? (v * 1000).toFixed(0) + ' mm' : (v * 100).toFixed(0) + ' cm');
            const mx = X(0.5 * (s[k] + s[k + 2])), my = Y(0.5 * (s[k + 1] + s[k + 3])) - 7;
            if (!marks.some(m => Math.abs(m[0] - mx) < 48 && Math.abs(m[1] - my) < 13)) { marks.push([mx, my]); ctx.fillText(t, mx, my); }          // (not one mark over another)
          }
        }
        ctx.restore();
      }
    }
  }
  g.noStroke();
  const step = 8;
  for (let py = 0; py < height; py += step) for (let px = 0; px < width; px += step) {
    const ci = Math.min(NX, Math.max(1, Math.floor((px + step / 2) / cellW))), cj = Math.min(NY, Math.max(1, Math.floor((py + step / 2) / cellH)));
    if (solid[IX(ci, cj)]) continue;                                                // no deposit drawn on dry ground
    const d = depoZ(px + step / 2, py + step / 2); if (d <= 0.5) continue;
    g.fill(255, 190, 90, 50 + Math.min(1, d / 40) * 170); g.rect(px, py, step, step);
  }
}
// the controls show what the terrain has
function surfSyncControls() {
  const U = surfUI, has = !!(U.mesh || terrain), set = (id, v) => { const el = document.getElementById(id); if (el && document.activeElement !== el) el.value = v; };
  const show = (id, on) => { const el = document.getElementById(id); if (el && el.style) el.style.display = on ? '' : 'none'; };
  show('surf-panel', has); show('surf-remove', has); show('surf-place', !!U.mesh); show('surf-apply', !!U.mesh);
  const len = U.win ? U.win.length : (terrain ? terrain.cell * NX : 0);
  const mm = (v) => String(Math.round(v * 1000) / 1000);          // to the millimetre, so a level read back from the box is the level that was set
  set('surf-length', len ? len.toFixed(1) : ''); set('surf-level', mm(U.level)); set('surf-level-up', U.levelUp == null ? '' : mm(U.levelUp));
  set('surf-q', U.discharge ? String(U.discharge) : ''); set('surf-n', String(U.manning)); set('surf-grain', String(U.grain)); set('surf-morfac', String(U.morfac));
  const fb = document.getElementById('surf-free'); if (fb) { fb.className = U.free ? 'tg-on' : 'tg-off'; fb.textContent = U.free ? 'water surface: worked out' : 'water surface: given'; }
  for (const [id, m] of [['surf-sculpt-raise', 1], ['surf-sculpt-lower', 2], ['surf-sculpt-smooth', 3], ['surf-hard', 4]]) { const b = document.getElementById(id); if (b) b.className = sculptMode === m ? 'tg-on' : 'tg-off'; }
  const eb = document.getElementById('surf-erosion'); if (eb) { eb.className = U.erosion ? 'tg-on' : 'tg-off'; eb.textContent = U.erosion ? 'erosion on' : 'erosion off'; } surfRenderOpenings();
  const ln = document.getElementById('surf-length'); if (ln) ln.disabled = !U.mesh;
}
function surfHud() {
  const U = surfUI;
  surfSculptFrame();
  if (terrain && typeof bedMode !== 'undefined' && bedMode) toggleBedMode();      // M opens the bed editor: not on a terrain
  if (terrain && terrain.erosion && terrain.dz && !U.placing && U.frame % 30 === 15) updateBedBuffer();     // the bed's picture follows the bed
  // a worked-out water surface moves without the bed: its lines and the water's edge are drawn again as it does
  else if (terrain && terrain.free && terrain.eta && !U.placing && U.frame % 45 === 20 && !(typeof paused !== 'undefined' && paused)) { U.etaDraw = (U.etaDraw || 0) + 1; updateBedBuffer(); }
  if (!terrain || U.placing || (U.frame++ % 20)) return;
  const st = terrainStats(); if (!st) return;
  const sp = terrainDischarge() > 0 ? `${st.discharge.toFixed(0)} m3/s in through ${st.inflowWidth.toFixed(0)} m at ${st.inflowSpeed.toFixed(2)} m/s; mean ${st.meanSpeed.toFixed(2)}, fastest ${st.maxSpeed.toFixed(2)} m/s` : `inflow ${st.inflowWidth.toFixed(0)} m wide; set a discharge to read speeds in m/s`;
  let bedLine = '';
  if (terrain.erosion) {
    const hrs = bedStats.time / 3600, tm = hrs >= 48 ? (hrs / 24).toFixed(1) + ' days' : hrs.toFixed(1) + ' h';
    bedLine = terrainDischarge() > 0 ? ` · bed after ${tm} (running ${bedStats.factor.toFixed(0)} times faster than the water): cut ${(-bedStats.min).toFixed(2)} m at most, built ${bedStats.max.toFixed(2)} m, ${bedStats.eroded.toFixed(0)} m3 of sand moved`
                                     : ' · erosion needs a discharge';
  }
  const wireLine = surfWireNote('site');
  const mm = (v) => (v < 0.01 ? (v * 1000).toFixed(0) + ' mm' : (v * 100).toFixed(0) + ' cm');
  const freeLine = U.etaStep > 0 ? ` · water surface up to ${mm(U.etaTop)} above the outflow level, a line every ${mm(U.etaStep)}` : '';
  const weirLine = terrain.weirQ > 0.05 ? ` · ${terrain.weirQ.toFixed(terrain.weirQ < 10 ? 1 : 0)} m3/s over walls` : '';
  const m3 = (v) => v.toFixed(v < 10 ? 1 : 0);
  const sculptLine = terrain.sculpt && (terrain.sculptCut > 0.05 || terrain.sculptFill > 0.05) ? ` · sculpted: ${m3(terrain.sculptCut)} m3 cut, ${m3(terrain.sculptFill)} m3 filled` : '';
  const hardLine = terrain.hard && terrain.hardArea > 0 ? ` · ${terrain.hardArea.toFixed(0)} m2 of hard ground` : '';
  surfNote(`cells ${terrain.cell.toFixed(2)} m · ${(100 * st.wetShare).toFixed(0)}% under water, deepest ${st.deepest.toFixed(2)} m · ${sp}${freeLine}${weirLine}${sculptLine}${hardLine}${bedLine}${wireLine ? ' · ' + wireLine : ''}`);
}
// The sculpting brush on the page. While the pointer is held on the site the brush works every frame, at
// sculptRate metres a second under its middle (shift turns raise into lower and back), so a slow hand cuts
// deeper than a quick one. The river is told a few times a second, more seldom on a finer grid, where a
// new matrix is dear, and once more when the pointer lets go.
function surfSculptOn() { return !!(sculptMode && terrain && !surfUI.placing); }
function surfSculptFrame() {
  const U = surfUI;
  if (!U.sculptAt) return;
  const held = typeof mouseIsPressed !== 'undefined' && mouseIsPressed && surfSculptOn();
  U.sculptFrames = (U.sculptFrames || 0) + 1;
  if (held) {
    const dt = Math.min(0.1, (typeof deltaTime === 'number' && deltaTime > 0 ? deltaTime : 16.7) / 1000);
    let mode = sculptMode; if (U.sculptAt[2] && mode < 3) mode = 3 - mode;
    if (mode === 4) { if (terrainHardPaint(U.sculptAt[0], U.sculptAt[1], fricRadius, !U.sculptAt[2])) U.hardDirty = true; }
    else if (terrainSculpt(U.sculptAt[0], U.sculptAt[1], fricRadius, mode, mode === 3 ? Math.min(1, 8 * sculptRate * dt) : sculptRate * dt)) U.sculptDirty = true;
  } else U.sculptAt = null;
  if (U.sculptDirty && (!held || U.sculptFrames % (GRID_K > 1 ? 10 : 3) === 0)) {
    U.sculptDirty = false; terrainSculptChanged(); buildSolidMask(); updateBedBuffer();
  }
  if (U.hardDirty && (!held || U.sculptFrames % 3 === 0)) { U.hardDirty = false; terrainHardChanged(); updateBedBuffer(); }
}
function surfSculptPointer(phase, x, y, event) {
  if (!(x >= 0 && x <= width && y >= 0 && y <= height)) return phase === 'drag';
  surfUI.sculptAt = [x, y, !!(event && event.shiftKey)];
  return true;
}
function surfSculptDraw() {
  if (typeof wmX === 'undefined' || !(wmX >= 0 && wmX <= width && wmY >= 0 && wmY <= height)) return;
  const g = drawingContext, m = fricRadius / cellW * terrain.cell;
  g.save(); g.strokeStyle = 'rgba(255,255,255,0.8)'; g.lineWidth = 1; g.beginPath(); g.arc(wmX, wmY, fricRadius, 0, 2 * Math.PI); g.stroke();
  if (g.fillText) { g.fillStyle = 'rgba(255,255,255,0.85)'; g.font = '10px monospace'; g.textAlign = 'center'; g.fillText(`${['', 'raise', 'lower', 'smooth', 'hard ground'][sculptMode]} · ${(2 * m).toFixed(m < 5 ? 1 : 0)} m across`, wmX, wmY - fricRadius - 5); }
  g.restore();
}
function surfSculptMode(m) {
  sculptMode = (m === sculptMode) ? 0 : m;
  if (sculptMode && fricMode) { fricMode = 0; riverUpdateToggles(); }
  surfSyncControls();
}
// the scene keeps the terrain (heights in millimetres, null where there is no ground)
function surfState() {
  if (!terrain) return null;
  const U = surfUI;
  return { name: U.name, cell: terrain.cell, level: U.level, levelUp: U.levelUp, discharge: U.discharge, inflow: U.inflow, manning: U.manning, openings: U.openings,
           free: U.free, erosion: U.erosion, grain: U.grain, morfac: U.morfac, dz: terrain.dz ? Array.from(terrain.dz, v => Math.round(v * 1000)) : null,
           sculpt: terrain.sculpt ? Array.from(terrain.sculpt, v => Math.round(v * 1000)) : null,
           hard: terrain.hard ? Array.from(terrain.hard).join('') : null,          // a 0 or a 1 for every cell
           nx: NX, ny: NY, z: Array.from(terrain.z0 || terrain.z, v => (v === v ? Math.round(v * 1000) : null)) };
}
// The site for an OpenFOAM case (the bridge's bake): as it is saved, and under a worked-out surface that
// surface too (millimetres, null where a cell is dry). The case is then drawn in depth under it (bridge/case_generator.js).
function surfExportState() {
  const t = surfState(); if (!t) return null;
  const T = terrain;
  delete t.hard;          // a case has no bed that moves
  if (T.sculpt) { t.z = Array.from(T.z, v => (v === v ? Math.round(v * 1000) : null)); delete t.sculpt; }      // a case has one ground: the sculpted one
  if (T.free && T.eta && T.wet && terrainFreeOn()) t.surface = Array.from(T.eta, (v, q) => (T.wet[q] ? Math.round(v * 1000) : null));
  return t;
}
function surfRestore(t) {
  // a site saved on another grid brings its grid with it
  if (t && t.nx !== NX && typeof setFlowGrid === 'function') { const k = (t.nx + 2) / 162; if (FLOW_GRIDS.includes(k) && t.ny === 92 * k - 2) { riverGridQuiet = true; setFlowGrid(k); riverGridQuiet = false; } }
  if (!t || !Array.isArray(t.z) || t.nx !== NX || t.ny !== NY || t.z.length !== NX * NY) return false;
  const U = surfUI;
  U.mesh = null; U.win = null; U.shownWin = null; U.wires = null; U.fine = null; U.ov = null; U.placing = false;
  U.name = t.name || 'surface'; U.level = +t.level || 0; U.levelUp = t.levelUp == null ? null : +t.levelUp; U.discharge = +t.discharge || 0;
  U.inflow = Array.isArray(t.inflow) ? [+t.inflow[0], +t.inflow[1]] : null;
  U.manning = t.manning == null ? TERRAIN_MANNING : Math.max(0, +t.manning);
  U.openings = Array.isArray(t.openings) && t.openings.length ? t.openings.map(o => ({ edge: o.edge, a: o.a == null ? null : +o.a, b: o.b == null ? null : +o.b, kind: o.kind === 'out' ? 'out' : 'in', q: +o.q || 0 })) : null;
  U.byHand = !!U.openings;
  U.free = !!t.free; U.erosion = !!t.erosion; U.grain = +t.grain > 0 ? +t.grain : 0.5; U.morfac = +t.morfac > 0 ? +t.morfac : 200;
  U.dzRestore = Array.isArray(t.dz) && t.dz.length === NX * NY ? Float32Array.from(t.dz, v => v / 1000) : null;
  U.hardModel = null; U.hardRestore = typeof t.hard === 'string' && t.hard.length === NX * NY ? Uint8Array.from(t.hard, ch => (ch === '1' ? 1 : 0)) : null;
  U.sculptRestore = Array.isArray(t.sculpt) && t.sculpt.length === NX * NY ? Float32Array.from(t.sculpt, v => v / 1000) : null;
  surfStart(Float32Array.from(t.z, v => (v == null ? NaN : v / 1000)), +t.cell);
  return true;
}

// ─────────────────────────────────────────────
// CONTROLS
// ─────────────────────────────────────────────
function riverUpdateToggles() {
  let fricBtn = document.getElementById('toggle-fric');
  fricBtn.className = fricMode ? 'tg-on' : 'tg-off';
  fricBtn.textContent = fricMode === 1 ? 'fric+' : (fricMode === 2 ? 'fric-' : 'fric');
}

registerModel({
  id: 'river',

  // The bed editor's range, and what a bed unit is: 160 units of drawn relief are 0.5 m in a
  // 2.0 m channel, as in the OpenFOAM export (bridge/case_generator.js).
  bed: { zMin: 0, zMax: 160, scale: 0.5 / 160, unit: 'm' },

  // The river's steps in the interface's guide (see THE GUIDE in index.html).
  guide: [
    { id: 'river', after: 'welcome', title: 'The river', text:
      `<p>This model is a stretch of river seen from above. Water comes in at the left edge and leaves at the right, and the top and bottom edges hold it in like banks.</p>
       <p>Use it to ask what a change in the channel does downstream. A bar that forms below a bridge pier, a pool that scours where the flow is pinched, sediment that drops out in the slack water behind a planted island.</p>` },
    { id: 'river-objects', after: 'draw', target: guideCanvas, title: 'What an object does', text:
      `<p>Then watch. Sediment usually piles up in the slow water behind an object and gets scoured away beside it, where the water squeezes past.</p>
       <p>Select an object and a height slider comes up beside it. Put its top under the water and it becomes a sill or a sunken rock, and the river flows over it. Put it above the water and it is a wall.</p>
       <p>A wall across the whole river is a dam. The water backs up behind it until the pond reaches the top of the wall, and then the water spills over the top and carries sediment with it. The lowest part of the wall spills first. Sand settling in the pond raises the pond floor, so the pond fills and spills sooner.</p>` },
    { id: 'river-physics', after: 'thumb', target: guideSection('reset-physics', 'erosion-prob'), title: 'Physics', text:
      `<p>These change how the river behaves. <b>inflow</b> is how fast the water comes in. Faster water carries sediment farther and scours harder. <b>friction</b> is how rough the riverbed is. Rough ground slows the water near the bed, so more settles and less is lifted. The river still carries all of its water, but less of it runs over rough or shallow ground.</p>
       <p><b>settle thresh</b> is the speed below which a grain can settle, and <b>settle prob</b> is how likely it is to settle each moment once it is that slow. <b>erode thresh</b> is the speed above which the water can lift a deposit again, and <b>erode prob</b> is how likely that is. Together they decide where the ground builds and where it wears.</p>
       <p><b>zone μ</b> and <b>brush r</b> belong to the friction brush, which comes after the toggles. <b>reset</b> puts all of these back.</p>` },
    { id: 'river-surface', after: 'river-physics', target: '#surf-import', title: 'A site of your own', text:
      `<p><b>import surface</b> brings in a site of your own, a surface modeled in Rhino or Blender and saved as an OBJ file in meters. The file is read in your browser and is not uploaded. The whole model appears from above with a window on it. Drag the window onto the stretch you want, turn it with the round handle so the water runs in at the edge drawn bright with an arrow and out at the opposite edge, and set the <b>site length</b> in meters. The grid has the same number of cells whatever the size, so the smaller the site, the finer the detail the river can resolve.</p>
       <p><b>run on it</b> starts the river on that ground. The <b>water level</b>, in meters on the model's own heights, decides what is wet and what is dry. Set an <b>upstream level</b> higher than the water level and the water surface slopes, for a river that drops along its course. Give it a <b>discharge</b> in cubic meters per second and the line under the settings shows the speeds in meters per second. <b>roughness</b> is how much the bed holds the water back, as Manning's n. A rougher bed slows shallow water more than deep, so more of the river keeps to its channel. With <b>erosion</b> on and a discharge set, the water carries the ground itself. Fast water cuts the bed and the sand settles where the water slows, a bank falls in when the bed beside it is cut away, and the cut ground shows red and the built ground yellow. <b>grain size</b> sets how easily the bed moves and <b>bed speed-up</b> runs the bed faster than the water, since a real bed takes hours and days to change. <b>openings</b> lists where water comes in and where it leaves. Each has an edge of the site, a stretch of that edge in meters, and for an inflow its own discharge, so a tributary can join from the side. Layers in your model named inflow or outflow set these for you where they meet the window's edge, and a number at the end of an inflow's name is its discharge. Anything else in the model that stands on the ground, a pier, a groyne, a weir, comes in as an object you can move, turn and give another height, like the ones you draw here.</p>
       <p>The water surface starts as a flat or evenly sloping sheet. Click <b>water surface: given</b> and the river works out its own, so the water stands higher in front of an obstacle and falls past it. The site is saved with the scene in your browser, and <b>export case</b> writes the site at its real size.</p>
       <p><b>raise</b>, <b>lower</b> and <b>smooth</b> let you shape that ground by hand while the river runs. Click one and drag on the site. The ground rises or falls under the brush for as long as you hold it, and the water answers as you work. Hold shift to turn raise into lower. <b>smooth</b> eases the steps out of a bank or a bar. <b>sculpt</b> sets how fast the brush works, in meters a second at its center and less toward its edge. <b>brush r</b> in the physics section sets its size, and the ring on the site shows the brush with its width in meters. What you fill shows green and what you cut shows violet, and the line under the settings counts both in cubic meters. Your sculpting is kept apart from what the water cuts and builds. <b>reset bed</b> undoes the water's work and leaves yours, and <b>clear</b> takes your sculpting off and leaves the water's.</p>
       <p><b>hard ground</b> marks ground the water cannot cut, like rock, paving or a revetment. Click it and drag on the site, and hold shift to rub it off. Hard ground shows as a fine hatch. With erosion on, the bed scours beside it and not through it, and sand from upstream still crosses it. A layer in your model whose name starts with rock, hard, paving, stone, concrete, riprap or revetment comes in as hard ground.</p>` },
    { id: 'river-fric', after: 'toggles', target: '#toggle-fric', title: 'Painting roughness', text:
      `<p><b>fric</b> lets you paint rough ground onto the site, like a reed bed, a planted bank or a stretch of riprap. Click it once for <b>fric+</b> and drag on the site to paint roughness on. Click again for <b>fric-</b> to rub it off, and once more to stop painting.</p>
       <p>Water goes around rough ground, and what does cross it slows near the bed, so sediment settles there and the ground resists scour. In the physics section, <b>zone μ</b> sets how rough the paint is and <b>brush r</b> sets the size of the brush.</p>` },
  ],

  controls: {
    html: `
<div class="sect-label">physics <button class="reset-btn" id="reset-physics">reset</button></div>
<div class="ctrl-row"><label>inflow <span class="val" id="inflow-val">2.5</span></label><input type="range" id="inflow" min="0.5" max="5" value="2.5" step="0.1"></div>
<div class="ctrl-row"><label>friction <span class="val" id="friction-val">0.00</span></label><input type="range" id="friction" min="0" max="3" value="0" step="0.05"></div>
<div class="ctrl-row"><label>zone μ <span class="val" id="fric-paint-val">1.00</span></label><input type="range" id="fric-paint" min="0" max="3" value="1" step="0.05"></div>
<div class="ctrl-row"><label>brush r <span class="val" id="fric-radius-val">40</span></label><input type="range" id="fric-radius" min="10" max="160" value="40" step="5"></div>
<div class="ctrl-row"><label>settle thresh <span class="val" id="settle-thresh-val">0.20</span></label><input type="range" id="settle-thresh" min="0.05" max="0.8" value="0.20" step="0.01"></div>
<div class="ctrl-row"><label>settle prob <span class="val" id="settle-prob-val">0.012</span></label><input type="range" id="settle-prob" min="0.002" max="0.08" value="0.012" step="0.001"></div>
<div class="ctrl-row"><label>erode thresh <span class="val" id="erosion-thresh-val">1.00</span></label><input type="range" id="erosion-thresh" min="0.2" max="3.0" value="1.0" step="0.01"></div>
<div class="ctrl-row"><label>erode prob <span class="val" id="erosion-prob-val">0.02</span></label><input type="range" id="erosion-prob" min="0.005" max="0.1" value="0.02" step="0.005"></div>
<div class="ctrl-row"><label title="How many cells the water is worked out on. A finer grid shows more and runs slower.">grid</label><select id="grid-k" style="flex:1;min-width:0;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:2px;color:rgba(255,255,255,0.8);font:inherit;padding:2px 3px"><option value="auto">chosen for this machine</option><option value="1">160 by 90</option><option value="2">322 by 182, slower</option><option value="4">646 by 366, much slower</option></select></div>
<div id="grid-auto-now" style="font-size:9px;color:rgba(255,255,255,0.45);text-align:right;margin:-2px 0 3px"></div>
<div class="sect-label">surface <button class="reset-btn" id="surf-remove" style="display:none">remove</button></div>
<div class="ctrl-toggles"><button id="surf-import" title="A surface modelled in Rhino or Blender, as an OBJ file in metres">import surface (.obj)</button><input type="file" id="surf-file" accept=".obj" style="display:none"></div>
<div id="surf-panel" style="display:none">
<div class="ctrl-toggles" style="margin:4px 0"><button id="surf-place">place window</button><button id="surf-apply" class="tg-on">run on it</button></div>
<div class="ctrl-toggles" style="margin:4px 0"><button id="surf-sculpt-raise" class="tg-off" title="Drag on the site to raise the ground. Hold shift to lower.">raise</button><button id="surf-sculpt-lower" class="tg-off" title="Drag on the site to lower the ground. Hold shift to raise.">lower</button><button id="surf-sculpt-smooth" class="tg-off" title="Drag on the site to smooth the ground">smooth</button><button id="surf-sculpt-clear" title="Take all the sculpting off. What the water cut and built stays.">clear</button></div>
<div class="ctrl-row"><label title="How fast the brush raises or lowers the ground under its middle. Its size is brush r, above.">sculpt (m/s) <span class="val" id="surf-sculpt-rate-val">0.50</span></label><input type="range" id="surf-sculpt-rate" min="0.05" max="3" value="0.5" step="0.05"></div>
<div class="ctrl-row"><label>site length (m)</label><input type="number" id="surf-length" min="8" step="1" style="flex:1;min-width:0;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:2px;color:rgba(255,200,100,0.8);font:9px 'Courier New',monospace;padding:2px 4px"></div>
<div class="ctrl-row"><label>water level (m)</label><input type="number" id="surf-level" step="0.05" style="flex:1;min-width:0;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:2px;color:rgba(255,200,100,0.8);font:9px 'Courier New',monospace;padding:2px 4px"></div>
<div class="ctrl-row"><label>upstream level (m)</label><input type="number" id="surf-level-up" step="0.05" placeholder="same" style="flex:1;min-width:0;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:2px;color:rgba(255,200,100,0.8);font:9px 'Courier New',monospace;padding:2px 4px"></div>
<div class="ctrl-row"><label>discharge (m³/s)</label><input type="number" id="surf-q" min="0" step="1" placeholder="none" style="flex:1;min-width:0;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:2px;color:rgba(255,200,100,0.8);font:9px 'Courier New',monospace;padding:2px 4px"></div>
<div class="ctrl-row"><label>roughness (Manning n)</label><input type="number" id="surf-n" min="0" max="0.2" step="0.005" style="flex:1;min-width:0;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:2px;color:rgba(255,200,100,0.8);font:9px 'Courier New',monospace;padding:2px 4px"></div>
<div class="ctrl-toggles" style="margin:4px 0"><button id="surf-free" class="tg-off" title="Given: the water surface is the level you set. Worked out: the water finds its own surface from that level at the outflow, sloping down the reach and backing up above a narrows. Needs a discharge.">water surface: given</button></div>
<div class="ctrl-toggles" style="margin:4px 0"><button id="surf-erosion" class="tg-off" title="The ground is carried by the water. Needs a discharge.">erosion off</button><button id="surf-bed-reset" title="Undo what the water cut and built. Sculpting stays.">reset bed</button></div>
<div class="ctrl-toggles" style="margin:4px 0"><button id="surf-hard" class="tg-off" title="Drag on the site to mark ground the water cannot cut: rock, paving, a revetment. Hold shift to rub it off.">hard ground</button><button id="surf-hard-clear" title="Take all the hard ground off">clear hard</button></div>
<div class="ctrl-row"><label>grain size (mm)</label><input type="number" id="surf-grain" min="0.05" max="200" step="0.05" style="flex:1;min-width:0;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:2px;color:rgba(255,200,100,0.8);font:9px 'Courier New',monospace;padding:2px 4px"></div>
<div class="ctrl-row"><label>bed speed-up</label><input type="number" id="surf-morfac" min="1" max="5000" step="10" style="flex:1;min-width:0;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:2px;color:rgba(255,200,100,0.8);font:9px 'Courier New',monospace;padding:2px 4px"></div>
<div class="ctrl-row" style="margin-top:3px"><label>openings: in or out, edge, from, to (m), m³/s</label><button class="reset-btn" id="surf-open-add" title="add an opening">+</button></div>
<div id="surf-openings"></div>
<div id="surf-note" style="font-size:9px;color:rgba(255,255,255,0.45);line-height:1.5;margin:4px 0 2px"></div>
</div>
`,
    toggles: `<button id="toggle-fric" class="tg-off">fric</button>`,
    wire() {
      {
        const el = (id) => document.getElementById(id), on = (id, ev, fn) => { const e = el(id); if (e) e.addEventListener(ev, fn); };
        const num = (id) => { const e = el(id), v = e ? parseFloat(e.value) : NaN; return isFinite(v) ? v : null; };
        on('grid-k', 'change', function () { this.blur(); const want = this.value; if (want === 'auto') riverGridAuto(true); else { riverGridAuto(false); setFlowGrid(+want); this.value = String(GRID_K); } });
        // a person's page chooses its own grid from the start; a driven page (a test) stays on the grid it is given
        if (typeof navigator !== 'undefined' && navigator.webdriver === false && !(typeof process !== 'undefined' && process.versions && process.versions.node)) { riverGridAuto(true); riverGpuWant(true); bedWorkerWant(true); } else riverGridAuto(false);
        on('surf-import', 'click', function () { this.blur(); const f = el('surf-file'); if (f) { f.value = ''; f.click(); } });
        on('surf-file', 'change', function () {
          const file = this.files && this.files[0]; if (!file) return;
          surfNote('reading ' + file.name + ' ...');
          surfReadFile(file, (err, m) => {
            if (err) { surfNote('That file could not be read: ' + err.message); return; }
            try { if (surfUse(m, file.name)) { const ns = SURFACE.structures(m).length; surfNote(`${m.counts.triangles.toLocaleString()} triangles, read as ${m.up.toUpperCase()}-up${ns ? ', ' + ns + ' structure' + (ns > 1 ? 's' : '') + ' on the ground' : ''}. Place the window, set the water level, then run on it.`); } }
            catch (e) { surfNote('That file could not be read: ' + e.message); }
          });
        });
        on('surf-place', 'click', function () { this.blur(); surfPlace(!surfUI.placing); });
        on('surf-apply', 'click', function () { this.blur(); surfApply(); });
        on('surf-remove', 'click', function () { this.blur(); surfRemove(); });
        on('surf-length', 'change', () => { const v = num('surf-length'); if (v && surfUI.win) { surfSetLength(Math.max(8, v)); surfSyncControls(); } });
        on('surf-level', 'change', () => { const v = num('surf-level'); if (v !== null) { surfUI.level = v; surfRefresh(); } });
        on('surf-level-up', 'change', () => { surfUI.levelUp = num('surf-level-up'); surfRefresh(); });
        on('surf-q', 'change', () => { surfUI.discharge = Math.max(0, num('surf-q') || 0); surfRefresh(); });
        on('surf-free', 'click', function () { this.blur(); surfUI.free = !surfUI.free; surfRefresh(); surfSyncControls(); });
        on('surf-erosion', 'click', function () { this.blur(); surfUI.erosion = !surfUI.erosion; surfRefresh(); surfSyncControls(); });
        on('surf-sculpt-raise', 'click', function () { this.blur(); surfSculptMode(1); });
        on('surf-sculpt-lower', 'click', function () { this.blur(); surfSculptMode(2); });
        on('surf-sculpt-smooth', 'click', function () { this.blur(); surfSculptMode(3); });
        on('surf-sculpt-clear', 'click', function () { this.blur(); terrainSculptReset(); buildSolidMask(); updateBedBuffer(); });
        on('surf-hard', 'click', function () { this.blur(); surfSculptMode(4); });
        on('surf-hard-clear', 'click', function () { this.blur(); terrainHardSet(null); updateBedBuffer(); });
        on('surf-sculpt-rate', 'input', function () { sculptRate = parseFloat(this.value) || 0.5; const v = el('surf-sculpt-rate-val'); if (v) v.textContent = sculptRate.toFixed(2); });
        on('surf-bed-reset', 'click', function () { this.blur(); terrainBedReset(); buildSolidMask(); surfUI.bedSig = ''; updateBedBuffer(); });
        on('surf-grain', 'change', () => { const v = num('surf-grain'); surfUI.grain = v > 0 ? Math.max(0.05, Math.min(200, v)) : 0.5; surfRefresh(); surfSyncControls(); });
        on('surf-morfac', 'change', () => { const v = num('surf-morfac'); surfUI.morfac = v > 0 ? Math.max(1, Math.min(5000, v)) : 200; surfRefresh(); surfSyncControls(); });
        on('surf-n', 'change', () => { const v = num('surf-n'); surfUI.manning = v === null ? TERRAIN_MANNING : Math.max(0, Math.min(0.2, v)); surfRefresh(); surfSyncControls(); });
        on('surf-open-add', 'click', function () { this.blur(); surfEditOpening(-1, 'add'); });
        on('surf-openings', 'change', (ev) => { const t = ev.target, row = t && t.closest ? t.closest('[data-k]') : null; if (row && t.dataset && t.dataset.f) surfEditOpening(+row.dataset.k, t.dataset.f, t.value); });
        on('surf-openings', 'click', (ev) => { const t = ev.target, row = t && t.closest ? t.closest('[data-k]') : null; if (row && t.dataset && t.dataset.f === 'del') surfEditOpening(+row.dataset.k, 'del'); });
      }
      document.getElementById('inflow').addEventListener('input', function(){inflowVel=parseFloat(this.value);document.getElementById('inflow-val').textContent=inflowVel.toFixed(1);});
      document.getElementById('settle-thresh').addEventListener('input', function(){settleThresh=parseFloat(this.value);document.getElementById('settle-thresh-val').textContent=settleThresh.toFixed(2);});
      document.getElementById('settle-prob').addEventListener('input', function(){settleProb=parseFloat(this.value);document.getElementById('settle-prob-val').textContent=settleProb.toFixed(3);});
      document.getElementById('erosion-thresh').addEventListener('input', function(){erosionThresh=parseFloat(this.value);document.getElementById('erosion-thresh-val').textContent=erosionThresh.toFixed(2);});
      document.getElementById('erosion-prob').addEventListener('input', function(){erosionProb=parseFloat(this.value);document.getElementById('erosion-prob-val').textContent=erosionProb.toFixed(3);});
      document.getElementById('toggle-fric').addEventListener('click',function(){
        fricMode = (fricMode + 1) % 3;
        if (fricMode && sculptMode) { sculptMode = 0; surfSyncControls(); }
        if (fricMode) { ensureFricGrid(); redrawFricBuffer(); }
        this.blur();
        riverUpdateToggles();
      });
      document.getElementById('fric-paint').addEventListener('input', function(){fricPaint=parseFloat(this.value);document.getElementById('fric-paint-val').textContent=fricPaint.toFixed(2);});
      document.getElementById('fric-radius').addEventListener('input', function(){fricRadius=parseFloat(this.value);document.getElementById('fric-radius-val').textContent=fricRadius;});
      document.getElementById('friction').addEventListener('input', function(){friction=parseFloat(this.value);document.getElementById('friction-val').textContent=friction.toFixed(2);});
      document.getElementById('reset-physics').addEventListener('click',function(){
        // All of the physics sliders, as the guide says. friction, zone mu and brush r used to
        // be left as they were (2026-11-17 stress test).
        friction=0;fricPaint=1.0;fricRadius=40;fricDirty=true;
        document.getElementById('friction').value=0;document.getElementById('friction-val').textContent='0.00';
        document.getElementById('fric-paint').value=1;document.getElementById('fric-paint-val').textContent='1.00';
        document.getElementById('fric-radius').value=40;document.getElementById('fric-radius-val').textContent='40';
        inflowVel=2.5;settleThresh=0.20;erosionThresh=1.0;settleProb=0.012;erosionProb=0.02;
        document.getElementById('inflow').value=2.5;document.getElementById('inflow-val').textContent='2.5';
        document.getElementById('settle-thresh').value=0.20;document.getElementById('settle-thresh-val').textContent='0.20';
        document.getElementById('settle-prob').value=0.012;document.getElementById('settle-prob-val').textContent='0.012';
        document.getElementById('erosion-thresh').value=1.0;document.getElementById('erosion-thresh-val').textContent='1.00';
        document.getElementById('erosion-prob').value=0.02;document.getElementById('erosion-prob-val').textContent='0.02';
      });
    },
  },

  init() { macAlloc(); },

  step() {
    const t0 = (gridAuto && typeof performance !== 'undefined') ? performance.now() : 0;
    velocityStep();
    if (gridAuto && typeof performance !== 'undefined' && !riverGpu.wasGpu) riverGridWatch(performance.now() - t0);
  },

  // R, or the interface found the flow non-finite: start the solver from rest.
  restart() {
    if (!mac) return;
    mac.uF.fill(0); mac.vF.fill(0); mac.p.fill(0);
    mac.store = 0; mac.level = 0; mac.head = 0; mac.spilling = false;
  },

  // Flow cells an obstacle holds but water crosses: the crest of a spilling dam. The interface
  // lets grains through them and reads their speed. Null when nothing spills.
  get passable() { return terrain && terrain.passAny ? terrain.pass : (mac && mac.spilling ? mac.crest : null); },

  // Every object has a top, metres above the water, set with the slider beside the selected
  // object. Under the water it is a sill the river flows over; above it, a wall.
  objectHeight: {
    default: OBJECT_TOP_M, min: -1.9, max: 1.5, step: 0.05,
    label: (t) => Math.abs(t) < 0.005 ? 'level with the water' : (t > 0 ? `${t.toFixed(2)} m above the water` : `${(-t).toFixed(2)} m under the water`),
    note: (t) => t > 0 ? 'A wall. Across the whole river it makes a dam.' : 'Under the water. The river and its sand pass over it.',
  },
  isSolid(ob) { return obTop(ob) > 0; },
  // On an imported site the river has a scale; without one it has none to tell a spacing in.
  metresPerPx() { return terrain ? { x: terrain.cell / cellW, y: terrain.cell / cellH } : null; },

  // The drawn bed or the deposit changed: the flow depth has to be rebuilt.
  // (On a finer grid a rebuild of the solver's matrix is dear, and this is called every time the bed surface is
  // redrawn, as grains settle. There the depth is asked for again twice a second at most: what settles in half
  // a second does not change the flow. Everything else that changes the depth still does so at once.)
  bedChanged() { if (GRID_K > 1) depthSoon = true; else depthDirty = true; },
  // Dry ground of a terrain is solid to the flow and to the grains.
  solidCells(sol) {
    if (!terrain) return;
    // (under a worked-out surface the objects' tops are part of what floods and dries, and of the weirs)
    if (terrain.free && terrain.wet && terrainWalls()) { terrainFreeWet(); depthDirty = true; if (mac) mac.built = false; }
    for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) if (terrainDry(i, j)) sol[IX(i, j)] = 1;
  },


  // The canvas changed size. gridResized() is the bed grids being re-derived for it.
  resized() {
    depthDirty = true;
    if (fricBuffer) { let oldF = fricBuffer; fricBuffer = createGraphics(width,height); oldF.remove(); redrawFricBuffer(); }
    fricDirty = true;
  },
  // The painted friction stretches with the scene. (It used to stay at its old pixels, and its
  // picture was cleared and never redrawn, so it acted where it could not be seen.)
  gridResized(ogw, ogh) {
    if (fricGrid && fricGrid.length !== GW * GH) {
      if (ogw && ogh && fricGrid.length === ogw * ogh) { fricGrid = resampleBedGrid(fricGrid, ogw, ogh); fricDampGrid = new Float32Array(GW * GH); }
      else { fricGrid = null; fricDampGrid = null; }
      fricDirty = true;
    }
    redrawFricBuffer();
  },

  // Sediment rules, read by the interface's particle code every frame.
  rules: {
    get settleThresh() { return settleThresh; },
    get settleProb() { return terrain && terrain.erosion ? 0 : settleProb; },      // while the bed itself moves the grains only show the flow
    get erosionThresh() { return erosionThresh; },
    get erosionProb() { return terrain && terrain.erosion ? 0 : erosionProb; },
    minTravelX: MIN_TRAVEL_X, minAge: MIN_PARTICLE_AGE, maxAge: MAX_PARTICLE_AGE,
    bedSettleOnBed: BED_SETTLE_ON_BED,
    nearBed,
    spread,
    get spreadFrames() { return SPREAD_FRAMES; },
  },
  spawnParticle, respawnParticle,

  // The friction and sculpting brushes: whether one is in hand, and picking a drawing tool lays it down.
  brush(on) {
    if (on === false && (fricMode || sculptMode)) { fricMode = 0; sculptMode = 0; riverUpdateToggles(); surfSyncControls(); }
    return !!(fricMode || surfSculptOn());
  },
  // The friction brush takes the pointer while it is on.
  pointer(phase, x, y, event) {
    if (surfUI.placing) return surfPointer(phase, x, y);     // placing the site window on an imported surface
    if (surfSculptOn()) return surfSculptPointer(phase, x, y, event);
    if (!fricMode) return false;
    if (phase === 'drag' && !(x >= 0 && x <= width && y >= 0 && y <= height)) return false;
    paintFriction(x, y, event && event.shiftKey ? 2 : fricMode);
    return true;
  },
  drawUnderlay() { if (fricBuffer) image(fricBuffer, 0, 0); },
  updateToggles: riverUpdateToggles,

  // What the river does with the shared surface tool (surface_ui.js).
  surface: {
    used() { surfUI.levelUp = null; surfUI.inflow = null; surfUI.openings = null; surfUI.byHand = false; surfMarked(); },
    windowChanged() { surfMarked(); },
    lengthScaled(f) { if (surfUI.inflow) surfUI.inflow = surfUI.inflow.map(q => q * f);
      if (surfUI.openings && surfUI.byHand) for (const o of surfUI.openings) { if (o.a != null) o.a *= f; if (o.b != null) o.b *= f; } },
    openings() { return surfOpeningList(); },
    hint: 'water comes in at the blue edges and leaves at the amber',
    syncControls() { surfSyncControls(); },
  },
  drawOverlay() { if (surfUI.placing && surfUI.ov) surfDrawPlacing(); else if (terrain) { surfDrawOpenings(); if (surfSculptOn()) surfSculptDraw(); } },
  // On a terrain the 3D view and the elevation readouts show the terrain (surfStart sets this; removed with it).

  hud() { surfHud(); },
  key(k) { if (surfUI.placing && k === 'Enter') { surfApply(); return true; } return false; },
  // The terrain is saved with the scene and put back from it.
  viewState() { const t = surfState(), o = t ? { terrain: t } : {}; if (GRID_K !== 1) o.grid = GRID_K; o.gridAuto = gridAuto; return o; },
  applyViewState(v) {
    const k = v && FLOW_GRIDS.includes(v.grid) ? v.grid : 1;
    if (k !== GRID_K && !(v && v.terrain)) setFlowGrid(k);          // a site brings its own grid (surfRestore)
    if (v && v.terrain) surfRestore(v.terrain); else if (terrain) surfRemove();
    if (k !== GRID_K) setFlowGrid(k);
    if (v && typeof v.gridAuto === 'boolean') riverGridAuto(v.gridAuto);      // a scene from before the grid was a setting keeps the page's own choice
  },
  flowGridChanged: riverGridChanged,

  // What only the model knows about the scene.
  scene(st) {
    st.inflow = inflowVel;
    // A wall the water spills over (a weir under a worked-out surface) goes to a case as a sill as far under
    // the case's lid as the water stands over the wall: a case has a lid, and no weir.
    const T = terrain;
    if (T && T.weirs && T.weirs.length && T.eta && st.obstacles && st.obstacles.length === obstacles.length) {
      const owner = new Int32Array(SIZE).fill(-1); obstacles.forEach((ob, k) => { if (isObstacleActive(ob)) obstacleCells(ob, (c) => { owner[c] = k; }); });
      const heads = {};
      for (const L of T.weirs) { if (!(L.H > 0.02) || L.q === 0) continue; const k = owner[L.cells[L.cells.length >> 1]]; if (k >= 0) (heads[k] = heads[k] || []).push(L.H); }
      for (const k in heads) { const h = heads[k].sort((a, b) => a - b); st.obstacles[k].top = -Math.round(h[h.length >> 1] * 1000) / 1000; }
    }
  },
});
