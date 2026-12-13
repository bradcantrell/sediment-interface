// The free-surface solver (flow_swe.js) against cases with known answers. Offline: node dev/swe/swe_checks.js
const SWE = require('../../flow_swe.js'), G = 9.81;
let fails = 0;
const check = (ok, name, detail) => { console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  — ' + detail : '')); if (!ok) fails++; };
const channel = (nx, len, zf, opt) => { const ny = 3, z = new Float64Array(nx * ny), dx = len / nx; for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) z[i + nx * j] = zf((i + 0.5) * dx); return SWE.create(Object.assign({ nx, ny, cell: dx, z, manning: 0 }, opt || {})); };
const row = (S, a) => Array.from({ length: S.nx }, (_, i) => a[i + S.nx]);

// 1. still water over rough ground with islands stays still
{ const nx = 60, ny = 40, z = new Float64Array(nx * ny); let seed = 5; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let c = 0; c < nx * ny; c++) z[c] = rnd() * 2 - 1.2 + (c % 97 === 0 ? 3 : 0);
  z[10 + nx * 10] = NaN; z[11 + nx * 10] = NaN;
  const S = SWE.create({ nx, ny, cell: 2, z, manning: 0.03 }); S.fill(0.5); const v0 = S.volume();
  for (let q = 0; q < 300; q++) S.step();
  let m = 0; for (let c = 0; c < nx * ny; c++) if (S.h[c] > S.hmin) m = Math.max(m, Math.hypot(S.hu[c], S.hv[c]) / S.h[c]);
  check(m < 1e-10 && Math.abs(S.volume() / v0 - 1) < 1e-12, 'still water over rough ground, islands and holes stays still', `fastest speed after 300 steps ${m.toExponential(1)} m/s; volume kept to ${Math.abs(S.volume() / v0 - 1).toExponential(1)}`); }

// 2. a dam break onto a wet bed (Stoker): rarefaction, plateau and bore
{ const hL = 2, hR = 0.5, L = 100, nx = 400, t = 6, S = channel(nx, L, () => 0);
  for (let c = 0; c < S.h.length; c++) S.h[c] = (c % nx + 0.5) * L / nx < L / 2 ? hL : hR;
  S.advance(t);
  const cL = Math.sqrt(G * hL); let lo = hR, hi = hL;
  for (let q = 0; q < 80; q++) { const hm = 0.5 * (lo + hi), um = 2 * (cL - Math.sqrt(G * hm)), us = (hm - hR) * Math.sqrt(G * (hm + hR) / (2 * hm * hR)); if (um > us) lo = hm; else hi = hm; }
  const hm = 0.5 * (lo + hi), um = 2 * (cL - Math.sqrt(G * hm)), sh = hm * um / (hm - hR);
  const exact = (x) => { const s = (x - L / 2) / t; return s < -cL ? hL : s < um - Math.sqrt(G * hm) ? Math.pow(2 * cL - s, 2) / (9 * G) : s < sh ? hm : hR; };
  const h = row(S, S.h); let err = 0, bore = 0; for (let i = 0; i < nx; i++) { err += Math.abs(h[i] - exact((i + 0.5) * L / nx)); if (h[i] > 0.5 * (hm + hR)) bore = (i + 1) * L / nx; }
  err /= nx;
  check(err < 0.01 && Math.abs(bore - (L / 2 + sh * t)) < 1, 'a dam break onto a wet bed: the bore and the plateau are where Stoker\'s solution has them', `mean error ${(err * 1000).toFixed(1)} mm of depth; plateau ${hm.toFixed(3)} m; bore at ${bore.toFixed(1)} m against ${(L / 2 + sh * t).toFixed(1)}`); }

// 3. a dam break onto a dry bed (Ritter)
{ const h0 = 1, L = 100, nx = 400, t = 6, S = channel(nx, L, () => 0);
  for (let c = 0; c < S.h.length; c++) S.h[c] = (c % nx + 0.5) * L / nx < L / 2 ? h0 : 0;
  const v0 = S.volume(); S.advance(t);
  const c0 = Math.sqrt(G * h0), exact = (x) => { const s = (x - L / 2) / t; return s < -c0 ? h0 : s < 2 * c0 ? Math.pow(2 * c0 - s, 2) / (9 * G) : 0; };
  const h = row(S, S.h); let err = 0, neg = 0; for (let i = 0; i < nx; i++) { err += Math.abs(h[i] - exact((i + 0.5) * L / nx)); if (h[i] < 0) neg++; }
  err /= nx;
  check(err < 0.01 && neg === 0 && Math.abs(S.volume() / v0 - 1) < 1e-12, 'a dam break onto a dry bed follows Ritter\'s solution, with no negative depth', `mean error ${(err * 1000).toFixed(1)} mm; volume kept to ${Math.abs(S.volume() / v0 - 1).toExponential(1)}`); }

// 4 and 5. steady flow over a bump (Goutal and Maurel's cases): slow all the way, and through a jump
const bump = (x) => (x > 8 && x < 12 ? 0.2 - 0.05 * (x - 10) * (x - 10) : 0);
const overBump = (q, hOut, T) => { const nx = 250, L = 25, S = channel(nx, L, bump);
  S.setOpenings([{ edge: 'W', kind: 'in', q: q * 3 * L / nx }, { edge: 'E', kind: 'out', level: hOut }]); S.fill(hOut); S.advance(T); return S; };
{ const q = 4.42, S = overBump(q, 2, 200), nx = S.nx, h = row(S, S.h), hu = row(S, S.hu);
  let qe = 0, He = 0; const H0 = q * q / (2 * G * 4) + 2;
  for (let i = 5; i < nx - 5; i++) { qe = Math.max(qe, Math.abs(hu[i] / q - 1)); He = Math.max(He, Math.abs((hu[i] * hu[i] / (2 * G * h[i] * h[i]) + h[i] + bump((i + 0.5) * 0.1)) / H0 - 1)); }
  const dip = 2 - Math.min(...h.map((v, i) => v + bump((i + 0.5) * 0.1)));
  check(qe < 0.005 && He < 0.005 && dip > 0.05, 'slow flow over a bump: the same discharge and the same head all along, the surface dipping over the crest', `discharge within ${(qe * 100).toFixed(2)}%, head within ${(He * 100).toFixed(2)}%; the surface dips ${(dip * 100).toFixed(1)} cm; in ${S.inQ.toFixed(3)} and out ${S.outQ.toFixed(3)} m3/s`); }
{ const q = 0.18, S = overBump(q, 0.33, 300), nx = S.nx, h = row(S, S.h), hu = row(S, S.hu), fr = h.map((v, i) => hu[i] / v / Math.sqrt(G * v));
  let jump = 0; for (let i = 100; i < nx - 1; i++) if (fr[i] > 1 && fr[i + 1] < 1) jump = (i + 1) * 0.1;
  let qe = 0; for (let i = 5; i < 100; i++) qe = Math.max(qe, Math.abs(hu[i] / q - 1));
  const hc = Math.cbrt(q * q / G), crest = h[100];
  check(Math.abs(jump - 11.67) < 0.2 && fr[60] < 1 && fr[110] > 1 && fr[200] < 1 && qe < 0.01 && Math.abs(crest / hc - 1) < 0.05, 'a jump below a bump: slow, fast, and slow again, the jump where the reference solution has it',
    `jump at ${jump.toFixed(2)} m (11.67); Froude ${fr[60].toFixed(2)} before, ${fr[110].toFixed(2)} on the lee, ${fr[200].toFixed(2)} after; depth at the crest ${crest.toFixed(3)} m, critical ${hc.toFixed(3)}`); }

// 6. water sloshing in a bowl (Thacker's planar solution): a shoreline that moves, wetting and drying
{ const nx = 120, L = 4, a = 1, h0 = 0.1, sg = 0.5, w = Math.sqrt(2 * G * h0) / a, z = new Float64Array(nx * nx), dx = L / nx, xy = (i) => (i + 0.5) * dx - L / 2;
  for (let j = 0; j < nx; j++) for (let i = 0; i < nx; i++) z[i + nx * j] = -h0 * (1 - (xy(i) * xy(i) + xy(j) * xy(j)) / (a * a));
  const S = SWE.create({ nx, ny: nx, cell: dx, z, manning: 0 });
  const exact = (i, j, t) => Math.max(0, sg * h0 / (a * a) * (2 * xy(i) * Math.cos(w * t) + 2 * xy(j) * Math.sin(w * t) - sg) - z[i + nx * j]);
  for (let j = 0; j < nx; j++) for (let i = 0; i < nx; i++) { const c = i + nx * j; S.h[c] = exact(i, j, 0); S.hu[c] = 0; S.hv[c] = S.h[c] * sg * w; }
  const v0 = S.volume(), T = 2 * Math.PI / w; S.advance(T);
  let err = 0, sum = 0, neg = 0, bad = 0; for (let j = 0; j < nx; j++) for (let i = 0; i < nx; i++) { const c = i + nx * j, e = exact(i, j, T); err += Math.abs(S.h[c] - e); sum += e; if (S.h[c] < 0) neg++; if (!isFinite(S.h[c] + S.hu[c])) bad++; }
  check(err / sum < 0.08 && neg === 0 && bad === 0 && Math.abs(S.volume() / v0 - 1) < 1e-10, 'water sloshing once round a bowl comes back to where it started, the shoreline wetting and drying', `depth error ${(100 * err / sum).toFixed(1)}% of the water after one turn (${T.toFixed(2)} s, ${S.steps} steps); volume kept to ${Math.abs(S.volume() / v0 - 1).toExponential(1)}`); }

// 7. a round dam break stays round
{ const nx = 101, S = SWE.create({ nx, ny: nx, cell: 0.5, manning: 0 });
  for (let j = 0; j < nx; j++) for (let i = 0; i < nx; i++) S.h[i + nx * j] = Math.hypot(i - 50, j - 50) < 12 ? 2 : 0.5;
  S.advance(1.5); let asym = 0; for (let j = 0; j < nx; j++) for (let i = 0; i < nx; i++) asym = Math.max(asym, Math.abs(S.h[i + nx * j] - S.h[j + nx * i]), Math.abs(S.h[i + nx * j] - S.h[(100 - i) + nx * j]));
  check(asym < 1e-9, 'a round dam break stays the same in x and y and mirrored', `largest difference ${asym.toExponential(1)} m`); }

// 8. a weir across a channel: the water backs up behind it (what the lid cannot do), and the discharge passes.
// A broad-crested weir passes q = 1.705 H^1.5 per metre of crest. With sloping faces the head must be that;
// with vertical faces it is known to come out too high (flow_swe.js, "Known limit"), which is only reported.
{ const nx = 160, ny = 30, dx = 2.5, Q = 60, wide = (ny - 4) * dx, H = Math.pow(Q / wide / 1.705, 2 / 3);
  const weir = (ramp) => { const z = new Float64Array(nx * ny), crest = (x) => { const d = Math.abs(x - 253.75) - 3.75; return d <= 0 ? 1.6 : ramp > 0 ? Math.max(0, 1.6 * (1 - d / ramp)) : 0; };
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) z[i + nx * j] = -2.25 + crest((i + 0.5) * dx) + (j < 2 || j >= ny - 2 ? 4 : 0);
    const S = SWE.create({ nx, ny, cell: dx, z, manning: 0.03 }); S.setOpenings([{ edge: 'W', kind: 'in', q: Q }, { edge: 'E', kind: 'out', level: -1.2 }]); S.fill(-1.2);
    const t0 = Date.now(); S.advance(1800);
    const eta = (i) => S.h[i + nx * 15] + z[i + nx * 15], q = (i) => { let s = 0; for (let j = 0; j < ny; j++) s += S.hu[i + nx * j] * dx; return s; };
    return { head: eta(60) + 0.65, above: eta(80), below: eta(130), q1: q(50), q2: q(140), steps: S.steps, ms: (Date.now() - t0) / S.steps }; };
  const r = weir(10), st = weir(0);
  check(Math.abs(r.q1 / Q - 1) < 0.02 && Math.abs(r.q2 / Q - 1) < 0.02 && r.above > r.below + 0.3 && Math.abs(r.head / H - 1) < 0.1, 'a weir backs the water up behind it by the head the weir formula gives, and the whole discharge goes over',
    `surface ${r.above.toFixed(2)} m above the weir, ${r.below.toFixed(2)} m below; head over the crest ${r.head.toFixed(2)} m, the formula gives ${H.toFixed(2)}; discharge ${r.q1.toFixed(1)} and ${r.q2.toFixed(1)} of ${Q} m3/s; ${r.steps} steps for 30 min, ${r.ms.toFixed(2)} ms each`);
  console.log(`  (the same weir with vertical faces: head ${st.head.toFixed(2)} m, ${((st.head / H - 1) * 100).toFixed(0)}% too high; discharge ${st.q2.toFixed(1)})`); }

// cost at the page's grids (a plain channel with a flow in it)
for (const k of [1, 2, 4]) { const nx = 162 * k - 2, ny = 92 * k - 2, dx = 400 / nx, z = new Float64Array(nx * ny).fill(-3);
  const S = SWE.create({ nx, ny, cell: dx, z }); S.setOpenings([{ edge: 'W', kind: 'in', q: 150 }, { edge: 'E', kind: 'out', level: 0 }]); S.fill(0);
  for (let q = 0; q < 5; q++) S.step(); const t0 = process.hrtime.bigint(); let dt = 0; const N = k === 4 ? 10 : 40; for (let q = 0; q < N; q++) dt = S.step();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / N;
  console.log(`  (${nx} by ${ny}, 3 m deep, cells of ${dx.toFixed(2)} m: ${ms.toFixed(1)} ms a step on the CPU, a step is ${dt.toFixed(3)} s of the river's time)`); }
console.log(fails ? `SWE FAIL — ${fails}` : 'SWE PASS');
process.exit(fails ? 1 : 0);
