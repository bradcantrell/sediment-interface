// site.js for the public Sediment Interface: the OpenFOAM case export.
//
// index.html is the shared interface and is the same file in every repo that uses it. This
// file is what this repo does with the drawn scene: it packs it into a runnable OpenFOAM
// case and downloads it as a ZIP, entirely in the browser. See SITE EXTENSION POINT in
// index.html for what a backend can provide.

// bridge/case_generator.js builds the case files. It is loaded here, not by index.html, so the
// shared interface carries no site-specific script tags.
(function () {
  if (typeof document.createElement !== 'function' || !document.head) return;
  const s = document.createElement('script');
  s.src = 'bridge/case_generator.js';
  document.head.appendChild(s);
})();

// The steps shown after an export. They are the same with or without a drawn bed: the bed
// travels as constant/triSurface/bed.stl and snappyHexMesh carves it along with the obstacles.
// This used to tell the user to run `python3 apply_bed.py` when a bed was exported. The case
// has never contained that file.
function exportRunHint(meta) {
  return 'run: sh Allrun (blockMesh → snappyHexMesh -overwrite → foamRun -solver incompressibleFluid)' +
         (meta && meta.hasBed ? ', the bed is carved from bed.stl' : '') +
         '. "open scene" reads scene.json or the ZIP back in.';
}

// What the case generator is given: the drawn scene, the deposit as the flow sees it (bed
// units on the deposit grid, the same numbers depoZ() reads), and the scene file that is
// packed beside the case as scene.json so the interface can open it again.
function exportCaseState() {
  const state = sceneState();
  // The case is the flow at this moment: the objects that are there now (with the timeline on,
  // the ones whose clip is playing). scene.json below keeps them all, with their clips.
  const on = obstacles.map(isObstacleActive);
  state.obstacles = state.obstacles.filter((o, i) => on[i]);
  if (depoGrid) state.deposit = { grid: Array.from(depoGrid), gw: GW, gh: GH, cell: DEPO_CELL };
  // On an imported surface the case is the site at its real size (the river's terrain, as it saves it).
  if (typeof surfState === 'function') { const t = surfState(); if (t) {
    // the ground as it is now: the imported heights with what the water has cut and built
    if (t.dz) { t.z = t.z.map((v, k) => (v == null ? null : v + t.dz[k])); t.dz = null; }
    state.terrain = t; } }
  state.sceneText = sceneFileText();
  return state;
}

async function exportToOpenFOAM() {
  const result = document.getElementById('export-result');
  const btn = document.getElementById('export-btn');
  if (typeof SedimentCaseGenerator === 'undefined') {
    result.innerHTML = '<span style="color:#f66">case_generator.js not loaded</span>';
    return;
  }
  try {
    btn.textContent = 'PACKING...';
    const state = exportCaseState();
    const { files, meta } = SedimentCaseGenerator.generateCase(state);
    const zipBytes = SedimentCaseGenerator.buildZip(files);
    const blob = new Blob([zipBytes], { type: 'application/zip' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'sediment-openfoam-case.zip';
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(url);
    const tm = meta.terrain;
    const what = meta.nObstacles + ' obstacle(s)' + (tm ? ' on the terrain, ' + meta.domainW.toFixed(0) + ' x ' + meta.domainH.toFixed(0) + ' m, inlet ' + tm.uIn.toFixed(2) + ' m/s' : (meta.hasBed ? ' + bed' : ''));
    const run = exportRunHint(meta) + (tm && tm.sloped ? ' The case is drawn in depth under the sloping surface (see its README).' : '');
    result.innerHTML = 'exported ' + what + ' → sediment-openfoam-case.zip<br><span style="color:#888">' + run + '</span>';
  } catch (e) {
    result.innerHTML = '<span style="color:#f66">export failed: ' + e.message + '</span>';
  }
  btn.textContent = '⬇ export case';
}

// THE OPENFOAM RESULT
// result.json from a run of the exported case (its make_result.py writes it), opened with "open scene" or from
// the desktop's Runs. The page has already opened the scene inside it (see RUN RESULTS in index.html), so
// the live flow runs on the same drawing. OpenFOAM's answer is a steady flow, depth-averaged onto the
// first grid (162 x 92 cells over the canvas); the live flow is averaged over time at the same cells
// (a running mean over about OF_TAU seconds), and the two are compared over the cells wet in both. On a
// site with a discharge both are in m/s (the live one through terrainSpeedScale()). Otherwise each is a
// share of its own inflow speed, since the case and the page need not share a speed scale.
const OF_TAU = 6;               // seconds of the live flow in its running mean
const OF_DIFF = 0.5;            // the difference map is full color at this share of the inflow (or m/s)
let ofResult = null;
let ofResultShown = true;

function ofOpenResult(res) {
  if (res.kind !== 'openfoam-result') throw new Error('that is not an OpenFOAM result');
  const g = res.grid, n = g && g.nx * g.ny;
  if (!n || !res.ux || res.ux.length !== n || res.uy.length !== n || res.wet.length !== n) throw new Error('its flow is not the size of its grid');
  ofResult = { res, gx: g.nx, gy: g.ny, live: null, mean: new Float64Array(2 * n), seen: 0, t: 0, stats: null, g: null, drawnAt: -1 };
  ofResultShown = true;
  paused = false;                   // the live flow is averaged while it runs
  if (typeof updateToggles === 'function') updateToggles();
  ofShowResultNote();
  return ofResult;
}

function ofReal() { return typeof terrain !== 'undefined' && !!terrain && typeof terrainDischarge === 'function' && terrainDischarge() > 0; }

// The live cell under the middle of result cell (i, j), or -1 in a wall.
function ofLiveCell(r, i, j) {
  const ii = Math.min(NX + 1, Math.max(0, Math.floor((i + 0.5) * width / r.gx / cellW)));
  const jj = Math.min(NY + 1, Math.max(0, Math.floor((j + 0.5) * height / r.gy / cellH)));
  const q = IX(ii, jj);
  return solid[q] ? -1 : q;
}

function ofUpdate() {
  const r = ofResult;
  if (!r || paused) return;
  const n = r.gx * r.gy;
  if (!r.live || r.live.grid !== NX) {                 // the grid has changed: map the cells again
    r.live = { grid: NX, q: new Int32Array(n) };
    for (let j = 0; j < r.gy; j++) for (let i = 0; i < r.gx; i++) r.live.q[j * r.gx + i] = ofLiveCell(r, i, j);
  }
  const a = r.seen === 0 ? 1 : Math.min(1, Math.max(DT, 1 / 60) / OF_TAU);
  for (let k = 0; k < n; k++) {
    const q = r.live.q[k]; if (q < 0) continue;
    r.mean[2 * k] += a * (u[q] - r.mean[2 * k]); r.mean[2 * k + 1] += a * (v[q] - r.mean[2 * k + 1]);
  }
  r.seen++; r.t += 1 / 60;
  if (frameCount - r.drawnAt >= 30) { r.stats = ofStats(); r.g = null; r.drawnAt = frameCount; ofShowResultNote(); }
}

function ofScales(r) {
  return ofReal() ? { live: terrainSpeedScale(), of: 1, unit: 'm/s' } : { live: 1 / Math.max(inflowVel, 1e-6), of: 1 / Math.max(r.res.inflow, 1e-6), unit: 'of inflow' };
}

function ofStats() {
  const r = ofResult, sc = ofScales(r), n = r.gx * r.gy;
  let m = 0, d2 = 0, db = 0, dv = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let j = 1; j < r.gy - 1; j++) for (let i = 1; i < r.gx - 1; i++) {
    const k = j * r.gx + i;
    if (!r.res.wet[k] || !r.live || r.live.q[k] < 0) continue;
    const lu = r.mean[2 * k] * sc.live, lv = r.mean[2 * k + 1] * sc.live, ou = r.res.ux[k] * sc.of, ov = r.res.uy[k] * sc.of;
    const ls = Math.hypot(lu, lv), os = Math.hypot(ou, ov), d = ls - os;
    m++; d2 += d * d; db += d; dv += (lu - ou) * (lu - ou) + (lv - ov) * (lv - ov);
    sa += ls; sb += os; saa += ls * ls; sbb += os * os; sab += ls * os;
  }
  if (!m) return { n: 0 };
  const va = saa / m - (sa / m) ** 2, vb = sbb / m - (sb / m) ** 2;
  return { n: m, unit: sc.unit, live: sa / m, of: sb / m, rms: Math.sqrt(d2 / m), bias: db / m, vec: Math.sqrt(dv / m),
           r: va > 1e-12 && vb > 1e-12 ? (sab / m - (sa / m) * (sb / m)) / Math.sqrt(va * vb) : NaN };
}

function ofShowResultNote() {
  const el = document.getElementById('of-result');
  if (!el) return;
  if (!ofResult) { el.style.display = 'none'; return; }
  el.style.display = '';
  const r = ofResult, s = r.stats, f = (x, d) => (Number.isFinite(x) ? x.toFixed(d) : 'n/a');
  const pct = s && s.unit !== 'm/s';
  const val = (x) => pct ? f(100 * x, 0) + '%' : f(x, 2) + ' m/s';
  document.getElementById('of-result-text').innerHTML =
    'OpenFOAM, ' + r.res.cells.toLocaleString() + ' cells, steady flow at iteration ' + r.res.time + ', depth-averaged. ' +
    'The live flow is averaged over the last ' + OF_TAU + ' s' + (r.t < OF_TAU ? ' (' + f(r.t, 0) + ' s so far)' : '') + '.<br>' +
    (s && s.n ? 'over ' + s.n + ' cells wet in both' + (pct ? ', as shares of each one\'s inflow speed' : '') + ': mean speed live ' + val(s.live) + ', OpenFOAM ' + val(s.of) +
      '<br>speed difference ' + val(s.rms) + ' rms, bias ' + val(s.bias) + ', vectors ' + val(s.vec) + ' rms, correlation ' + f(s.r, 2)
      : (paused ? 'Run the river (space) to average the live flow.' : 'averaging the live flow...'));
  document.getElementById('of-result-hide').textContent = ofResultShown ? 'hide maps' : 'show maps';
}

function ofSpeedColor(t) {                  // 0 to 1.5 of the inflow (or of 1.5 times the mean OpenFOAM speed)
  const x = Math.max(0, Math.min(1, t / 1.5));
  return [20 + 200 * x * x, 60 + 180 * x, 110 + 145 * Math.sqrt(x), 235];
}
function ofDiffColor(d) {                   // blue: live slower than OpenFOAM, orange: faster
  const t = Math.max(-1, Math.min(1, d / OF_DIFF)), a = Math.abs(t);
  return t < 0 ? [70 - 30 * a, 130 + 50 * a, 255, 60 + 195 * a] : [255, 160 - 60 * a, 50, 60 + 195 * a];
}

function ofDrawResult() {
  const r = ofResult;
  if (!r) return;
  ofUpdate();
  if (!ofResultShown) return;
  const sc = ofScales(r), ref = sc.unit === 'm/s' ? Math.max(1e-6, (r.stats && r.stats.of) || 1) : 1;
  if (!r.g) {
    const W = r.gx, H = r.gy, mk = (fn) => { const g = createGraphics(W, H); g.pixelDensity(1); g.loadPixels();
      for (let k = 0; k < W * H; k++) { const c = fn(k); if (c) g.pixels.set(c, 4 * k); } g.updatePixels(); return g; };
    const ok = (k) => r.res.wet[k] && r.live && r.live.q[k] >= 0;
    const os = (k) => Math.hypot(r.res.ux[k], r.res.uy[k]) * sc.of, ls = (k) => Math.hypot(r.mean[2 * k], r.mean[2 * k + 1]) * sc.live;
    r.g = [mk(k => r.res.wet[k] ? ofSpeedColor(os(k) / ref) : null), mk(k => ok(k) ? ofSpeedColor(ls(k) / ref) : null), mk(k => ok(k) ? ofDiffColor((ls(k) - os(k)) / ref) : null)];
  }
  const pw = Math.min(260, width / 4), ph = pw * height / width, pad = 14, y = 30;   // top left, clear of the key list and the guide
  push();
  noSmooth(); textFont('Courier New'); textSize(10);
  ['OpenFOAM, depth-averaged', 'live, time-averaged', 'live less OpenFOAM'].forEach((label, k) => {
    const x = pad + k * (pw + pad);
    noStroke(); fill(8, 10, 18, 225); rect(x - 4, y - 18, pw + 8, ph + 40, 3);
    image(r.g[k], x, y, pw, ph);
    noFill(); stroke(140, 200, 255, 90); rect(x, y, pw, ph);
    noStroke(); fill(200, 220, 255); textAlign(LEFT, BOTTOM); text(label, x, y - 4);
  });
  fill(160, 190, 230); textAlign(LEFT, TOP);
  text('speed, dark to light up to ' + (sc.unit === 'm/s' ? (1.5 * ref).toFixed(2) + ' m/s' : '1.5 x the inflow') + '. Difference full color at ±' +
       (sc.unit === 'm/s' ? (OF_DIFF * ref).toFixed(2) + ' m/s' : (100 * OF_DIFF).toFixed(0) + '% of the inflow') + ', blue where the live flow is slower.', pad, y + ph + 4);
  pop();
}

registerBackend({
  id: 'export',
  openResult(res) { ofOpenResult(res); },
  frame() { ofDrawResult(); },
  title: 'Sediment Interface',
  // This site's step in the interface's guide (see THE GUIDE in index.html).
  guide: [
    { id: 'export', target: ['#export-btn', '#export-result'], title: 'Export', text:
      `<p><b>EXPORT CASE</b> writes this scene as a case for OpenFOAM, a full engineering flow solver, and downloads it as a ZIP. Inside are the setup files, an Allrun script that runs the whole case, and scene.json, which is this scene.</p>
       <p>This is how a sketch here becomes a proper simulation. It was tested on OpenFOAM 14 from openfoam.org and on v2512 from openfoam.com, and it runs in both as it is. The <b>open scene</b> button at the top reads the ZIP back in, so the scene can always be recovered from the case.</p>
       <p>Once the OpenFOAM case has run, <b>python3 make_result.py</b> in the case folder writes result.json. Load that file with the <b>open scene</b> button and the scene comes back with three maps beside it. One shows the speed OpenFOAM found, averaged through the depth. One shows the live speed, averaged over a few seconds. The third shows the difference, and the numbers are in the sidebar. The <b>close</b> button puts them away.</p>` },
  ],
  mount(slot) {
    slot.innerHTML =
      '<div class="export-row"><button id="export-btn" class="export-btn">⬇ export case</button>' +
      '<div class="export-info">OpenFOAM · .zip</div></div>' +
      '<div id="export-result" class="site-result" style="margin-top:6px;"></div>' +
      '<div id="of-result" style="display:none;font-size:9px;color:rgba(200,225,255,0.85);line-height:1.5;margin-top:6px;">' +
      '<div class="sect-label">openfoam result</div><div id="of-result-text"></div>' +
      '<div class="ctrl-row2" style="margin-top:4px;"><button id="of-result-hide">hide maps</button><button id="of-result-close">close</button></div></div>';
    document.getElementById('export-btn').addEventListener('click', exportToOpenFOAM);
    document.getElementById('of-result-hide').addEventListener('click', function () { ofResultShown = !ofResultShown; ofShowResultNote(); });
    document.getElementById('of-result-close').addEventListener('click', function () { ofResult = null; ofShowResultNote(); });
    ofShowResultNote();
  },
});
