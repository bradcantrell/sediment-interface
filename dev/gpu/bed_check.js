// The bed step on a worker thread (model.js, bedStep), in a real browser. No graphics card is needed.
//
//   node dev/gpu/bed_check.js      (PLAYWRIGHT and CHROME as for solve_check.js; GRID=2 or 4)
//
// The worker runs the page's own erosion functions, so driven one step at a time, each answer waited for, it
// must leave the same bed to the last bit as the bed step on the page. Then the page as a person has it, frame
// by frame, and the things that change the bed while a step is out: a reset, a change of grid.
const path = require('path'), fs = require('fs'), http = require('http');
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core');
const ROOT = path.resolve(__dirname, '..', '..');
let fails = 0;
const check = (ok, name, detail) => { console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : '')); if (!ok) fails++; };
(async () => {
  const srv = http.createServer((q, r) => { const u = q.url.split('?')[0], f = path.join(ROOT, u === '/' ? 'index.html' : u);
    fs.readFile(f, (e, d) => { if (e) { r.writeHead(404); r.end(); } else { r.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' }); r.end(d); } }); });
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  const b = await chromium.launch({ executablePath: process.env.CHROME || '/opt/google/chrome/chrome', args: ['--no-sandbox', '--headless=new'] });
  const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
  const errs = []; p.on('pageerror', e => errs.push(String(e))); p.on('console', m => { if (m.type() === 'warning' && /bed step/.test(m.text())) errs.push(m.text()); });
  await p.goto('http://127.0.0.1:' + srv.address().port + '/'); await p.waitForTimeout(3000);
  const K = +(process.env.GRID || 2), N = +(process.env.STEPS || 150);
  // a winding channel in a plain, with erosion, on grid K, from rest and with the inflow's noise seeded
  const site = (K, worker) => p.evaluate(([K, worker]) => { paused = true; riverGridAuto(false); bedWorkerWant(false); obstacles = []; setFlowGrid(1);
    const z = new Float32Array(NX * NY); for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) { const mid = NY / 2 + NY * 0.2 * Math.sin(i / NX * 6.28), d = Math.abs(j - mid) / (NY * 0.22); z[i + NX * j] = d < 1 ? -3 * (1 - d * d) - 0.3 : 1.5; }
    surfUI.mesh = null; surfUI.level = 0; surfUI.levelUp = null; surfUI.discharge = 120; surfUI.inflow = null; surfUI.openings = null; surfUI.erosion = true; surfUI.grain = 0.5; surfUI.morfac = 200; surfUI.manning = 0.03; surfUI.dzRestore = null;
    surfStart(z, 2.5); setFlowGrid(K); terrainBedReset(); restartFlow(false); noiseSeed(7); randomSeed(7); simTime = 0; bedWorkerWant(worker);
    depthSoon = false; depthDirty = true; }, [K, worker]);
  const bed = () => p.evaluate(() => { let h = 0, lo = 0, hi = 0, bad = 0; for (const v of terrain.dz || []) { h = (Math.imul(h, 31) + Math.round(v * 1e7)) | 0; if (v < lo) lo = v; if (v > hi) hi = v; if (!isFinite(v)) bad++; }
    return { hash: h, lo, hi, bad, time: bedStats.time, eroded: bedStats.eroded, filled: bedStats.filled, in: bedStats.in, out: bedStats.out, steps: bedWorker.steps, skipped: bedWorker.skipped, ms: bedWorker.ms, state: bedWorker.state, k: GRID_K }; });
  // on the page. (No frames are drawn during the two runs: the bed's picture is redrawn every 30 frames and asks for
  // new depths when it is, and the two runs do not take the same number of frames.)
  await p.evaluate(() => noLoop());
  await site(K, false);
  const tPage = await p.evaluate((N) => { const a = performance.now(); for (let q = 0; q < N; q++) { simTime += DT; model.step(); } return (performance.now() - a) / N; }, N);
  const A = await bed();
  // on the worker, each step's answer waited for
  await site(K, true);
  const s0 = (await bed()).steps;
  for (let q = 0; q < N; q++) { await p.evaluate(() => { simTime += DT; model.step(); }); await p.waitForFunction(() => !bedWorker.busy, null, { timeout: 60000, polling: 2 }); }
  const B = await bed();
  check(B.state === 'ready' && B.steps - s0 === N && B.skipped === 0, 'the bed step is taken by the worker', `${B.steps - s0} of ${N} steps, ${B.ms.toFixed(1)} ms each there (grid ${B.k}: ${await p.evaluate(() => NX + ' by ' + NY)})`);
  check(A.bad === 0 && A.lo < -0.01 && A.hi > 0.01 && A.hash === B.hash && A.time === B.time && A.eroded === B.eroded && A.in === B.in && A.out === B.out, 'step for step the worker leaves the same bed as the page, to the last bit',
    `after ${N} steps: cut ${(-A.lo).toFixed(3)} m, built ${A.hi.toFixed(3)} m, ${(A.time / 3600).toFixed(2)} h of the bed's time; hash ${A.hash} and ${B.hash}`);
  // as a person has it: frames run on, the worker takes what steps it can
  await p.evaluate(() => loop());
  await site(K, true); const f0 = await bed();
  await p.evaluate(() => { window.__fr = frameCount; paused = false; }); await p.waitForFunction((n) => bedWorker.steps >= n, f0.steps + 40, { timeout: 300000 }); await p.evaluate(() => { paused = true; });
  await p.waitForFunction(() => !bedWorker.busy, null, { timeout: 60000 });
  const F = await bed(), frames = await p.evaluate(() => frameCount - window.__fr);
  const bal = Math.abs((F.eroded - F.filled) - (F.out - F.in)) / Math.max(1e-9, F.eroded);
  check(F.bad === 0 && F.lo < -0.005 && F.time > 0 && bal < 0.05, 'running frame by frame the bed moves, and keeps its sand', `${F.steps - f0.steps} bed steps in ${frames} frames (${F.skipped - f0.skipped} flow steps moved no bed), cut ${(-F.lo).toFixed(3)} m; eroded less filled against out less in: ${(bal * 100).toFixed(2)}% apart`);
  // a reset while a step is out: the bed stays flat
  const reset = await p.evaluate(async () => { simTime += DT; model.step(); const out = bedWorker.busy; terrainBedReset(); await new Promise(ok => { const t = () => bedWorker.busy ? setTimeout(t, 2) : ok(); t(); });
    return { out, dz: terrain.dz ? Array.from(terrain.dz).some(v => v !== 0) : false, time: bedStats.time }; });
  check(reset.out && !reset.dz && reset.time === 0, 'a bed reset while a step is out stays reset', `a step was out: ${reset.out}; the bed's time after: ${reset.time}`);
  // a change of grid while a step is out, then on: the worker follows the new grid; the first grid is the page's
  const K2 = K === 2 ? 4 : 2;
  const grid = await p.evaluate(async (K2) => { simTime += DT; model.step(); setFlowGrid(K2); const s = bedWorker.steps;
    for (let q = 0; q < 30; q++) { simTime += DT; model.step(); await new Promise(ok => { const t = () => bedWorker.busy ? setTimeout(t, 2) : ok(); t(); }); }
    const took = bedWorker.steps - s, len = terrain.dz.length === NX * NY, bad = Array.from(terrain.dz).some(v => !isFinite(v)), moved = Array.from(terrain.dz).some(v => v !== 0);
    setFlowGrid(1); const s1 = bedWorker.steps, t1 = bedStats.time; for (let q = 0; q < 10; q++) { simTime += DT; model.step(); }
    return { took, len, bad, moved, first: bedWorker.steps - s1, firstMoved: bedStats.time > t1, nx: NX }; }, K2);
  check(grid.took >= 28 && grid.len && !grid.bad && grid.moved && grid.first === 0 && grid.firstMoved, 'the worker follows a change of grid, and the first grid keeps its bed step on the page',
    `${grid.took} of 30 steps on grid ${K2}; on the first grid ${grid.first} steps by the worker and the bed still moving: ${grid.firstMoved}`);
  check(errs.length === 0, 'no errors on the page', errs.slice(0, 3).join(' | '));
  console.log(`  (the bed step on the page: a whole model step took ${tPage.toFixed(1)} ms with it)`);
  await b.close(); srv.close();
  console.log(fails ? `BED WORKER FAIL — ${fails}` : 'BED WORKER PASS');
  process.exit(fails ? 1 : 0);
})();
