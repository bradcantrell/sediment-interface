// surface_ui.js: importing a surface onto the page (2026-12-12, moved here from the river's model.js so every
// model that runs on an imported surface uses the same tool).
//
// What is here is what any model needs: reading the file (surface.js, loaded when first needed), the whole model
// shown from above with the 16:9 site window on it, moving, turning and sizing the window, and the terrain the
// window gives: the ground's height at every flow cell. What a terrain MEANS is the model's: it keeps its own
// surfApply(), its controls and what it draws. The model says so with model.surface, all optional:
//   used()            a new file has been read: reset the model's own settings for a site
//   windowChanged()   the window was moved, turned or sized on the canvas
//   lengthScaled(f)   the window's length changed by the factor f
//   openings()        [{ edge: 'W' | 'E' | 'N' | 'S', a, b, kind: 'in' | 'out' }] to draw on the window's edges
//                     (metres along the edge; default: the whole left edge, in)
//   hint              the end of the placing view's help line (what the coloured edges are)
//   syncControls()    show the settings in the model's controls
// Loaded by index.html before model.js. It runs in the page's scope and uses the interface's own globals
// (NX, NY, width, height, paused, drawingContext).
const SURF_FINE = 3;                      // the display grid, and the cell average, sample each flow cell 3 x 3
const surfUI = { mesh: null, name: '', win: null, placing: false, wasPaused: true, grab: null,
                 ov: null, ovCanvas: null, ovLevel: NaN, fine: null, level: 0, frame: 0 };     // a model adds its own fields
function surfHook(name, arg) {
  const h = (typeof model !== 'undefined' && model && model.surface) ? model.surface[name] : null;
  return typeof h === 'function' ? h(arg) : undefined;
}
function surfNote(text) { const el = document.getElementById('surf-note'); if (el) el.textContent = text; }
function surfLoadLib(then) {
  if (typeof SURFACE !== 'undefined') return then();
  const sc = document.createElement('script'); sc.src = 'surface.js'; sc.onload = then; sc.onerror = () => surfNote('surface.js did not load');
  document.head.appendChild(sc);
}
// Read an OBJ file into a mesh: done(error, mesh). The file is read and parsed in a worker, so the page keeps
// running while a large model comes in (2.5 million triangles took 2.3 s on the page, 2026-12-10). The mesh's
// arrays are handed over, not copied. Where a worker cannot be had (a page opened from a file, an old browser)
// the file is read on the page as before.
function surfReadFile(file, done) {
  surfLoadLib(() => {
    const onPage = () => {
      const rd = new FileReader();
      rd.onload = () => { let m; try { m = SURFACE.parseOBJ(String(rd.result)); } catch (e) { return done(e); } done(null, m); };
      rd.onerror = () => done(new Error('the file could not be read'));
      rd.readAsText(file);
    };
    let w = null, url = null;
    try {
      const lib = new URL('surface.js', location.href).href;
      const src = 'importScripts(' + JSON.stringify(lib) + ');\n' +
        'onmessage = async (e) => { try { const m = SURFACE.parseOBJ(await e.data.text()); const tr = [];\n' +
        '  for (const g of m.groups) { if (g.tris && g.tris.byteLength) tr.push(g.tris.buffer); if (g.pts && g.pts.byteLength) tr.push(g.pts.buffer); if (g.edges && g.edges.byteLength) tr.push(g.edges.buffer); }\n' +
        '  postMessage({ m }, tr); } catch (err) { postMessage({ error: String((err && err.message) || err) }); } };';
      url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
      w = new Worker(url);
    } catch (e) { if (url) URL.revokeObjectURL(url); return onPage(); }
    const end = () => { w.terminate(); URL.revokeObjectURL(url); };
    w.onmessage = (e) => { end(); if (e.data && e.data.m) done(null, e.data.m); else done(new Error((e.data && e.data.error) || 'the file could not be read')); };
    w.onerror = (e) => { if (e && e.preventDefault) e.preventDefault(); end(); onPage(); };
    w.postMessage(file);
  });
}
// A mesh has been read: show it from above and start placing the window.
function surfUse(mesh, name) {
  if (!mesh.groups.length) { surfNote('No surface found in that file.'); return false; }
  surfUI.mesh = mesh; surfUI.name = name || 'surface';
  const b = mesh.bounds, fit = SURFACE.fitWindow(mesh);
  // start with the window inside the model: as long as fits its shorter side
  const L = Math.min(b.max[0] - b.min[0], (b.max[1] - b.min[1]) * 16 / 9);
  surfUI.win = { cx: fit.cx, cy: fit.cy, length: L, width: L * 9 / 16, rotation: 0 };
  // the whole model from above, for placing: up to 480 cells on its longer side
  const sx = b.max[0] - b.min[0], sy = b.max[1] - b.min[1], n = 480, pnx = sx >= sy ? n : Math.max(8, Math.round(n * sx / sy)), pny = sx >= sy ? Math.max(8, Math.round(n * sy / sx)) : n;
  surfUI.ov = SURFACE.heightGrid(mesh, { cx: fit.cx, cy: fit.cy, length: sx, width: sy, rotation: 0 }, pnx, pny);
  surfUI.ov.x0 = b.min[0]; surfUI.ov.y1 = b.max[1]; surfUI.ov.sx = sx; surfUI.ov.sy = sy;
  // a first water level: the median height, to be set by the user
  const hs = Array.from(surfUI.ov.z).filter(v => v === v).sort((p, q) => p - q);
  surfUI.level = hs.length ? Math.round(hs[hs.length >> 1] * 100) / 100 : 0;
  surfHook('used');                                // the model's own settings for a new site
  surfUI.ovLevel = NaN; surfUI.fresh = true;       // a new site: the objects of the scene before it are cleared when it is first run
  surfPlace(true); surfHook('syncControls');
  return true;
}
function surfPlace(on) {
  if (on && !surfUI.mesh) return;
  if (on && !surfUI.placing) { surfUI.wasPaused = paused; paused = true; }
  if (!on && surfUI.placing) paused = surfUI.wasPaused;
  surfUI.placing = on; surfUI.grab = null;
}
// A height map in one colour range (Brad 2026-12-11): a slate that lightens with height, from the lowest
// ground shown to the highest, with nothing in it that says land or water. It stays in the background, light
// and little saturated, so the mesh drawn over it and the water moving over it are what is read. Where the
// water's edge lies is a thin line (surfShore), not a change of colour.
function surfColour(z, lo, hi, out, k) {
  if (!(z === z)) { out[k] = 26; out[k + 1] = 27; out[k + 2] = 34; out[k + 3] = 255; return; }
  let t = hi > lo ? (z - lo) / (hi - lo) : 0.5; t = t < 0 ? 0 : t > 1 ? 1 : t;
  t = t * t * (3 - 2 * t) * 0.35 + t * 0.65;                    // a little more contrast in the middle of the range
  // (the light end stops short of white: object outlines, wave crests and the fastest grains are drawn in white)
  out[k] = 88 + 114 * t; out[k + 1] = 98 + 108 * t; out[k + 2] = 112 + 100 * t; out[k + 3] = 255;
}
// The range of heights a grid shows, without its extremes (the lowest and highest half percent), so one deep
// hole or one tower does not flatten the rest.
function surfRange(z) {
  const v = []; const step = Math.max(1, Math.floor(z.length / 20000));
  for (let q = 0; q < z.length; q += step) if (z[q] === z[q]) v.push(z[q]);
  if (!v.length) return [0, 1];
  v.sort((a, b) => a - b);
  return [v[Math.floor(v.length * 0.005)], v[Math.min(v.length - 1, Math.floor(v.length * 0.995))]];
}
// The water's edge on an image of nx by ny pixels: a pixel under water with a dry neighbour is drawn darker.
// wet(q) says whether pixel q is under water.
function surfShore(data, nx, ny, wet) {
  const W = new Uint8Array(nx * ny);
  for (let q = 0; q < W.length; q++) W[q] = wet(q) ? 1 : 0;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const q = j * nx + i; if (!W[q]) continue;
    if ((i > 0 && !W[q - 1]) || (i < nx - 1 && !W[q + 1]) || (j > 0 && !W[q - nx]) || (j < ny - 1 && !W[q + nx])) {
      const k = q * 4; data[k] += (38 - data[k]) * 0.6; data[k + 1] += (52 - data[k + 1]) * 0.6; data[k + 2] += (72 - data[k + 2]) * 0.6;
    }
  }
}
// Lines of equal height over a grid of cells (the water surface where it is worked out): val[q] the height at
// the centre of cell q, has[q] whether the cell counts (is under water). Returns one entry a height, lowest
// first: { level, seg }, seg a flat list of x0, y0, x1, y1 in cells, measured from the centre of the first cell.
// Found square by square between four cell centres that all count (marching squares).
function surfContourLines(val, has, nx, ny, step) {
  const by = new Map();
  for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    const q = i + nx * j; if (!has[q] || !has[q + 1] || !has[q + nx] || !has[q + nx + 1]) continue;
    const a = val[q], b = val[q + 1], c = val[q + nx + 1], d = val[q + nx];          // round the square: NW, NE, SE, SW
    const lo = Math.min(a, b, c, d), hi = Math.max(a, b, c, d);
    for (let k = Math.floor(lo / step) + 1; k * step <= hi; k++) {
      const L = k * step, pts = [];
      const cross = (v0, v1, x0, y0, x1, y1) => { if ((v0 < L) !== (v1 < L)) { const t = (L - v0) / (v1 - v0); pts.push(x0 + t * (x1 - x0), y0 + t * (y1 - y0)); } };
      cross(a, b, i, j, i + 1, j); cross(b, c, i + 1, j, i + 1, j + 1); cross(c, d, i + 1, j + 1, i, j + 1); cross(d, a, i, j + 1, i, j);
      if (pts.length < 4) continue;
      let seg = by.get(k); if (!seg) by.set(k, seg = []);
      seg.push(pts[0], pts[1], pts[2], pts[3]); if (pts.length === 8) seg.push(pts[4], pts[5], pts[6], pts[7]);
    }
  }
  return Array.from(by.keys()).sort((x, y) => x - y).map(k => ({ level: k * step, seg: by.get(k) }));
}
// A round interval for about ten lines over a range of heights (1, 2 or 5 times a power of ten, 2 mm at least).
// The one in use is kept while it still gives 4 to 16 lines, so the lines do not jump as the surface settles.
function surfContourStep(range, now) {
  if (now > 0 && range / now >= 4 && range / now <= 16) return now;
  const raw = Math.max(range, 1e-6) / 10, p = Math.pow(10, Math.floor(Math.log10(raw))), m = raw / p;
  return Math.max(0.002, (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p);
}
function surfImage(canvas, grid, level) {
  canvas.width = grid.nx; canvas.height = grid.ny;
  const g = canvas.getContext('2d'), im = g.createImageData(grid.nx, grid.ny), r = surfRange(grid.z);
  for (let q = 0; q < grid.z.length; q++) surfColour(grid.z[q], r[0], r[1], im.data, q * 4);
  surfShore(im.data, grid.nx, grid.ny, (q) => grid.z[q] < level);
  g.putImageData(im, 0, 0);
}
// The imported mesh itself, as a wireframe over the height map: the edges of its faces inside a site window,
// drawn once into a canvas of w by h pixels and kept until the window, the size or the mesh changes. Fine
// meshes are drawn fainter. One whose faces are smaller than about two pixels is not drawn at all: its lines
// would cover the map. Returns the canvas, or null (no mesh in memory: a site restored from a saved scene
// has its heights, not its mesh).
const SURF_WIRE_MIN_PX = 2.2;
function surfWireCanvas(key, win, w, h) {
  const U = surfUI;
  if (!U.mesh || !win || typeof SURFACE === 'undefined' || !SURFACE.wireframe || typeof document === 'undefined') return null;
  if (!U.wires) U.wires = {};
  w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
  const sig = [win.cx, win.cy, win.length, win.width, win.rotation, w, h, U.name, U.mesh.counts.triangles].join();
  let W = U.wires[key];
  if (W && W.sig === sig) return W.shown ? W.canvas : null;
  W = U.wires[key] = { sig, canvas: (W && W.canvas) || document.createElement('canvas'), shown: false, n: 0, edgePx: 0, tooFine: false };
  const wf = SURFACE.wireframe(U.mesh, win), sx = w / win.length, sy = h / win.width;
  W.n = wf.n; W.edgePx = wf.meanLength * sx; W.edgeM = wf.meanLength; W.tooFine = wf.tooMany || (wf.n > 0 && W.edgePx < SURF_WIRE_MIN_PX);
  if (!wf.n || W.tooFine) return null;
  W.canvas.width = w; W.canvas.height = h;
  const c = W.canvas.getContext && W.canvas.getContext('2d');
  if (!c || !c.beginPath) return null;
  c.clearRect(0, 0, w, h);
  // an edge two faces share is drawn twice, so the strength is set for that
  c.strokeStyle = 'rgba(24,28,38,' + Math.max(0.07, Math.min(0.36, (W.edgePx - SURF_WIRE_MIN_PX) / 40 + 0.07)).toFixed(3) + ')';
  c.lineWidth = 1; c.lineCap = 'round';
  const S = wf.segs;
  for (let k = 0; k < wf.n; k += 4000) {
    c.beginPath();
    for (let q = k, e = Math.min(wf.n, k + 4000); q < e; q++) { c.moveTo(S[q * 4] * sx, S[q * 4 + 1] * sy); c.lineTo(S[q * 4 + 2] * sx, S[q * 4 + 3] * sy); }
    c.stroke();
  }
  W.shown = true;
  return W.canvas;
}
// A line for the note under the settings: what the wireframe shows, or why it does not.
function surfWireNote(key) {
  const W = surfUI.wires && surfUI.wires[key];
  if (!surfUI.mesh) return 'mesh not shown: open the model again to see it';
  if (!W || !W.n) return '';
  const m = W.edgeM >= 10 ? W.edgeM.toFixed(0) : W.edgeM >= 1 ? W.edgeM.toFixed(1) : W.edgeM.toFixed(2);
  return W.tooFine ? `mesh too fine to draw here (faces about ${m} m)` : `mesh faces about ${m} m`;
}
// model metres <-> canvas, in the placing view
function surfView() {
  const o = surfUI.ov, s = 0.92 * Math.min(width / o.sx, height / o.sy);
  return { s, ox: (width - o.sx * s) / 2, oy: (height - o.sy * s) / 2 };
}
function surfToCanvas(x, y) { const o = surfUI.ov, v = surfView(); return [v.ox + (x - o.x0) * v.s, v.oy + (o.y1 - y) * v.s]; }
function surfToModel(X, Y) { const o = surfUI.ov, v = surfView(); return [o.x0 + (X - v.ox) / v.s, o.y1 - (Y - v.oy) / v.s]; }
// the window's corners and handles, in model metres: [NW, NE, SE, SW] as the grid has them, and the turn handle
function surfCorners(w) {
  const c = Math.cos(w.rotation), sn = Math.sin(w.rotation), P = (u, v) => [w.cx + u * c - v * sn, w.cy + u * sn + v * c], L = w.length / 2, W = w.width / 2;
  return { nw: P(-L, W), ne: P(L, W), se: P(L, -W), sw: P(-L, -W), turn: P(L + 0.12 * w.length, 0), out: P(L, 0), inn: P(-L, 0) };
}
function surfDrawPlacing() {
  const U = surfUI, o = U.ov, g = drawingContext, v = surfView();
  if (!U.ovCanvas) U.ovCanvas = document.createElement('canvas');
  if (U.ovLevel !== U.level) { surfImage(U.ovCanvas, o, U.level); U.ovLevel = U.level; }
  g.save();
  g.fillStyle = 'rgb(8,8,16)'; g.fillRect(0, 0, width, height);
  g.imageSmoothingEnabled = true; g.drawImage(U.ovCanvas, v.ox, v.oy, o.sx * v.s, o.sy * v.s);
  // the whole model's mesh over it
  const wire = surfWireCanvas('placing', { cx: o.x0 + o.sx / 2, cy: o.y1 - o.sy / 2, length: o.sx, width: o.sy, rotation: 0 }, o.sx * v.s, o.sy * v.s);
  if (wire) g.drawImage(wire, v.ox, v.oy, o.sx * v.s, o.sy * v.s);
  const k = surfCorners(U.win), C = (p) => surfToCanvas(p[0], p[1]);
  const nw = C(k.nw), ne = C(k.ne), se = C(k.se), sw = C(k.sw), tn = C(k.turn), ot = C(k.out), inn = C(k.inn);
  g.lineJoin = 'round'; g.lineWidth = 1.5; g.strokeStyle = 'rgba(255,255,255,0.9)'; g.fillStyle = 'rgba(255,255,255,0.06)';
  g.beginPath(); g.moveTo(nw[0], nw[1]); g.lineTo(ne[0], ne[1]); g.lineTo(se[0], se[1]); g.lineTo(sw[0], sw[1]); g.closePath(); g.fill(); g.stroke();
  // the openings: an inflow bright blue with an arrow in, an outflow amber with an arrow out
  const cell = U.win.length / NX, lerp = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
  const ends = { W: [nw, sw, U.win.width], E: [ne, se, U.win.width], N: [nw, ne, U.win.length], S: [sw, se, U.win.length] };
  const ctr = [(nw[0] + se[0]) / 2, (nw[1] + se[1]) / 2];
  for (const o of (surfHook('openings') || [{ edge: 'W', a: null, b: null, kind: 'in' }])) {
    const [p0, p1, len] = ends[o.edge], a = o.a == null ? 0 : Math.max(0, Math.min(1, Math.min(o.a, o.b == null ? len : o.b) / len)), b = o.b == null ? 1 : Math.max(0, Math.min(1, Math.max(o.a == null ? 0 : o.a, o.b) / len));
    if (b <= a) continue;
    const ea = lerp(p0, p1, a), eb = lerp(p0, p1, b), mid = lerp(ea, eb, 0.5), col = o.kind === 'out' ? 'rgba(255,190,90,0.95)' : 'rgba(120,220,255,0.95)';
    g.lineWidth = 4; g.strokeStyle = col; g.beginPath(); g.moveTo(ea[0], ea[1]); g.lineTo(eb[0], eb[1]); g.stroke();
    // the arrow: across the edge, toward the middle of the window for an inflow, away from it for an outflow
    let nx2 = -(eb[1] - ea[1]), ny2 = eb[0] - ea[0]; const nl = Math.hypot(nx2, ny2) || 1; nx2 /= nl; ny2 /= nl;
    if ((ctr[0] - mid[0]) * nx2 + (ctr[1] - mid[1]) * ny2 < 0) { nx2 = -nx2; ny2 = -ny2; }
    const al = 26, t0 = o.kind === 'out' ? lerp(mid, [mid[0] + nx2, mid[1] + ny2], -6) : lerp(mid, [mid[0] + nx2, mid[1] + ny2], 6), dir = o.kind === 'out' ? -1 : 1;
    const t1 = [t0[0] + dir * nx2 * al, t0[1] + dir * ny2 * al];
    g.lineWidth = 2; g.beginPath(); g.moveTo(t0[0], t0[1]); g.lineTo(t1[0], t1[1]); g.stroke();
    g.fillStyle = col; g.beginPath(); g.moveTo(t1[0] + dir * nx2 * 8, t1[1] + dir * ny2 * 8); g.lineTo(t1[0] - ny2 * 5, t1[1] + nx2 * 5); g.lineTo(t1[0] + ny2 * 5, t1[1] - nx2 * 5); g.fill();
  }
  // handles: the turn handle on a stalk, the corners
  g.strokeStyle = 'rgba(255,255,255,0.7)'; g.lineWidth = 1; g.beginPath(); g.moveTo(ot[0], ot[1]); g.lineTo(tn[0], tn[1]); g.stroke();
  g.fillStyle = 'rgb(255,190,90)'; g.beginPath(); g.arc(tn[0], tn[1], 7, 0, 2 * Math.PI); g.fill();
  g.fillStyle = 'rgb(255,255,255)'; for (const q of [nw, ne, se, sw]) g.fillRect(q[0] - 4, q[1] - 4, 8, 8);
  g.font = "12px 'Courier New', monospace"; g.fillStyle = 'rgba(255,255,255,0.9)'; g.textBaseline = 'top';
  g.fillText(`${U.name}  ·  site ${U.win.length.toFixed(0)} x ${U.win.width.toFixed(0)} m  ·  cells ${cell.toFixed(2)} m  ·  water level ${U.level.toFixed(3)} m`, 14, 12);
  g.fillStyle = 'rgba(255,255,255,0.6)';
  g.fillText('drag inside the window to move it, the round handle to turn it, a corner to resize; ' + ((typeof model !== 'undefined' && model && model.surface && model.surface.hint) || 'water comes in at the blue edge'), 14, 30);
  g.restore();
}
function surfPointer(phase, X, Y) {
  const U = surfUI, w = U.win, k = surfCorners(w), d = (p) => { const q = surfToCanvas(p[0], p[1]); return Math.hypot(q[0] - X, q[1] - Y); };
  const [mx, my] = surfToModel(X, Y);
  if (phase === 'press') {
    U.grab = null;
    if (d(k.turn) < 14) U.grab = { kind: 'turn' };
    else if ([k.nw, k.ne, k.se, k.sw].some(p => d(p) < 12)) U.grab = { kind: 'size' };
    else {
      const c = Math.cos(w.rotation), sn = Math.sin(w.rotation), u = (mx - w.cx) * c + (my - w.cy) * sn, vv = -(mx - w.cx) * sn + (my - w.cy) * c;
      if (Math.abs(u) <= w.length / 2 && Math.abs(vv) <= w.width / 2) U.grab = { kind: 'move', dx: mx - w.cx, dy: my - w.cy };
    }
    return true;
  }
  if (!U.grab) return true;
  if (U.grab.kind === 'move') { w.cx = mx - U.grab.dx; w.cy = my - U.grab.dy; }
  else if (U.grab.kind === 'turn') w.rotation = Math.atan2(my - w.cy, mx - w.cx);
  else { const r = Math.hypot(mx - w.cx, my - w.cy), diag = Math.hypot(1, 9 / 16) / 2; surfSetLength(Math.max(8, r / diag)); }
  surfHook('windowChanged'); surfHook('syncControls');
  return true;
}
function surfSetLength(L) {
  const w = surfUI.win; if (!w || !(L > 0)) return;
  const f = L / w.length; w.length = L; w.width = L * 9 / 16;
  surfHook('lengthScaled', f);                         // what the model measures along the window's edges stretches with it
}
// The terrain from the ground inside the window: each flow cell the mean of its 3 x 3 samples (a creek
// narrower than a cell then reads as shallower ground rather than as scattered cells or nothing), dry
// where most of them have no ground. The fine grid is kept for drawing.
function surfCellGrid(fine) {
  const z = new Float32Array(NX * NY), F = SURF_FINE;
  for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) {
    let sum = 0, n = 0;
    for (let b = 0; b < F; b++) for (let a = 0; a < F; a++) { const q = fine.z[(i * F + a) + fine.nx * (j * F + b)]; if (q === q) { sum += q; n++; } }
    z[i + NX * j] = n * 2 > F * F ? sum / n : NaN;
  }
  return z;
}
