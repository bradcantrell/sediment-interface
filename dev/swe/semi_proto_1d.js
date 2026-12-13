// The semi-implicit free surface in one dimension, the trial behind the choice made for the page (stage 2, option B): node dev/swe/semi_proto_1d.js
// Bump with a jump, weirs and dam breaks at short and long steps, with three kinds of advection (sd: Stelling and Duinmeijer, mom, sl: semi-Lagrangian as the page has).
const G = 9.81;
function make(o) {
  const n = o.n, dx = o.dx, z = o.z, S = { n, dx, z, eta: new Float64Array(n), u: new Float64Array(n + 1), adv: o.adv || 'sd', manning: o.manning || 0, qIn: o.qIn || 0, etaOut: o.etaOut, time: 0 };
  // faces f = 0..n: face f lies between cell f-1 and cell f. face 0 = west edge, face n = east edge
  const H = new Float64Array(n + 1), Fu = new Float64Array(n + 1), a = new Float64Array(n + 1), q = new Float64Array(n + 1);
  const lo = new Float64Array(n), di = new Float64Array(n), up = new Float64Array(n), rhs = new Float64Array(n);
  const zf = (f) => f === 0 ? z[0] : f === n ? z[n - 1] : Math.max(z[f - 1], z[f]);
  const etaAt = (c) => c < 0 ? S.eta[0] : c >= n ? (S.etaOut != null ? S.etaOut : S.eta[n - 1]) : S.eta[c];
  S.step = (dt) => {
    const { eta, u } = S, h = (c) => Math.max(0, etaAt(c) - (c < 0 ? z[0] : c >= n ? z[n - 1] : z[c]));
    for (let f = 0; f <= n; f++) { const eL = etaAt(f - 1), eR = etaAt(f); H[f] = Math.max(0, (u[f] > 0 ? eL : u[f] < 0 ? eR : Math.max(eL, eR)) - zf(f)); q[f] = H[f] * u[f]; }
    if (S.etaOut == null) { H[n] = 0; }
    // west edge: discharge given
    H[0] = Math.max(h(0), 1e-6); u[0] = S.qIn / H[0]; q[0] = S.qIn;
    // explicit advection
    for (let f = 1; f <= n; f++) {
      if (f === n && S.etaOut == null) { Fu[f] = 0; continue; }
      if (H[f] <= 0) { Fu[f] = 0; continue; }
      let ad = 0;
      if (S.adv === 'sl') { // semi-Lagrangian, linear
        const x = f - u[f] * dt / dx, i0 = Math.max(0, Math.min(n - 1, Math.floor(x))), t = Math.max(0, Math.min(1, x - i0)); Fu[f] = u[i0] * (1 - t) + u[Math.min(n, i0 + 1)] * t; continue;
      }
      const qc0 = 0.5 * (q[f - 1] + q[f]), qc1 = f < n ? 0.5 * (q[f] + q[f + 1]) : q[f], Hb = Math.max(1e-4, 0.5 * (h(f - 1) + h(f)));
      const uW = u[f - 1], uE = f < n ? u[f + 1] : u[f];
      if (u[f] >= 0) {
        const mom = qc0 > 0 ? qc0 * (u[f] - uW) / (Hb * dx) : 0, en = 0.5 * (u[f] + uW) * (u[f] - uW) / dx;
        ad = S.adv === 'sd' ? (u[f] > uW && uW >= 0 ? en : mom) : mom;
      } else {
        const mom = qc1 < 0 ? qc1 * (uE - u[f]) / (Hb * dx) : 0, en = 0.5 * (u[f] + uE) * (uE - u[f]) / dx;
        ad = S.adv === 'sd' ? (u[f] < uE && uE <= 0 ? en : mom) : mom;
      }
      Fu[f] = u[f] - dt * ad;
    }
    // the surface: tridiagonal
    const k = G * dt * dt / (dx * dx);
    for (let f = 1; f <= n; f++) { const gam = S.manning > 0 && H[f] > 0 ? G * S.manning * S.manning * Math.abs(u[f]) / Math.pow(H[f], 4 / 3) : 0; a[f] = H[f] / (1 + dt * gam); Fu[f] = Fu[f]; S._g = gam; H[f] = a[f]; }
    for (let i = 0; i < n; i++) {
      const aw = i > 0 ? k * H[i] : 0, ae = (i < n - 1 || S.etaOut != null) ? k * H[i + 1] : 0;
      lo[i] = -aw; up[i] = i < n - 1 ? -ae : 0; di[i] = 1 + aw + ae;
      rhs[i] = eta[i] - dt / dx * (H[i + 1] * Fu[i + 1] - (i > 0 ? H[i] * Fu[i] : S.qIn));
      if (i === n - 1 && S.etaOut != null) rhs[i] += ae * S.etaOut;
    }
    for (let i = 1; i < n; i++) { const m = lo[i] / di[i - 1]; di[i] -= m * up[i - 1]; rhs[i] -= m * rhs[i - 1]; }
    eta[n - 1] = rhs[n - 1] / di[n - 1]; for (let i = n - 2; i >= 0; i--) eta[i] = (rhs[i] - up[i] * eta[i + 1]) / di[i];
    for (let f = 1; f <= n; f++) { if (H[f] <= 0) { u[f] = 0; continue; } const gam = S.manning > 0 ? G * S.manning * S.manning * Math.abs(u[f]) / Math.pow(Math.max(1e-4, H[f]), 4 / 3) : 0;
      u[f] = (Fu[f] - G * dt / dx * (etaAt(f) - eta[f - 1])) ; }
    let neg = 0; for (let i = 0; i < n; i++) if (eta[i] < z[i]) { neg++; eta[i] = z[i]; }
    S.neg = (S.neg || 0) + neg; S.time += dt;
  };
  S.h = (i) => Math.max(0, S.eta[i] - z[i]);
  return S;
}
const bump = (x) => (x > 8 && x < 12 ? 0.2 - 0.05 * (x - 10) * (x - 10) : 0);
function bumpCase(q, hOut, adv, cflWave) {
  const n = 250, dx = 0.1, z = Float64Array.from({ length: n }, (_, i) => bump((i + 0.5) * dx)), S = make({ n, dx, z, adv, qIn: q, etaOut: hOut });
  S.eta.fill(hOut); const dt = cflWave * dx / Math.sqrt(G * hOut);
  for (let t = 0; t < 400; t += dt) S.step(dt);
  const fr = (f) => { const h = 0.5 * (S.h(f - 1) + S.h(f)); return S.u[f] / Math.sqrt(G * h); };
  let jump = 0; for (let f = 100; f < n - 1; f++) if (fr(f) > 1 && fr(f + 1) < 1) jump = f * dx;
  let qe = 0; for (let f = 5; f < 95; f++) qe = Math.max(qe, Math.abs(S.u[f] * Math.max(S.eta[f - 1], S.eta[f]) / q - 1));
  const H0 = S.eta[20] + Math.pow(q / S.h(20), 2) / (2 * G); let He = 0; for (let i = 5; i < 245; i++) He = Math.max(He, Math.abs((S.eta[i] + Math.pow(0.5 * (S.u[i] + S.u[i + 1]), 2) / (2 * G)) / H0 - 1));
  return { adv, cflWave, dt: +dt.toFixed(3), jump: +jump.toFixed(2), crest: +S.h(100).toFixed(3), up: +S.h(20).toFixed(3), headErr: +(He * 100).toFixed(2), neg: S.neg, maxCflU: +(Math.max(...S.u) * dt / dx).toFixed(2) };
}

module.exports = { make, G };
if (require.main === module) {
// weir, vertical faces and ramped: head 0.664 for q = 0.923
for (const adv of ['sd', 'mom', 'sl']) for (const ramp of [0, 10]) for (const dt of [0.1, 0.5, 1.6]) {
  const n = 160, dx = 2.5, crest = (x) => { const d = Math.abs(x - 253.75) - 3.75; return d <= 0 ? 1.6 : ramp > 0 ? Math.max(0, 1.6 * (1 - d / ramp)) : 0; };
  const z = Float64Array.from({ length: n }, (_, i) => -2.25 + crest((i + 0.5) * dx)), S = make({ n, dx, z, adv, qIn: 0.923, etaOut: -1.2 }); S.eta.fill(-1.2);
  for (let t = 0; t < 3000; t += dt) S.step(dt);
  console.log('weir', adv, ramp ? 'ramped' : 'vertical', 'dt', dt, 'head', (S.eta[60] + 0.65).toFixed(3), 'crest depth', S.h(101).toFixed(3), 'q below', (S.u[140] * S.h(140)).toFixed(3), 'neg', S.neg);
}
// dam breaks: Stoker (wet) and Ritter (dry), L = 100, t = 6
for (const adv of ['sd', 'sl']) for (const hR of [0.5, 0]) for (const dt of [0.02, 0.1, 0.4]) {
  const n = 400, dx = 0.25, hL = hR ? 2 : 1, S = make({ n, dx, z: new Float64Array(n), adv, qIn: 0 }); for (let i = 0; i < n; i++) S.eta[i] = (i + 0.5) * dx < 50 ? hL : hR;
  let v0 = 0; for (let i = 0; i < n; i++) v0 += S.eta[i];
  for (let t = 0; t < 6 - 1e-9; t += dt) S.step(dt);
  const cL = Math.sqrt(G * hL); let exact;
  if (hR) { let lo = hR, hi = hL; for (let q = 0; q < 80; q++) { const hm = 0.5 * (lo + hi), um = 2 * (cL - Math.sqrt(G * hm)), us = (hm - hR) * Math.sqrt(G * (hm + hR) / (2 * hm * hR)); if (um > us) lo = hm; else hi = hm; }
    const hm = 0.5 * (lo + hi), um = 2 * (cL - Math.sqrt(G * hm)), sh = hm * um / (hm - hR); exact = (x) => { const s = (x - 50) / 6; return s < -cL ? hL : s < um - Math.sqrt(G * hm) ? Math.pow(2 * cL - s, 2) / (9 * G) : s < sh ? hm : hR; }; }
  else exact = (x) => { const s = (x - 50) / 6; return s < -cL ? hL : s < 2 * cL ? Math.pow(2 * cL - s, 2) / (9 * G) : 0; };
  let err = 0, v1 = 0, front = 0; for (let i = 0; i < n; i++) { err += Math.abs(S.h(i) - exact((i + 0.5) * dx)); v1 += S.eta[i]; if (S.h(i) > (hR ? 0.8 : 0.02)) front = (i + 1) * dx; }
  console.log('dam break', hR ? 'wet' : 'dry', adv, 'dt', dt, 'waveCFL', (dt * cL / dx).toFixed(1), 'err mm', (1000 * err / n).toFixed(1), 'front', front.toFixed(1), hR ? '(75.0)' : '(87.6)', 'vol', (v1 / v0 - 1).toExponential(1), 'neg', S.neg);
}
console.log('a jump below a bump: jump at 11.67 m, crest depth 0.149, upstream depth 0.413');
for (const adv of ['sd', 'mom', 'sl']) for (const c of [0.5, 2, 5]) console.log(JSON.stringify(bumpCase(0.18, 0.33, adv, c)));
}
