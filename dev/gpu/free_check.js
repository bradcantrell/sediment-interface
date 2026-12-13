// The free water surface (model.js, "A free water surface") with the flow step on the card, in a real browser
// with WebGPU.
//
//   node dev/gpu/free_check.js      (PLAYWRIGHT, CHROME and GPU_ARGS as for solve_check.js; GRID=4 for the finest)
//
// The ground is the harness's: a channel 2 m deep squeezed to a third of its width half way down, with a shelf
// 8 cm above the given level beside the upper reach. First one step from the same state on the CPU and on the
// card, which must give the same faces and the same surface, and sixty more each on its own with the depths
// held. Then the page as a person has it, the surface found on the CPU and found on the card: the same rise
// above the narrows, the same flooded shelf, the same discharge through every section.
const path = require('path'), fs = require('fs'), http = require('http');
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core');
const ROOT = path.resolve(__dirname, '..', '..');
let fails = 0;
const check = (ok, name, detail) => { console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : '')); if (!ok) fails++; };
(async () => {
  const srv = http.createServer((q, r) => { const u = q.url.split('?')[0], f = path.join(ROOT, u === '/' ? 'index.html' : u);
    fs.readFile(f, (e, d) => { if (e) { r.writeHead(404); r.end(); } else { r.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' }); r.end(d); } }); });
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  const args = ['--no-sandbox', '--headless=new', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist'].concat((process.env.GPU_ARGS || '--enable-features=Vulkan --use-webgpu-adapter=swiftshader').split(' '));
  const b = await chromium.launch({ executablePath: process.env.CHROME || '/opt/google/chrome/chrome', args });
  const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
  const errs = []; p.on('pageerror', e => errs.push(String(e))); p.on('console', m => { if (m.type() === 'warning' && /graphics card/.test(m.text())) errs.push(m.text()); });
  await p.goto('http://127.0.0.1:' + srv.address().port + '/'); await p.waitForTimeout(3000);
  await p.addScriptTag({ url: 'flow_gpu.js' });
  const K = +(process.env.GRID || 2), Q = 400, STEPS = +(process.env.STEPS || 1500);
  // the site, on the grid as it is now; free: the surface worked out
  const site = (free) => p.evaluate(({ K, Q, free }) => {
    paused = true; riverGridAuto(false); noiseSeed(3); simTime = 0; obstacles = []; friction = 0; fricDirty = true; inflowVel = 2.5;
    if (terrain) { setTerrain(null); buildSolidMask(); }
    setFlowGrid(1); setFlowGrid(K);
    const z = new Float32Array(NX * NY), s = NX / 160;
    for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) { const half = Math.abs(i - NX / 2) < 6 * s ? 12 * s : 35 * s, off = Math.abs(j - NY / 2 + 0.5);
      z[i + NX * j] = off < half ? -2 : (i < NX / 2 - 6 * s && off < 40 * s ? 0.08 : 1.5); }
    depoGrid.fill(0); setTerrain({ z, cell: 2.5 / s, level: 0, discharge: Q, manning: 0.03, free }); buildSolidMask(); restartFlow(false);
  }, { K, Q, free });
  const state = () => p.evaluate(() => { const T = terrain, M = mac, k = terrainSpeedScale(), mid = Math.round(NY / 2), s = NX / 160;
    const eta = (i) => T.eta[(i - 1) + NX * (mid - 1)];
    const sec = (i) => { let q = 0; for (let j = 1; j <= NY; j++) q += M.uF[IX(i, j)] * M.hU[IX(i, j)]; return q * k * T.dref * T.cell; };
    let wet = 0, shelf = 0, bad = 0, sp = 0; for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) { const c = IX(i, j); if (M.active[c]) { wet++; sp += Math.hypot(u[c], v[c]); if (T.z[(i - 1) + NX * (j - 1)] > 0) shelf++; } if (!isFinite(u[c]) || !isFinite(v[c])) bad++; }
    return { grid: NX + ' by ' + NY, up: eta(Math.round(4 * s)), above: eta(Math.round(NX / 2 - 12 * s)), below: eta(Math.round(NX / 2 + 14 * s)), out: eta(NX - 1), q: [0.1, 0.3, 0.7, 0.9].map(f => sec(Math.round(NX * f))),
             wet, shelf, bad, mean: sp / wet * k, card: riverGpu.wasGpu, steps: riverGpu.steps, ms: riverGpu.ms, iters: riverGpu.iters, res: macStats.residual, label: document.getElementById('grid-auto-now') ? document.getElementById('grid-auto-now').textContent : '' }; });

  // ── one step from the same state ──
  await site(true);
  const o = await p.evaluate(async () => {
    for (let q = 0; q < 300; q++) { simTime += DT; model.step(); }
    const follow = terrainFreeFollow; terrainFreeFollow = () => {};          // the depths are held: the card here is given its fields once
    const M = mac, W = NX + 2, T = terrain;
    const ad = navigator.gpu && await navigator.gpu.requestAdapter(); if (!ad) return { none: true };
    const dev = await ad.requestDevice(); let err = null; dev.addEventListener('uncapturederror', (e) => { err = e.error.message.slice(0, 400); });
    const G = FLOWGPU.createStep(dev); G.setGrid(NX, NY);
    const F = macGpuFields(); F.levels = FLOWGPU.buildLevels(NX, NY, M.Adiag, M.Ax, M.Ay); G.setFields(F);
    const visc = Math.min(0.2, DT * VISC * NX * NY), adv = MAC_ADV * GRID_K;
    const P0 = new Float32Array(SIZE); for (let k = 0; k < M.nCells; k++) { const c = M.cells[k], i = c % W; P0[c] = (T.eta[(i - 1) + NX * ((c - i) / W - 1)] - T.level) / M.beta; }
    G.setFaces(M.uF, M.vF, P0);
    const surf = (g) => { let d = 0, top = 0; for (let k = 0; k < M.nCells; k++) { const c = M.cells[k], i = c % W, e = T.eta[(i - 1) + NX * ((c - i) / W - 1)] - T.level; d = Math.max(d, Math.abs(M.beta * g.p[c] - e)); top = Math.max(top, Math.abs(e)); } return { d, top }; };
    simTime += DT; let bnd = macGpuBnd(); model.step();
    let g = await G.step({ adv, visc, bnd, iterations: 10, sigma: M.sigma, pressure: true });
    let dU = 0, dV = 0, top = 0, bad = 0;
    for (let c = 0; c < SIZE; c++) { dU = Math.max(dU, Math.abs(g.uF[c] - M.uF[c])); dV = Math.max(dV, Math.abs(g.vF[c] - M.vF[c])); top = Math.max(top, Math.abs(M.uF[c])); if (!isFinite(g.uF[c]) || !isFinite(g.vF[c]) || !isFinite(g.p[c])) bad++; }
    const s1 = surf(g), res1 = g.residual; let res = res1;
    for (let q = 0; q < 60; q++) { simTime += DT; bnd = macGpuBnd(); model.step(); g = await G.step({ adv, visc, bnd, iterations: 8, sigma: M.sigma, pressure: true }); res = Math.max(res, g.residual); }
    const s60 = surf(g); let d60 = 0; for (let c = 0; c < SIZE; c++) d60 = Math.max(d60, Math.abs(g.uF[c] - M.uF[c]));
    terrainFreeFollow = follow;
    return { grid: NX + ' by ' + NY, sigma: M.sigma, dU, dV, top, bad, res1, res, s1, s60, d60, err };
  });
  if (o.none) { check(false, 'the browser has no WebGPU adapter'); }
  else {
    check(!o.err && o.bad === 0 && o.sigma > 0, `${o.grid}: the card raises no error and every face and every height is a number`, o.err || '');
    check(o.dU < 0.01 * o.top && o.dV < 0.01 * o.top && o.s1.d < 0.01 * o.s1.top, `${o.grid}: one step from the same state gives the CPU's faces and the CPU's surface`,
      `faces apart by up to ${o.dU.toExponential(1)} and ${o.dV.toExponential(1)} of speeds up to ${o.top.toFixed(2)}; surface apart by up to ${(o.s1.d * 1000).toFixed(2)} mm of a rise up to ${(o.s1.top * 100).toFixed(1)} cm; residual left ${o.res1.toExponential(1)}`);
    check(o.d60 < 0.03 * o.top && o.s60.d < 0.02 * o.s60.top, `${o.grid}: sixty steps on, each on its own, the same faces and the same surface`,
      `faces apart by up to ${o.d60.toExponential(1)}; surface by up to ${(o.s60.d * 1000).toFixed(2)} mm; largest residual ${o.res.toExponential(1)}`);

    // ── the page: the surface found on the CPU, then on the card ──
    await site(true);
    const t0 = Date.now();
    await p.evaluate((n) => { riverGpuWant(false); for (let q = 0; q < n; q++) { simTime += DT; model.step(); } }, STEPS);
    const cpu = await state(), cpuMs = (Date.now() - t0) / STEPS;
    await site(true);
    await p.evaluate(() => { riverGpuWant(true); });
    await p.waitForFunction(() => riverGpu.state !== 'starting', null, { timeout: 60000 });
    const t1 = Date.now();
    await p.evaluate((n) => { window.__until = riverGpu.steps + n; window.__re0 = mac ? mac.rebuildNo : 0; paused = false; }, STEPS);
    await p.waitForFunction(() => riverGpu.steps >= window.__until || riverGpu.state !== 'ready', null, { timeout: 900000 });
    await p.evaluate(() => { paused = true; });
    const g = await state(), gMs = (Date.now() - t1) / STEPS, re = await p.evaluate(() => mac.rebuildNo - window.__re0);
    const near = (a, c, tol) => Math.abs(a - c) <= tol;
    check(g.card && g.steps >= STEPS && g.bad === 0 && /graphics card/.test(g.label), `${g.grid}: with the surface worked out the page still takes its flow step on the card`,
      `${g.steps} steps from the card, ${gMs.toFixed(1)} ms a step as the page ran (the CPU: ${cpuMs.toFixed(1)} ms), ${g.iters} iterations, residual ${g.res.toExponential(1)}, the depths made again ${re} times`);
    check(near(g.up, cpu.up, 0.02) && near(g.above - g.below, cpu.above - cpu.below, 0.04) && Math.abs(g.out) < 0.03 && cpu.above - cpu.below > 0.1,
      `${g.grid}: the card finds the surface the CPU finds`,
      `rise at the inflow ${(cpu.up * 100).toFixed(1)} cm on the CPU and ${(g.up * 100).toFixed(1)} on the card; fall through the narrows ${((cpu.above - cpu.below) * 100).toFixed(1)} and ${((g.above - g.below) * 100).toFixed(1)} cm; mean speed ${cpu.mean.toFixed(3)} and ${g.mean.toFixed(3)} m/s`);
    check(cpu.shelf > 200 && Math.abs(g.shelf / cpu.shelf - 1) < 0.1 && Math.abs(g.wet / cpu.wet - 1) < 0.02, `${g.grid}: the same ground is flooded`,
      `shelf cells under water ${cpu.shelf} on the CPU, ${g.shelf} on the card; wet cells ${cpu.wet} and ${g.wet}`);
    check(g.q.every(v => Math.abs(v / Q - 1) < 0.02) && cpu.q.every(v => Math.abs(v / Q - 1) < 0.02), `${g.grid}: every section carries the discharge`,
      `of ${Q} m3/s: ${cpu.q.map(v => v.toFixed(1)).join(', ')} on the CPU; ${g.q.map(v => v.toFixed(1)).join(', ')} on the card`);
    // back to the given surface: the card goes on, under the lid
    await p.evaluate(() => { terrain.free = false; terrain.eta = null; terrain.wet = null; depthDirty = true; solidMaskDirty = true; buildSolidMask(); window.__until = riverGpu.steps + 60; paused = false; });
    await p.waitForFunction(() => riverGpu.steps >= window.__until || riverGpu.state !== 'ready', null, { timeout: 300000 });
    const lid = await p.evaluate(() => { paused = true; const M = mac, T = terrain, k = terrainSpeedScale(); let q = 0, bad = 0; const i = Math.round(NX * 0.7); for (let j = 1; j <= NY; j++) q += M.uF[IX(i, j)] * M.hU[IX(i, j)];
      for (let c = 0; c < SIZE; c++) if (!isFinite(u[c])) bad++; return { q: q * k * T.dref * T.cell, bad, sigma: M.sigma, card: riverGpu.wasGpu, res: macStats.residual }; });
    check(lid.card && lid.sigma === 0 && lid.bad === 0 && Math.abs(lid.q / Q - 1) < 0.02 && lid.res <= 3e-3, `${g.grid}: back to the given surface, the card carries the river under the lid`,
      `discharge ${lid.q.toFixed(1)} of ${Q}, residual ${lid.res.toExponential(1)}`);
    // a wall across a plain channel, its top 30 cm above the level set: on the card the weir's water is moved
    // in the right-hand side pass, from what the page works out
    await p.evaluate(({ K, Q }) => {
      paused = true; if (terrain) { setTerrain(null); buildSolidMask(); }
      const z = new Float32Array(NX * NY), s = NX / 160; for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) z[i + NX * j] = Math.abs(j - NY / 2 + 0.5) < 35 * s ? -2 : 4;
      obstacles = [{ type: 'rect', x: width * 0.5, y: height * 0.5, w: 3 * s * cellW, h: height * 3, rotation: 0, top: 0.3, clips: [{ start: 0, dur: Infinity }] }];
      depoGrid.fill(0); setTerrain({ z, cell: 2.5 / s, level: 0, discharge: Q, manning: 0.03, free: true }); buildSolidMask(); restartFlow(false);
      window.__until = riverGpu.steps + 700; paused = false;
    }, { K, Q });
    await p.waitForFunction(() => riverGpu.steps >= window.__until || riverGpu.state !== 'ready', null, { timeout: 900000 });
    const w = await p.evaluate(() => { paused = true; const T = terrain, M = mac, k = terrainSpeedScale(), mid = Math.round(NY / 2);
      const sec = (i) => { let q = 0; for (let j = 1; j <= NY; j++) q += M.uF[IX(i, j)] * M.hU[IX(i, j)]; return q * k * T.dref * T.cell; };
      let bad = 0; for (let c = 0; c < SIZE; c++) if (!isFinite(u[c])) bad++;
      return { up: T.eta[Math.round(NX * 0.2) + NX * (mid - 1)], q: [0.1, 0.3, 0.7, 0.9].map(f => sec(Math.round(NX * f))), over: T.weirQ, links: T.weirs.length, card: riverGpu.wasGpu, bad }; });
    const H = Math.pow(Q / 175 / 1.705, 2 / 3);
    check(w.card && w.bad === 0 && w.links > 0 && Math.abs((w.up - 0.3) / H - 1) < 0.04 && w.q.every(v => Math.abs(v / Q - 1) < 0.02) && Math.abs(w.over / Q - 1) < 0.02,
      `${g.grid}: on the card a wall across the channel spills as a weir, by the weir formula`,
      `the water ${((w.up - 0.3) * 100).toFixed(1)} cm over the wall's top (the formula: ${(H * 100).toFixed(1)} cm), ${w.over.toFixed(1)} m3/s over it, sections ${w.q.map(v => v.toFixed(1)).join(', ')}`);
    await p.evaluate(() => { obstacles = []; solidMaskDirty = true; });
  }
  if (errs.length) check(false, 'the page raises no error', errs[0].slice(0, 200));
  await b.close(); srv.close();
  console.log(fails ? `\nGPU FREE SURFACE FAIL — ${fails} check(s)` : '\nGPU FREE SURFACE PASS');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('FAILED', e.message.slice(0, 600)); process.exit(1); });
