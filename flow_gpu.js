// The river's pressure solve on a graphics card (WebGPU). Roadmap step 1c, 2026-12-12.
//
//   const levels = FLOWGPU.buildLevels(nx, ny, D, ax, ay)      // on the CPU: the multigrid levels of A
//   const S = FLOWGPU.create(device)                            // the pipelines
//   S.setLevels(levels)                                         // A, on the card
//   const out = await S.solve(b, p0, iterations)                // { p: Float32Array, residual }
//
// A is the river's matrix (model.js, macRebuild): for cell c = i + j * (nx + 2), i and j from 1, D[c] its
// diagonal (0 where the cell is not water), ax[c] its coupling to the cell east of it, ay[c] to the one south.
// The method is the one model.js runs on the CPU for the finer grids (mgBuild, mgCycle), and is checked against
// it: conjugate gradient, preconditioned by one multigrid cycle over levels made by 2 x 2 aggregation, with
// red-black Gauss-Seidel before and after the coarse correction in opposite colour order.
//
// Everything of one solve is encoded into one submission and runs on the card with nothing read back in
// between: the scalars conjugate gradient needs (r.z, s.As) are summed on the card and read there by the next
// pass. So the number of iterations is given, not found: the caller reads the residual that comes back and
// asks for more or fewer next time. Numbers on the card are 32-bit.
const FLOWGPU = (() => {
  const OVER = 1.6, COARSEST = 4, COARSE_SWEEPS = 12;

  // The levels, as model.js builds them (mgBuild): kept in one place once the river's step is on the card.
  function buildLevels(nx, ny, D, ax, ay) {
    const mk = (nx, ny) => { const n = (nx + 2) * (ny + 2); return { nx, ny, W: nx + 2, D: new Float64Array(n), ax: new Float64Array(n), ay: new Float64Array(n) }; };
    const L0 = mk(nx, ny); L0.D.set(D); L0.ax.set(ax); L0.ay.set(ay);
    const Ls = [L0];
    while (Math.min(Ls[Ls.length - 1].nx, Ls[Ls.length - 1].ny) > COARSEST) {
      const F = Ls[Ls.length - 1], C = mk(Math.ceil(F.nx / 2), Math.ceil(F.ny / 2)), FW = F.W, CW = C.W;
      for (let j = 1; j <= F.ny; j++) for (let i = 1; i <= F.nx; i++) {
        const c = i + j * FW; if (!(F.D[c] > 0)) continue;
        const I = (i + 1) >> 1, J = (j + 1) >> 1, k = I + J * CW;
        C.D[k] += F.D[c];
        if (F.ax[c] !== 0) { if (((i + 2) >> 1) === I) C.D[k] += 2 * F.ax[c]; else C.ax[k] += F.ax[c]; }
        if (F.ay[c] !== 0) { if (((j + 2) >> 1) === J) C.D[k] += 2 * F.ay[c]; else C.ay[k] += F.ay[c]; }
      }
      Ls.push(C);
    }
    return Ls;
  }

  // ── shaders ──
  // Every pass has the same first bindings: its numbers (P), and the level's matrix.
  const HEAD = `
struct Params { nx: u32, ny: u32, w: u32, k: u32, over: f32, pad0: f32, pad1: f32, pad2: f32 }
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> D: array<f32>;
@group(0) @binding(2) var<storage, read> AX: array<f32>;
@group(0) @binding(3) var<storage, read> AY: array<f32>;
fn cell(g: vec3<u32>) -> u32 { return (g.x + 1u) + (g.y + 1u) * P.w; }
fn inside(g: vec3<u32>) -> bool { return g.x < P.nx && g.y < P.ny; }
`;
  const SRC = {
    // one colour of a Gauss-Seidel sweep on X for A X = B (P.k is the colour)
    sweep: HEAD + `
@group(0) @binding(4) var<storage, read_write> X: array<f32>;
@group(0) @binding(5) var<storage, read> B: array<f32>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  if (!inside(g) || ((g.x + g.y + P.k) & 1u) != 0u) { return; }
  let c = cell(g); let d = D[c];
  if (d <= 0.0) { return; }
  X[c] = (B[c] - (AX[c] * X[c + 1u] + AX[c - 1u] * X[c - 1u] + AY[c] * X[c + P.w] + AY[c - P.w] * X[c - P.w])) / d;
}`,
    // the residual of this level, summed over each 2 x 2 block, is the next level's right-hand side; the next
    // level's X starts from zero. Dispatched over the coarse cells; P is the fine level's, P.k the coarse width.
    restrict: HEAD + `
@group(0) @binding(4) var<storage, read> X: array<f32>;
@group(0) @binding(5) var<storage, read> B: array<f32>;
@group(0) @binding(6) var<storage, read_write> BC: array<f32>;
@group(0) @binding(7) var<storage, read_write> XC: array<f32>;
fn res(i: u32, j: u32) -> f32 {
  if (i > P.nx || j > P.ny) { return 0.0; }
  let c = i + j * P.w; let d = D[c];
  if (d <= 0.0) { return 0.0; }
  return B[c] - (d * X[c] + AX[c] * X[c + 1u] + AX[c - 1u] * X[c - 1u] + AY[c] * X[c + P.w] + AY[c - P.w] * X[c - P.w]);
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let I = g.x + 1u; let J = g.y + 1u;
  if (2u * I - 1u > P.nx || 2u * J - 1u > P.ny) { return; }
  let k = I + J * P.k;
  BC[k] = res(2u * I - 1u, 2u * J - 1u) + res(2u * I, 2u * J - 1u) + res(2u * I - 1u, 2u * J) + res(2u * I, 2u * J);
  XC[k] = 0.0;
}`,
    // the coarse level's X, scaled, is added to this level's
    prolong: HEAD + `
@group(0) @binding(4) var<storage, read_write> X: array<f32>;
@group(0) @binding(5) var<storage, read> XC: array<f32>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  if (!inside(g)) { return; }
  let c = cell(g);
  if (D[c] <= 0.0) { return; }
  X[c] = X[c] + P.over * XC[((g.x + 2u) >> 1u) + ((g.y + 2u) >> 1u) * P.k];
}`,
    // R = B - A X, and Z = 0 (the start of a solve: X is the pressure it starts from)
    residual: HEAD + `
@group(0) @binding(4) var<storage, read> X: array<f32>;
@group(0) @binding(5) var<storage, read> B: array<f32>;
@group(0) @binding(6) var<storage, read_write> R: array<f32>;
@group(0) @binding(7) var<storage, read_write> Z: array<f32>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  if (!inside(g)) { return; }
  let c = cell(g); let d = D[c]; Z[c] = 0.0;
  if (d <= 0.0) { R[c] = 0.0; return; }
  R[c] = B[c] - (d * X[c] + AX[c] * X[c + 1u] + AX[c - 1u] * X[c - 1u] + AY[c] * X[c + P.w] + AY[c - P.w] * X[c - P.w]);
}`,
    // Q = A S
    matvec: HEAD + `
@group(0) @binding(4) var<storage, read> S: array<f32>;
@group(0) @binding(5) var<storage, read_write> Q: array<f32>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  if (!inside(g)) { return; }
  let c = cell(g); let d = D[c];
  if (d <= 0.0) { Q[c] = 0.0; return; }
  Q[c] = d * S[c] + AX[c] * S[c + 1u] + AX[c - 1u] * S[c - 1u] + AY[c] * S[c + P.w] + AY[c - P.w] * S[c - P.w];
}`,
    // a row of U . V (P.k = 0), or the largest |U| of the row (P.k = 1), one row to an invocation
    rows: HEAD + `
@group(0) @binding(4) var<storage, read> U: array<f32>;
@group(0) @binding(5) var<storage, read> V: array<f32>;
@group(0) @binding(6) var<storage, read_write> ROW: array<f32>;
@compute @workgroup_size(16) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  if (g.x >= P.ny) { return; }
  let base = (g.x + 1u) * P.w; var a = 0.0;
  if (P.k == 0u) { for (var i = 1u; i <= P.nx; i++) { a += U[base + i] * V[base + i]; } }
  else { for (var i = 1u; i <= P.nx; i++) { a = max(a, abs(U[base + i])); } }
  ROW[g.x] = a;
}`,
    // the rows into one number, kept among the solve's scalars: SC[0] r.z, SC[1] s.As, SC[2] the new r.z,
    // SC[3] the largest residual. P.k says which; P.over = 1 takes the largest in place of the sum.
    total: HEAD + `
@group(0) @binding(4) var<storage, read> ROW: array<f32>;
@group(0) @binding(5) var<storage, read_write> SC: array<f32>;
@compute @workgroup_size(1) fn main() {
  var a = 0.0;
  if (P.over == 1.0) { for (var j = 0u; j < P.ny; j++) { a = max(a, ROW[j]); } }
  else { for (var j = 0u; j < P.ny; j++) { a += ROW[j]; } }
  SC[P.k] = a;
}`,
    // p += alpha s, r -= alpha q, alpha = r.z / s.As
    step: HEAD + `
@group(0) @binding(4) var<storage, read_write> PP: array<f32>;
@group(0) @binding(5) var<storage, read_write> R: array<f32>;
@group(0) @binding(6) var<storage, read> S: array<f32>;
@group(0) @binding(7) var<storage, read> Q: array<f32>;
@group(0) @binding(8) var<storage, read> SC: array<f32>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  if (!inside(g)) { return; }
  let c = cell(g);
  if (D[c] <= 0.0 || !(SC[1] > 0.0)) { return; }
  let al = SC[0] / SC[1];
  PP[c] = PP[c] + al * S[c]; R[c] = R[c] - al * Q[c];
}`,
    // s = z + beta s, beta = new r.z / r.z (P.k = 1), or s = z at the start (P.k = 0)
    dir: HEAD + `
@group(0) @binding(4) var<storage, read_write> S: array<f32>;
@group(0) @binding(5) var<storage, read> Z: array<f32>;
@group(0) @binding(6) var<storage, read> SC: array<f32>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  if (!inside(g)) { return; }
  let c = cell(g);
  if (D[c] <= 0.0) { S[c] = 0.0; return; }
  var be = 0.0;
  if (P.k == 1u && SC[0] > 0.0) { be = SC[2] / SC[0]; }
  S[c] = Z[c] + be * S[c];
}`,
    // the new r.z becomes r.z
    roll: HEAD + `
@group(0) @binding(4) var<storage, read_write> SC: array<f32>;
@compute @workgroup_size(1) fn main() { SC[0] = SC[2] + 0.0 * f32(P.nx); }`,
  };

  function create(device) {
    const STORE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const pipes = {};
    for (const k in SRC) pipes[k] = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: SRC[k] }), entryPoint: 'main' } });
    let L = null, nFine = 0, readBuf = null, scRead = null;
    const f32 = (a) => { const o = new Float32Array(a.length); o.set(a); return o; };
    const store = (n, data) => { const b = device.createBuffer({ size: n * 4, usage: STORE }); if (data) device.queue.writeBuffer(b, 0, data); return b; };
    // a pass, ready to run: its pipeline, its bindings (the level's numbers and matrix, then its own buffers),
    // and how many groups to dispatch
    const pass = (name, lv, k, over, bufs, gx, gy) => {
      const u = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const dv = new DataView(new ArrayBuffer(32)); dv.setUint32(0, lv.nx, true); dv.setUint32(4, lv.ny, true); dv.setUint32(8, lv.W, true); dv.setUint32(12, k, true); dv.setFloat32(16, over, true);
      device.queue.writeBuffer(u, 0, dv.buffer);
      const entries = [{ binding: 0, resource: { buffer: u } }];
      // 'auto' layouts keep only the bindings a shader uses: the matrix is bound where the shader reads it
      const body = SRC[name].replace(HEAD, ''), uses = { D: /\bD\[/.test(body), AX: /\bAX\[/.test(body), AY: /\bAY\[/.test(body) };
      if (uses.D) entries.push({ binding: 1, resource: { buffer: lv.gD } });
      if (uses.AX) entries.push({ binding: 2, resource: { buffer: lv.gAX } });
      if (uses.AY) entries.push({ binding: 3, resource: { buffer: lv.gAY } });
      bufs.forEach((b, q) => entries.push({ binding: 4 + q, resource: { buffer: b } }));
      return { pipe: pipes[name], group: device.createBindGroup({ layout: pipes[name].getBindGroupLayout(0), entries }), gx, gy };
    };
    const g8 = (n) => Math.ceil(n / 8);

    function setLevels(levels) {
      if (L) for (const lv of L) for (const k of ['gD', 'gAX', 'gAY', 'gX', 'gB']) if (lv[k]) lv[k].destroy();
      L = levels.map(lv => ({ nx: lv.nx, ny: lv.ny, W: lv.W, n: lv.D.length }));
      L.forEach((lv, q) => { lv.gD = store(lv.n, f32(levels[q].D)); lv.gAX = store(lv.n, f32(levels[q].ax)); lv.gAY = store(lv.n, f32(levels[q].ay)); lv.gX = store(lv.n); lv.gB = store(lv.n); });
      const F = L[0]; nFine = F.n;
      // the solve's vectors on the fine level: the cycle's X is z and its B is r
      F.gP = store(nFine); F.gS = store(nFine); F.gQ = store(nFine); F.gRhs = store(nFine);
      F.gRow = store(F.ny); F.gSc = store(8);
      const Z = F.gX, R = F.gB;
      // one multigrid cycle on r, into z
      const cyc = [];
      const down = (l) => {
        const lv = L[l];
        if (l === L.length - 1) {
          for (let s = 0; s < COARSE_SWEEPS; s++) { cyc.push(pass('sweep', lv, 0, 0, [lv.gX, lv.gB], g8(lv.nx), g8(lv.ny))); cyc.push(pass('sweep', lv, 1, 0, [lv.gX, lv.gB], g8(lv.nx), g8(lv.ny))); }
          for (let s = 0; s < COARSE_SWEEPS; s++) { cyc.push(pass('sweep', lv, 1, 0, [lv.gX, lv.gB], g8(lv.nx), g8(lv.ny))); cyc.push(pass('sweep', lv, 0, 0, [lv.gX, lv.gB], g8(lv.nx), g8(lv.ny))); }
          return;
        }
        const C = L[l + 1];
        cyc.push(pass('sweep', lv, 0, 0, [lv.gX, lv.gB], g8(lv.nx), g8(lv.ny))); cyc.push(pass('sweep', lv, 1, 0, [lv.gX, lv.gB], g8(lv.nx), g8(lv.ny)));
        cyc.push(pass('restrict', lv, C.W, 0, [lv.gX, lv.gB, C.gB, C.gX], g8(C.nx), g8(C.ny)));
        down(l + 1);
        cyc.push(pass('prolong', lv, C.W, OVER, [lv.gX, C.gX], g8(lv.nx), g8(lv.ny)));
        cyc.push(pass('sweep', lv, 1, 0, [lv.gX, lv.gB], g8(lv.nx), g8(lv.ny))); cyc.push(pass('sweep', lv, 0, 0, [lv.gX, lv.gB], g8(lv.nx), g8(lv.ny)));
      };
      down(0);
      const dot = (U, V, slot) => [pass('rows', F, 0, 0, [U, V, F.gRow], Math.ceil(F.ny / 16), 1), pass('total', F, slot, 0, [F.gRow, F.gSc], 1, 1)];
      const zero = [pass('residual', F, 0, 0, [F.gP, F.gRhs, R, Z], g8(F.nx), g8(F.ny))];      // r = b - A p, z = 0
      F.start = zero.concat(cyc, dot(R, Z, 0), [pass('dir', F, 0, 0, [F.gS, Z, F.gSc], g8(F.nx), g8(F.ny))]);
      F.iter = [pass('matvec', F, 0, 0, [F.gS, F.gQ], g8(F.nx), g8(F.ny))].concat(dot(F.gS, F.gQ, 1),
        [pass('step', F, 0, 0, [F.gP, R, F.gS, F.gQ, F.gSc], g8(F.nx), g8(F.ny))]);
      F.cycle = cyc; F.afterCycle = dot(R, Z, 2).concat([pass('dir', F, 1, 0, [F.gS, Z, F.gSc], g8(F.nx), g8(F.ny)), pass('roll', F, 0, 0, [F.gSc], 1, 1)]);
      F.resid = [pass('rows', F, 1, 0, [R, R, F.gRow], Math.ceil(F.ny / 16), 1), pass('total', F, 3, 1, [F.gRow, F.gSc], 1, 1)];
      F.zeroZ = device.createBuffer({ size: nFine * 4, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });     // zeros, copied over z before each cycle
      if (readBuf) readBuf.destroy(); if (scRead) scRead.destroy();
      readBuf = device.createBuffer({ size: nFine * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      scRead = device.createBuffer({ size: 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    }

    // b and the pressure to start from (null: from zero, or from the last solve's with keep), then iterations
    async function solve(b, p0, iterations, keep) {
      const F = L[0];
      device.queue.writeBuffer(F.gRhs, 0, f32(b));
      if (p0) device.queue.writeBuffer(F.gP, 0, f32(p0)); else if (!keep) device.queue.writeBuffer(F.gP, 0, new Float32Array(nFine));
      const enc = device.createCommandEncoder();
      const run = (list) => { const ps = enc.beginComputePass(); for (const p of list) { ps.setPipeline(p.pipe); ps.setBindGroup(0, p.group); ps.dispatchWorkgroups(p.gx, p.gy); } ps.end(); };
      run(F.start);
      for (let it = 0; it < iterations; it++) {
        run(F.iter);
        enc.copyBufferToBuffer(F.zeroZ, 0, F.gX, 0, nFine * 4);        // the cycle starts z from zero
        run(F.cycle); run(F.afterCycle);
      }
      run(F.resid);
      enc.copyBufferToBuffer(F.gP, 0, readBuf, 0, nFine * 4); enc.copyBufferToBuffer(F.gSc, 0, scRead, 0, 32);
      device.queue.submit([enc.finish()]);
      await Promise.all([readBuf.mapAsync(GPUMapMode.READ), scRead.mapAsync(GPUMapMode.READ)]);
      const p = new Float32Array(readBuf.getMappedRange().slice(0)), sc = new Float32Array(scRead.getMappedRange().slice(0));
      readBuf.unmap(); scRead.unmap();
      return { p, residual: sc[3], passes: F.start.length + iterations * (F.iter.length + F.cycle.length + F.afterCycle.length) + F.resid.length };
    }
    return { setLevels, solve };
  }
  return { buildLevels, create };
})();
if (typeof module !== 'undefined') module.exports = FLOWGPU;
