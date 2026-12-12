// The GPU pressure solve (flow_gpu.js) against the river's own CPU solve, in a real browser with WebGPU.
//
//   node dev/gpu/solve_check.js            needs playwright-core and Chrome:
//     PLAYWRIGHT=/path/to/playwright-core  CHROME=/path/to/chrome  (defaults: 'playwright-core', /opt/google/chrome/chrome)
//     GPU_ARGS="..."                       extra Chrome flags (default: the software adapter, which is slow but
//                                          needs no graphics card; on a machine with one, pass its own flags)
//
// It opens the river page, sets a finer grid, lets the river run, and takes the system of one step as the
// page solved it (matrix, right-hand side, pressure). The card must then reach the same pressure. Node's own
// harness (dev/headless_harness.js) has no WebGPU, so this is run by hand, and before a push that touches
// flow_gpu.js. Exit code 0 when every check passes.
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
  await p.goto('http://127.0.0.1:' + srv.address().port + '/'); await p.waitForTimeout(3000);
  await p.addScriptTag({ url: 'flow_gpu.js' });
  for (const [k, withObjects] of [[2, false], [2, true], [4, false]]) {
    const o = await p.evaluate(async ([k, withObjects]) => {
      paused = true; riverGridAuto(false); noiseSeed(3);
      obstacles = withObjects ? [{ type: 'circle', x: width * 0.3, y: height * 0.5, w: 90, h: 90, size: 90, rotation: 0, clips: [{ start: 0, dur: Infinity }] },
                                 { type: 'rect', x: width * 0.6, y: height * 0.3, w: 40, h: 200, rotation: 20, clips: [{ start: 0, dur: Infinity }] }] : [];
      solidMaskDirty = true; buildSolidMask(); setFlowGrid(1); setFlowGrid(k);
      for (let q = 0; q < 25; q++) { simTime += DT; model.step(); }
      const keep = macSolve; let rhs = null; macSolve = (bb) => { rhs = Float64Array.from(bb); keep(bb); };
      simTime += DT; model.step(); macSolve = keep;
      const M = mac, W = NX + 2, n = SIZE, D = M.Adiag, ax = M.Ax, ay = M.Ay, pCpu = M.p;
      const resOf = (x) => { let m = 0; for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) { const c = i + j * W; if (!(D[c] > 0)) continue;
        const r = rhs[c] - (D[c] * x[c] + ax[c] * x[c + 1] + ax[c - 1] * x[c - 1] + ay[c] * x[c + W] + ay[c - W] * x[c - W]); if (Math.abs(r) > m) m = Math.abs(r); } return m; };
      const ad = navigator.gpu && await navigator.gpu.requestAdapter(); if (!ad) return { none: true };
      const dev = await ad.requestDevice(); let err = null; dev.addEventListener('uncapturederror', (e) => { err = e.error.message.slice(0, 300); });
      const S = FLOWGPU.create(dev); S.setLevels(FLOWGPU.buildLevels(NX, NY, D, ax, ay));
      const cold = await S.solve(rhs, null, 14), warm = await S.solve(rhs, pCpu, 2);
      let dmax = 0, pmax = 0, bmax = 0; for (let c = 0; c < n; c++) if (D[c] > 0) { dmax = Math.max(dmax, Math.abs(cold.p[c] - pCpu[c])); pmax = Math.max(pmax, Math.abs(pCpu[c])); bmax = Math.max(bmax, Math.abs(rhs[c])); }
      return { grid: NX + ' by ' + NY, bmax, cpuRes: resOf(pCpu), cpuIters: macStats.iters, card: cold.residual, checked: resOf(cold.p), dmax, pmax, warm: warm.residual, warmChecked: resOf(warm.p), passes: cold.passes, err, adapter: ad.info ? ad.info.vendor + ' ' + ad.info.architecture : '' };
    }, [k, withObjects]);
    if (o.none) { check(false, 'the browser has no WebGPU adapter'); break; }
    const tag = `${o.grid}${withObjects ? ', two objects' : ''}`;
    check(!o.err, `${tag}: the card raises no error`, o.err || o.adapter);
    check(o.checked < 2e-3 && Math.abs(o.card - o.checked) <= 0.05 * o.checked + 1e-5, `${tag}: fourteen iterations from zero solve the system, and the residual the card reports is the true one`,
      `right-hand side up to ${o.bmax.toFixed(2)}; residual ${o.checked.toExponential(1)} (the card says ${o.card.toExponential(1)}); the page's CPU solve stopped at ${o.cpuRes.toExponential(1)} after ${o.cpuIters} iterations`);
    check(o.dmax < 0.01 * o.pmax + 0.02, `${tag}: the pressure is the CPU's`, `largest difference ${o.dmax.toExponential(1)} of a pressure up to ${o.pmax.toFixed(1)}`);
    check(o.warmChecked < 2e-3, `${tag}: started from the CPU's pressure it stays solved`, `residual ${o.warmChecked.toExponential(1)} after two iterations`);
  }
  await b.close(); srv.close();
  console.log(fails ? `\nGPU SOLVE FAIL — ${fails} check(s)` : '\nGPU SOLVE PASS');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('FAILED', e.message.slice(0, 500)); process.exit(1); });
