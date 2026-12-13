// One site under the lid (the page's solver) and under the free surface (flow_swe.js): stage 2, step 2b.
//
//   OBJ=/path/site.obj WIN='{"cx":-745,"cy":875,"length":400,"rotation":-1.03}' LEVEL=0.105 Q=150 node dev/swe/lid_compare.js
//   (PLAYWRIGHT and CHROME as for dev/gpu; SECONDS: the river time the free surface is run for, default 1800)
//
// The page loads the surface and runs the lid to a steady river; the free-surface solver is then given the same
// ground, discharge and outflow level, in the same page, and the two are set side by side cell by cell.
const path = require('path'), fs = require('fs'), http = require('http');
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core');
const ROOT = path.resolve(__dirname, '..', '..');
(async () => {
  const srv = http.createServer((q, r) => { const u = q.url.split('?')[0], f = path.join(ROOT, u === '/' ? 'index.html' : u);
    fs.readFile(f, (e, d) => { if (e) { r.writeHead(404); r.end(); } else { r.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' }); r.end(d); } }); });
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  const b = await chromium.launch({ executablePath: process.env.CHROME || '/opt/google/chrome/chrome', args: ['--no-sandbox', '--headless=new'] });
  const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
  p.on('pageerror', e => console.log('page error', String(e)));
  const base = 'http://127.0.0.1:' + srv.address().port;
  await p.goto(base + '/'); await p.waitForTimeout(3000);
  await p.setInputFiles('#surf-file', process.env.OBJ);
  await p.waitForFunction(() => surfUI.placing === true, null, { timeout: 180000 });
  const win = JSON.parse(process.env.WIN || '{}'), K = +(process.env.GRID || 1);
  await p.evaluate(([win, level, q, K]) => { paused = true; noLoop(); riverGridAuto(false); if (win.length) surfUI.win = { cx: win.cx, cy: win.cy, length: win.length, width: win.length * NY / NX, rotation: win.rotation || 0 };
    surfUI.level = level; surfUI.discharge = q; surfUI.erosion = false; surfApply(); if (K > 1) setFlowGrid(K); noiseSeed(7); simTime = 0; }, [win, +(process.env.LEVEL || 0), +(process.env.Q || 100), K]);
  const lidMs = await p.evaluate(() => { const t = performance.now(); for (let q = 0; q < 800; q++) { simTime += DT; model.step(); } return (performance.now() - t) / 800; });
  await p.addScriptTag({ url: base + '/flow_swe.js' });
  const out = await p.evaluate(async ([seconds]) => {
    const T = terrain, k = terrainSpeedScale(), n = NX * NY, G = 9.81;
    const S = SWE.create({ nx: NX, ny: NY, cell: T.cell, z: T.z, manning: T.manning });
    S.setOpenings([{ edge: 'W', kind: 'in', q: terrainDischarge() }, { edge: 'E', kind: 'out', level: T.level }]); S.fill(T.level);
    const t0 = performance.now(); let trace = [];
    for (let part = 0; part < 12; part++) { S.advance(seconds / 12); trace.push(+S.outQ.toFixed(1)); await new Promise(ok => setTimeout(ok, 0)); }
    const ms = (performance.now() - t0) / S.steps;
    // side by side, over cells wet under both
    let m = 0, sl = 0, ss = 0, sll = 0, sss = 0, sls = 0, wetL = 0, wetS = 0, both = 0, frMax = 0, frOver = 0, dEta = 0, dEtaMax = 0, dDepthRel = 0, etaIn = 0, nIn = 0;
    const lidSp = new Float32Array(n), sweSp = new Float32Array(n), eta = new Float32Array(n).fill(NaN);
    for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) {
      const c = IX(i, j), q = (i - 1) + NX * (j - 1), a = mac.active[c], hl = a ? terrainLevel(i) - terrainGround(i, j) : 0, hs = S.h[q];
      const vl = a ? k * Math.hypot(u[c], v[c]) : 0, vs = hs > 0.05 ? Math.hypot(S.hu[q], S.hv[q]) / hs : 0;
      lidSp[q] = vl; sweSp[q] = vs; if (hs > 0.001) eta[q] = hs + T.z[q];
      if (a) wetL++; if (hs > 0.05) { wetS++; const fr = vs / Math.sqrt(G * hs); if (fr > frMax) frMax = fr; if (fr > 1) frOver++; }
      if (a && hs > 0.05) { both++; sl += vl; ss += vs; sll += vl * vl; sss += vs * vs; sls += vl * vs; const d = hs + T.z[q] - terrainLevel(i); dEta += d; if (Math.abs(d) > Math.abs(dEtaMax)) dEtaMax = d; dDepthRel += Math.abs(hs - hl) / hl;
        if (i <= 3) { etaIn += d; nIn++; } }
    }
    const corr = (sls - sl * ss / both) / Math.sqrt((sll - sl * sl / both) * (sss - ss * ss / both));
    // discharge through sections
    const sec = (i) => { let s = 0; for (let j = 0; j < NY; j++) s += S.hu[i + NX * j] * T.cell; return +s.toFixed(1); };
    const lidStep = MAC_ADV * GRID_K * T.cell / k;
    return { grid: NX + ' by ' + NY, cell: +T.cell.toFixed(2), Q: terrainDischarge(), level: T.level, wetLid: wetL, wetFree: wetS, both, meanLid: +(sl / both).toFixed(3), meanFree: +(ss / both).toFixed(3), corr: +corr.toFixed(3),
      surfaceRiseMean: +(dEta / both).toFixed(3), surfaceRiseAtInflow: +(etaIn / Math.max(1, nIn)).toFixed(3), surfaceLargest: +dEtaMax.toFixed(3), depthChangeMean: +(100 * dDepthRel / both).toFixed(1) + '%',
      froudeMax: +frMax.toFixed(2), cellsAboveCritical: frOver, sections: [0.1, 0.3, 0.5, 0.7, 0.9].map(f => sec(Math.floor(NX * f))), inQ: +S.inQ.toFixed(1), outQ: +S.outQ.toFixed(1), outTrace: trace,
      freeSteps: S.steps, freeMsStep: +ms.toFixed(1), freeSecondsAStep: +(seconds / S.steps).toFixed(3), lidSecondsAStep: +lidStep.toFixed(3) };
  }, [+(process.env.SECONDS || 1800)]);
  out.lidMsStep = +lidMs.toFixed(1);
  out.riverSecondsPerSecond = { lid: +(out.lidSecondsAStep / out.lidMsStep * 1000).toFixed(1), free: +(out.freeSecondsAStep / out.freeMsStep * 1000).toFixed(1) };
  console.log(JSON.stringify(out, null, 1));
  await b.close(); srv.close();
})().catch(e => { console.error('FAILED', e.message.slice(0, 600)); process.exit(1); });
