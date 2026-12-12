// The GPU flow step (flow_gpu.js, createStep) against the river's own step, in a real browser with WebGPU.
//
//   node dev/gpu/step_check.js      (PLAYWRIGHT, CHROME and GPU_ARGS as for solve_check.js)
//
// The river runs on the CPU to a developed flow. Its state is then given to the card, both take the same
// step, and the faces must agree. Then both go on for more steps from that state, each on its own, and the
// discharge and the mean speed must stay together. Run by hand, and before a push that touches flow_gpu.js.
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
  const errs = []; p.on('pageerror', e => errs.push(String(e)));
  await p.goto('http://127.0.0.1:' + srv.address().port + '/'); await p.waitForTimeout(3000);
  await p.addScriptTag({ url: 'flow_gpu.js' });
  const cases = [{ k: 2, name: 'open river' }, { k: 2, name: 'two objects', objects: true }, { k: 2, name: 'a site with bed friction', site: true }];
  if (process.env.FINEST) cases.push({ k: 4, name: 'open river' });
  for (const cs of cases) {
    const o = await p.evaluate(async (cs) => {
      paused = true; riverGridAuto(false); noiseSeed(3); simTime = 0;
      if (terrain) surfRemove();
      obstacles = cs.objects ? [{ type: 'circle', x: width * 0.3, y: height * 0.5, w: 90, h: 90, size: 90, rotation: 0, clips: [{ start: 0, dur: Infinity }] },
                                { type: 'rect', x: width * 0.6, y: height * 0.3, w: 40, h: 200, rotation: 20, clips: [{ start: 0, dur: Infinity }] }] : [];
      solidMaskDirty = true; buildSolidMask(); setFlowGrid(1); setFlowGrid(cs.k);
      if (cs.site) {      // a winding channel 3 m deep between banks, 120 m3/s, Manning 0.03
        const z = new Float32Array(NX * NY); for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) { const mid = NY / 2 + NY * 0.2 * Math.sin(i / NX * 6.28), d = Math.abs(j - mid) / (NY * 0.22); z[i + NX * j] = d < 1 ? -3 * (1 - d * d) - 0.3 : 1.5; }
        surfUI.mesh = null; surfUI.level = 0; surfUI.levelUp = null; surfUI.discharge = 120; surfUI.inflow = null; surfUI.openings = null; surfUI.erosion = false; surfUI.manning = 0.03; surfStart(z, 1.25);
      }
      for (let q = 0; q < 120; q++) { simTime += DT; model.step(); }
      const M = mac, W = NX + 2;
      const ad = navigator.gpu && await navigator.gpu.requestAdapter(); if (!ad) return { none: true };
      const dev = await ad.requestDevice(); let err = null; dev.addEventListener('uncapturederror', (e) => { err = e.error.message.slice(0, 400); });
      const G = FLOWGPU.createStep(dev); G.setGrid(NX, NY);
      const F = macGpuFields(); F.levels = FLOWGPU.buildLevels(NX, NY, M.Adiag, M.Ax, M.Ay); G.setFields(F);
      const visc = Math.min(0.2, DT * VISC * NX * NY), adv = MAC_ADV * GRID_K;
      // one step each from the same state
      G.setFaces(M.uF, M.vF, M.p);
      simTime += DT; const bnd = macGpuBnd(); model.step();
      const g1 = await G.step({ adv, visc, bnd, iterations: 10 });
      let dU = 0, dV = 0, top = 0, bad = 0;
      for (let c = 0; c < SIZE; c++) { dU = Math.max(dU, Math.abs(g1.uF[c] - M.uF[c])); dV = Math.max(dV, Math.abs(g1.vF[c] - M.vF[c])); top = Math.max(top, Math.abs(M.uF[c])); if (!isFinite(g1.uF[c]) || !isFinite(g1.vF[c])) bad++; }
      // then each on its own for 60 steps
      let res = g1.residual, g = g1;
      for (let q = 0; q < 60; q++) { simTime += DT; const bq = macGpuBnd(); model.step(); g = await G.step({ adv, visc, bnd: bq, iterations: 6 }); res = Math.max(res, g.residual); }
      const flow = (uF) => { const i = Math.round(NX / 2); let q = 0; for (let j = 1; j <= NY; j++) q += uF[IX(i, j)] * M.hU[IX(i, j)]; return q / GRID_K; };
      const mean = (uF, vF) => { let s = 0, n = 0; for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) { const c = IX(i, j); if (solid[c]) continue; s += Math.hypot(0.5 * (uF[c - 1] + uF[c]), 0.5 * (vF[c - W] + vF[c])); n++; } return s / n; };
      let d60 = 0, bad60 = 0; for (let c = 0; c < SIZE; c++) { d60 = Math.max(d60, Math.abs(g.uF[c] - M.uF[c])); if (!isFinite(g.uF[c])) bad60++; }
      return { grid: NX + ' by ' + NY, dU, dV, top, bad, res1: g1.residual, res, qC: flow(M.uF), qG: flow(g.uF), mC: mean(M.uF, M.vF), mG: mean(g.uF, g.vF), d60, bad60, err };
    }, cs);
    if (o.none) { check(false, 'the browser has no WebGPU adapter'); break; }
    const tag = `${o.grid}, ${cs.name}`;
    check(!o.err && o.bad === 0, `${tag}: the card raises no error and every face is a number`, o.err || '');
    check(o.dU < 0.01 * o.top && o.dV < 0.01 * o.top, `${tag}: one step from the same state gives the CPU's faces`,
      `largest difference ${o.dU.toExponential(1)} across the flow and ${o.dV.toExponential(1)} along it, of speeds up to ${o.top.toFixed(2)}; residual left ${o.res1.toExponential(1)}`);
    check(o.bad60 === 0 && Math.abs(o.qG / o.qC - 1) < 0.01 && Math.abs(o.mG / o.mC - 1) < 0.01, `${tag}: sixty steps on, each on its own, they carry the same river`,
      `discharge ${o.qC.toFixed(2)} on the CPU, ${o.qG.toFixed(2)} on the card; mean speed ${o.mC.toFixed(4)} and ${o.mG.toFixed(4)}; faces apart by up to ${o.d60.toExponential(1)}; largest residual ${o.res.toExponential(1)}`);
  }
  if (errs.length) check(false, 'the page raises no error', errs[0].slice(0, 200));
  await b.close(); srv.close();
  console.log(fails ? `\nGPU STEP FAIL — ${fails} check(s)` : '\nGPU STEP PASS');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('FAILED', e.message.slice(0, 600)); process.exit(1); });
