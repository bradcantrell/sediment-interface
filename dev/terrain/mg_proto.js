// Offline test: conjugate gradient on the river's real pressure systems with a multigrid preconditioner
// built by aggregation (2 x 2 cells into one, Galerkin), against plain Jacobi-preconditioned CG.
const fs = require('fs');
const dec = (s) => new Float64Array(Uint8Array.from(Buffer.from(s, 'base64')).buffer);
function load(f) { const d = JSON.parse(fs.readFileSync(f)); return { nx: d.nx, ny: d.ny, D: dec(d.Adiag), ax: dec(d.Ax), ay: dec(d.Ay), act: dec(d.active), b: dec(d.b), iters: d.iters }; }
function level(nx, ny) { const n = (nx + 2) * (ny + 2); return { nx, ny, W: nx + 2, D: new Float64Array(n), ax: new Float64Array(n), ay: new Float64Array(n), x: new Float64Array(n), r: new Float64Array(n), t: new Float64Array(n), inv: new Float64Array(n) }; }
function build(A) {
  const L0 = level(A.nx, A.ny); const W = L0.W;
  for (let j = 1; j <= A.ny; j++) for (let i = 1; i <= A.nx; i++) { const c = i + j * W; if (!A.act[c]) continue; L0.D[c] = A.D[c]; if (i < A.nx && A.act[c + 1]) L0.ax[c] = A.ax[c]; if (j < A.ny && A.act[c + W]) L0.ay[c] = A.ay[c]; }
  const Ls = [L0];
  while (Math.min(Ls[Ls.length - 1].nx, Ls[Ls.length - 1].ny) > 4) {
    const F = Ls[Ls.length - 1], C = level(Math.ceil(F.nx / 2), Math.ceil(F.ny / 2)), FW = F.W, CW = C.W;
    for (let j = 1; j <= F.ny; j++) for (let i = 1; i <= F.nx; i++) {
      const c = i + j * FW; if (!(F.D[c] > 0)) continue;
      const I = (i + 1) >> 1, J = (j + 1) >> 1, k = I + J * CW;
      C.D[k] += F.D[c];
      if (F.ax[c] !== 0) { if (((i + 2) >> 1) === I) C.D[k] += 2 * F.ax[c]; else C.ax[k] += F.ax[c]; }
      if (F.ay[c] !== 0) { if (((j + 2) >> 1) === J) C.D[k] += 2 * F.ay[c]; else C.ay[k] += F.ay[c]; }
    }
    Ls.push(C);
  }
  for (const L of Ls) for (let c = 0; c < L.D.length; c++) L.inv[c] = L.D[c] > 0 ? 1 / L.D[c] : 0;
  return Ls;
}
function resid(L, x, b, r) { const W = L.W; for (let j = 1; j <= L.ny; j++) for (let i = 1; i <= L.nx; i++) { const c = i + j * W; r[c] = L.D[c] > 0 ? b[c] - (L.D[c] * x[c] + L.ax[c] * x[c + 1] + L.ax[c - 1] * x[c - 1] + L.ay[c] * x[c + W] + L.ay[c - W] * x[c - W]) : 0; } }
// smoothers on x for A x = b
function jacobi(L, x, b, w, n) { const W = L.W, t = L.t; for (let s = 0; s < n; s++) { resid(L, x, b, t); for (let c = 0; c < x.length; c++) x[c] += w * t[c] * L.inv[c]; } }
function rbgs(L, x, b, order) { const W = L.W; for (const col of order) for (let j = 1; j <= L.ny; j++) for (let i = 1 + ((j + col) & 1); i <= L.nx; i += 2) { const c = i + j * W; if (L.D[c] > 0) x[c] = (b[c] - (L.ax[c] * x[c + 1] + L.ax[c - 1] * x[c - 1] + L.ay[c] * x[c + W] + L.ay[c - W] * x[c - W])) * L.inv[c]; } }
function vcycle(Ls, l, b, opt) {
  const L = Ls[l], x = L.x; x.fill(0);
  const pre = () => opt.sm === 'jac' ? jacobi(L, x, b, opt.w, opt.nu) : (() => { for (let s = 0; s < opt.nu; s++) rbgs(L, x, b, [0, 1]); })();
  const post = () => opt.sm === 'jac' ? jacobi(L, x, b, opt.w, opt.nu) : (() => { for (let s = 0; s < opt.nu; s++) rbgs(L, x, b, [1, 0]); })();
  if (l === Ls.length - 1) { for (let s = 0; s < 30; s++) { rbgs(L, x, b, [0, 1]); } for (let s = 0; s < 30; s++) rbgs(L, x, b, [1, 0]); return x; }
  pre();
  resid(L, x, b, L.r);
  const C = Ls[l + 1], bc = C.r === undefined ? null : (C.bb || (C.bb = new Float64Array(C.D.length))); bc.fill(0);
  for (let j = 1; j <= L.ny; j++) for (let i = 1; i <= L.nx; i++) bc[((i + 1) >> 1) + ((j + 1) >> 1) * C.W] += L.r[i + j * L.W];
  const xc = vcycle(Ls, l + 1, bc, opt);
  for (let j = 1; j <= L.ny; j++) for (let i = 1; i <= L.nx; i++) { const c = i + j * L.W; if (L.D[c] > 0) x[c] += opt.over * xc[((i + 1) >> 1) + ((j + 1) >> 1) * C.W]; }
  post();
  return x;
}
function pcg(Ls, b, precon, tol, maxIt) {
  const L = Ls[0], n = L.D.length, p = new Float64Array(n), r = Float64Array.from(b), z = new Float64Array(n), s = new Float64Array(n), q = new Float64Array(n);
  for (let c = 0; c < n; c++) if (!(L.D[c] > 0)) r[c] = 0;
  const rmaxOf = () => { let m = 0; for (let c = 0; c < n; c++) { const a = Math.abs(r[c]); if (a > m) m = a; } return m; };
  let rho = 0; precon(r, z); for (let c = 0; c < n; c++) { s[c] = z[c]; rho += r[c] * z[c]; }
  let it = 0;
  for (it = 1; it <= maxIt; it++) {
    const W = L.W; let sq = 0;
    for (let j = 1; j <= L.ny; j++) for (let i = 1; i <= L.nx; i++) { const c = i + j * W; if (!(L.D[c] > 0)) { q[c] = 0; continue; } const y = L.D[c] * s[c] + L.ax[c] * s[c + 1] + L.ax[c - 1] * s[c - 1] + L.ay[c] * s[c + W] + L.ay[c - W] * s[c - W]; q[c] = y; sq += s[c] * y; }
    const al = rho / sq; for (let c = 0; c < n; c++) { p[c] += al * s[c]; r[c] -= al * q[c]; }
    if (rmaxOf() <= tol) break;
    precon(r, z); let rn = 0; for (let c = 0; c < n; c++) rn += r[c] * z[c];
    const be = rn / rho; rho = rn; for (let c = 0; c < n; c++) s[c] = z[c] + be * s[c];
  }
  return it;
}
for (const f of process.argv.slice(2)) {
  const A = load(f), Ls = build(A); let bmax = 0; for (const v of A.b) bmax = Math.max(bmax, Math.abs(v));
  console.log(`\n${f}: ${A.nx} x ${A.ny}, ${Ls.length} levels, |b| max ${bmax.toFixed(3)}; the page used ${A.iters} iterations (warm start)`);
  const run = (name, precon, maxIt) => { const t = Date.now(); const it = pcg(Ls, A.b, precon, 1e-3, maxIt); const ms = Date.now() - t; console.log(`  ${name}: ${it}${it > maxIt ? '+' : ''} iterations, ${ms} ms, ${(ms / Math.min(it, maxIt)).toFixed(1)} ms each`); };
  run('Jacobi CG (cold)', (r, z) => { for (let c = 0; c < r.length; c++) z[c] = r[c] * Ls[0].inv[c]; }, 3000);
  for (const opt of [{ sm: 'rb', nu: 1, over: 1 }, { sm: 'rb', nu: 1, over: 1.6 }, { sm: 'rb', nu: 2, over: 1.6 }, { sm: 'jac', nu: 2, w: 0.8, over: 1.6 }, { sm: 'jac', nu: 3, w: 0.8, over: 1.8 }])
    run(`MG CG (cold) ${JSON.stringify(opt)}`, (r, z) => { const x = vcycle(Ls, 0, r, opt); z.set(x); }, 300);
}
