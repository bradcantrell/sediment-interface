// The river page running its flow step on the card (model.js, riverGpuStep), in a real browser with WebGPU.
//
//   node dev/gpu/page_check.js      (PLAYWRIGHT, CHROME and GPU_ARGS as for solve_check.js)
//
// The page is run as a person has it, frame by frame, once on the CPU and once on the card, and must carry the
// same river. Then the things that change what the card is given: an object placed while it runs, a dam (the
// CPU takes over while there is a pond), a restart, a site with erosion, a change of grid.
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
  const K = +(process.env.GRID || 2);
  const stats = () => p.evaluate(() => { const M = mac, W = NX + 2; let s = 0, n = 0, bad = 0;
    for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) { const c = IX(i, j); if (!isFinite(u[c]) || !isFinite(v[c])) bad++; if (!solid[c]) { s += Math.hypot(u[c], v[c]); n++; } }
    const col = Math.round(NX * 0.8); let q = 0; for (let j = 1; j <= NY; j++) q += M.uF[IX(col, j)] * M.hU[IX(col, j)];
    return { mean: s / n, q: q / GRID_K, bad, gpu: riverGpu.state, card: riverGpu.wasGpu, steps: riverGpu.steps, iters: riverGpu.iters, res: macStats.residual, ms: riverGpu.ms, pond: M.nPond, k: GRID_K, label: document.getElementById('grid-auto-now').textContent }; });
  const run = async (ms) => { await p.evaluate(() => { paused = false; }); await p.waitForTimeout(ms); await p.evaluate(() => { paused = true; }); };
  // until the card has given n more steps (the software adapter's pace depends on what else the machine is doing)
  const runSteps = async (n) => { await p.evaluate((n) => { window.__until = riverGpu.steps + n; paused = false; }, n);
    await p.waitForFunction(() => riverGpu.steps >= window.__until || riverGpu.state !== 'ready', null, { timeout: 600000 }); await p.evaluate(() => { paused = true; }); };
  await p.evaluate((K) => { riverGridAuto(false); noiseSeed(3); obstacles = []; solidMaskDirty = true; buildSolidMask(); setFlowGrid(K); }, K);
  await run(12000); const cpu = await stats();
  await p.evaluate(() => { riverGpuWant(true); });
  await p.waitForFunction(() => riverGpu.state !== 'starting', null, { timeout: 60000 });
  await runSteps(40); const g = await stats();
  check(g.gpu === 'ready' && g.card && g.steps > 20 && /graphics card/.test(g.label), 'the page takes its flow step on the card, and says so', `${g.steps} steps taken from the card, ${g.ms.toFixed(0)} ms each here, ${g.iters} iterations a step; "${g.label}"`);
  check(g.bad === 0 && Math.abs(g.q / cpu.q - 1) < 0.01 && Math.abs(g.mean / cpu.mean - 1) < 0.02 && g.res <= 3e-3, 'on the card the page carries the same river as on the CPU',
    `discharge ${cpu.q.toFixed(1)} on the CPU, ${g.q.toFixed(1)} on the card; mean speed ${cpu.mean.toFixed(3)} and ${g.mean.toFixed(3)}; residual ${g.res.toExponential(1)}`);
  // an object placed while it runs: the card is given the new faces and levels
  await p.evaluate(() => { obstacles = [{ type: 'circle', x: width * 0.4, y: height * 0.5, w: 120, h: 120, size: 120, rotation: 0, clips: [{ start: 0, dur: Infinity }] }]; solidMaskDirty = true; });
  const s0 = g.steps; await runSteps(25); const ob = await stats();
  const around = await p.evaluate(() => { const i = Math.round(width * 0.4 / cellW), j = Math.round(height * 0.5 / cellH); return { inside: Math.hypot(u[IX(i, j)], v[IX(i, j)]), beside: Math.abs(u[IX(i, Math.round((height * 0.5 - 100) / cellH))]) }; });
  check(ob.card && ob.steps > s0 + 10 && ob.bad === 0 && around.inside === 0 && around.beside > ob.mean && Math.abs(ob.q / cpu.q - 1) < 0.01, 'an object placed while the card runs is in its next steps',
    `no water moves inside it, ${around.beside.toFixed(2)} beside it against a mean of ${ob.mean.toFixed(2)}; discharge ${ob.q.toFixed(1)}`);
  // a dam: a pond is the CPU's, and the card takes the river back when the dam goes
  await p.evaluate(() => { obstacles = [{ type: 'rect', x: width * 0.5, y: height * 0.5, w: 30, h: height * 1.1, rotation: 0, top: 0.15, clips: [{ start: 0, dur: Infinity }] }]; solidMaskDirty = true; });
  await run(6000); const dam = await stats();
  await p.evaluate(() => { obstacles = []; solidMaskDirty = true; });
  await run(2000); await runSteps(25); const after = await stats();
  check(dam.pond > 0 && !dam.card && dam.bad === 0 && after.card && after.pond === 0 && after.bad === 0 && Math.abs(after.q / cpu.q - 1) < 0.02, 'a dam is the CPU\'s while it ponds, and the card takes the river back when it is gone',
    `with the dam: ${dam.pond} cells of pond, step on the ${dam.card ? 'card' : 'CPU'}; without it: on the ${after.card ? 'card' : 'CPU'}, discharge ${after.q.toFixed(1)}`);
  // R: the flow starts from rest and comes back
  await p.evaluate(() => { restartFlow(false); }); const rest = await p.evaluate(() => Math.max(...[1, 2, 3].map(q => Math.abs(u[IX(Math.round(NX * q / 4), Math.round(NY / 2))]))));
  await run(1000); await runSteps(45); const back = await stats();
  check(rest === 0 && back.card && back.bad === 0 && Math.abs(back.q / cpu.q - 1) < 0.02, 'a restart starts the card from rest too', `discharge ${back.q.toFixed(1)} after 45 steps`);
  // a site with erosion: the bed moves on the CPU from the card's faces, and the card is given the new depths
  await p.evaluate(() => { setFlowGrid(1); const z = new Float32Array(NX * NY); for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) { const mid = NY / 2 + NY * 0.2 * Math.sin(i / NX * 6.28), d = Math.abs(j - mid) / (NY * 0.22); z[i + NX * j] = d < 1 ? -3 * (1 - d * d) - 0.3 : 1.5; }
    surfUI.mesh = null; surfUI.level = 0; surfUI.levelUp = null; surfUI.discharge = 120; surfUI.inflow = null; surfUI.openings = null; surfUI.erosion = true; surfUI.grain = 0.5; surfUI.morfac = 200; surfUI.manning = 0.03; surfStart(z, 2.5); });
  await p.evaluate((K) => { setFlowGrid(K); }, K);
  const e0 = (await stats()).steps; await run(1000); await runSteps(50);
  const ero = await p.evaluate(() => { const t = terrainStats(); let lo = 0, hi = 0, bad = 0; for (const v of terrain.dz || []) { if (!isFinite(v)) bad++; if (v < lo) lo = v; if (v > hi) hi = v; }
    return { q: t.discharge, cut: -lo, built: hi, bad, hours: bedStats.time / 3600, balance: bedStats.filled - bedStats.eroded - (bedStats.in - bedStats.out), eroded: bedStats.eroded, card: riverGpu.wasGpu, steps: riverGpu.steps, k: GRID_K }; });
  check(ero.card && ero.steps > e0 + 10 && ero.bad === 0 && ero.cut > 0.02 && ero.built > 0.02 && Math.abs(ero.q - 120) < 1 && Math.abs(ero.balance) < 0.02 * ero.eroded + 0.5, 'on a site the bed moves from the card\'s flow, and its sand is all accounted for',
    `${(ero.steps - e0)} steps on the card, ${ero.hours.toFixed(1)} h of the bed's time: cut ${ero.cut.toFixed(2)} m, built ${ero.built.toFixed(2)} m; ${ero.q.toFixed(1)} m3/s; sand balance ${ero.balance.toFixed(2)} of ${ero.eroded.toFixed(0)} m3 moved`);
  // back to the first grid: the CPU's again
  await p.evaluate(() => { surfRemove(); setFlowGrid(1); }); await run(4000); const one = await stats();
  check(!one.card && one.k === 1 && one.bad === 0, 'on the first grid the step is the CPU\'s', `grid ${one.k}, on the ${one.card ? 'card' : 'CPU'}`);
  // the automatic grid goes finer from inside the card's own step: the river must keep running on the new grid
  // (2026-12-17: the step went on with the old grid, counted a step out that was never sent, and the river stood still)
  await p.evaluate(() => { window.__ms = [GRID_FINER_MS, GRID_SLOW_MS]; setFlowGrid(2); riverGridAuto(true); GRID_FINER_MS = 1e6; GRID_SLOW_MS = 1e9; paused = false; });
  await p.waitForFunction(() => riverGpu.wasGpu && gridFrames > 5, null, { timeout: 600000 }).catch(() => {});
  await p.evaluate(() => { gridFrames = Math.max(gridFrames, 175); });          // (not the three seconds of settling: the software card is slow)
  const went = await p.waitForFunction(() => GRID_K === 4, null, { timeout: 600000 }).then(() => true, () => false);
  const a0 = await p.evaluate(() => { gridFrames = 0; GRID_FINER_MS = window.__ms[0]; return riverGpu.steps; });
  const ran = went && await p.waitForFunction((a0) => riverGpu.steps >= a0 + 3, a0, { timeout: 600000 }).then(() => true, () => false);
  const fin = await stats(); await p.evaluate(() => { paused = true; riverGridAuto(false); GRID_SLOW_MS = window.__ms[1]; setFlowGrid(1); });
  check(went && ran && fin.card && fin.k === 4 && fin.bad === 0, 'the automatic grid goes finer while the card works, and the river runs on', `grid ${fin.k}, ${fin.steps - a0} steps on the new grid, on the ${fin.card ? 'card' : 'CPU'}`);
  check(errs.length === 0, 'the page raises no error and the card does not fail', errs[0] ? errs[0].slice(0, 300) : '');
  await b.close(); srv.close();
  console.log(fails ? `\nGPU PAGE FAIL — ${fails} check(s)` : '\nGPU PAGE PASS');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('FAILED', e.message.slice(0, 600)); process.exit(1); });
