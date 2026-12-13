// A free water surface: the shallow-water equations on the flow grid (roadmap stage 2, step 2a, 2026-12-13).
//
// Under the rigid lid the water surface is given and only the speeds are worked out. Here the depth is an
// unknown too, so the surface rises behind what holds water back, falls through a narrows, jumps where fast
// water meets slow, and wets and dries the ground as it goes. Everything is in metres and seconds.
//
//   const S = SWE.create({ nx, ny, cell, z, manning });     z: ground height per cell, NaN where there is none
//   S.setOpenings([{ edge: 'W', from: 0, to: ny - 1, kind: 'in', q: 120 },      q: m3/s through the opening
//                  { edge: 'E', from: 0, to: ny - 1, kind: 'out', level: 0 }]); level: the water surface held there
//   S.fill(level)            still water up to a level, or S.h / S.hu / S.hv written directly
//   S.step(dtMax)            one step, of the length the fastest wave allows; returns it
//   S.advance(seconds)       steps until that much time has passed
//   S.h, S.hu, S.hv          depth and the two discharges per width, per cell (i + nx * j)
//
// The method, each part a standard one:
//   - finite volumes, the depth and the two momenta kept per cell, so water is kept to rounding;
//   - the flux through a face from the HLL approximate Riemann solver, which carries jumps and bores
//     without being told where they are;
//   - hydrostatic reconstruction at each face (Audusse et al. 2004): the two sides are levelled to the higher
//     ground before the solver sees them, so still water over rough ground stays still, and a cell can dry
//     without its depth going below zero;
//   - second order in space where the water is deep enough (slopes limited by minmod, taken on the surface and
//     the depth so that still water has none), first order beside dry ground;
//   - two stages in time (Heun), the step set by the fastest wave (the CFL number);
//   - Manning friction taken implicitly, so a thin film stops and does not blow up.
// Edges: a wall by default; an inflow gives its discharge, shared between its faces by depth^(5/3) (as a
// section carries it); an outflow holds a water level.
// Known limit: at a vertical step in the ground (a wall with water going over it) the levelling lets too little
// through, and the water backs up too high: 0.91 m of head over a three-cell wall where the weir formula gives
// 0.66. Over ground that slopes from cell to cell (a ramped weir, any real terrain) the head is right to a few
// percent. Giving the cut side its discharge and not its speed was tried and is not kept: it took the stillness
// from still water over rough ground. Walls on the page will want their own face (a weir formula), step 2c.
// Not here yet: the page (model.js still runs the lid), sediment, objects, the card.
const SWE = (() => {
  const G = 9.81;
  const minmod = (a, b) => (a * b <= 0 ? 0 : (Math.abs(a) < Math.abs(b) ? a : b));
  function create(o) {
    const nx = o.nx, ny = o.ny, n = nx * ny, dx = o.cell;
    const S = { nx, ny, cell: dx, manning: o.manning == null ? 0.03 : +o.manning, hmin: o.hmin || 1e-3, cfl: o.cfl || 0.4, order: o.order === 1 ? 1 : 2,
                z: new Float64Array(n), solid: new Uint8Array(n), h: new Float64Array(n), hu: new Float64Array(n), hv: new Float64Array(n), time: 0, steps: 0,
                inQ: 0, outQ: 0 };
    for (let c = 0; c < n; c++) { const v = o.z ? o.z[c] : 0; if (v === v) S.z[c] = v; else { S.solid[c] = 1; S.z[c] = 0; } }
    const { z, solid } = S;
    // edges: kind 0 wall, 1 inflow, 2 outflow; val the opening's index (inflow) or the level (outflow)
    const edge = { W: { kind: new Uint8Array(ny), val: new Float64Array(ny) }, E: { kind: new Uint8Array(ny), val: new Float64Array(ny) },
                   N: { kind: new Uint8Array(nx), val: new Float64Array(nx) }, S: { kind: new Uint8Array(nx), val: new Float64Array(nx) } };
    let inflows = [];
    const edgeCell = (e, k) => e === 'W' ? nx * k : e === 'E' ? nx - 1 + nx * k : e === 'N' ? k : k + nx * (ny - 1);
    S.setOpenings = (list) => {
      for (const e of 'WENS') { edge[e].kind.fill(0); edge[e].val.fill(0); }
      inflows = [];
      for (const op of list || []) {
        const E = edge[op.edge], len = E.kind.length, a = Math.max(0, op.from == null ? 0 : op.from), b = Math.min(len - 1, op.to == null ? len - 1 : op.to);
        if (op.kind === 'out') { for (let k = a; k <= b; k++) { E.kind[k] = 2; E.val[k] = +op.level; } }
        else { const id = inflows.length; inflows.push({ edge: op.edge, a, b, q: +op.q || 0, w: new Float64Array(b - a + 1) }); for (let k = a; k <= b; k++) { E.kind[k] = 1; E.val[k] = id; } }
      }
    };
    S.fill = (level) => { for (let c = 0; c < n; c++) { S.h[c] = solid[c] ? 0 : Math.max(0, level - z[c]); S.hu[c] = 0; S.hv[c] = 0; } };
    S.volume = () => { let s = 0; for (let c = 0; c < n; c++) s += S.h[c]; return s * dx * dx; };

    // work arrays: the stage's state, its rates of change, cell speeds and limited slopes
    const A = () => new Float64Array(n);
    const h1 = A(), hu1 = A(), hv1 = A(), dh = A(), dhu = A(), dhv = A(), uc = A(), vc = A();
    const sxe = A(), sxh = A(), sxu = A(), sxv = A(), sye = A(), syh = A(), syu = A(), syv = A();
    // one face: the two sides (depth, speed across, speed along, ground), giving the water through it (FM),
    // the push on the cell behind and the cell ahead (FA, FB) and the sideways momentum carried (FT)
    let FM = 0, FA = 0, FB = 0, FT = 0;
    function face(hL, uL, vL, zL, hR, uR, vR, zR) {
      const zs = zL > zR ? zL : zR, a = hL + zL - zs, b = hR + zR - zs, hl = a > 0 ? a : 0, hr = b > 0 ? b : 0;
      if (hl <= 0 && hr <= 0) { FM = 0; FT = 0; FA = 0.5 * G * hL * hL; FB = 0.5 * G * hR * hR; return; }
      const cl = Math.sqrt(G * hl), cr = Math.sqrt(G * hr);
      let sl, sr;
      if (hl <= 0) { sl = uR - 2 * cr; sr = uR + cr; } else if (hr <= 0) { sl = uL - cl; sr = uL + 2 * cl; }
      else { sl = Math.min(uL - cl, uR - cr); sr = Math.max(uL + cl, uR + cr); }
      const m1 = hl * uL, m2 = hr * uR, p1 = m1 * uL + 0.5 * G * hl * hl, p2 = m2 * uR + 0.5 * G * hr * hr;
      let fm, fp;
      if (sl >= 0) { fm = m1; fp = p1; } else if (sr <= 0) { fm = m2; fp = p2; }
      else { const d = 1 / (sr - sl); fm = (sr * m1 - sl * m2 + sl * sr * (hr - hl)) * d; fp = (sr * p1 - sl * p2 + sl * sr * (m2 - m1)) * d; }
      FM = fm; FT = fm * (fm > 0 ? vL : vR);
      FA = fp + 0.5 * G * (hL * hL - hl * hl); FB = fp + 0.5 * G * (hR * hR - hr * hr);
    }
    // the inflows' shares, by depth under the opening's own water surface
    function shareInflows(h) {
      for (const f of inflows) {
        let top = -Infinity, low = Infinity;
        for (let k = f.a; k <= f.b; k++) { const c = edgeCell(f.edge, k); if (solid[c]) continue; if (h[c] > S.hmin && h[c] + z[c] > top) top = h[c] + z[c]; if (z[c] < low) low = z[c]; }
        if (top === -Infinity) top = low + 0.1;
        let sum = 0;
        for (let k = f.a; k <= f.b; k++) { const c = edgeCell(f.edge, k), d = solid[c] ? 0 : Math.max(0, top - z[c]); f.w[k - f.a] = Math.pow(d, 5 / 3); sum += f.w[k - f.a]; }
        const per = sum > 0 ? f.q / (sum * dx) : 0;                      // m2/s per unit of weight
        for (let k = f.a; k <= f.b; k++) f.w[k - f.a] *= per;
      }
    }
    // an edge face of cell c, seen from the cell: nrm its speed towards the edge, tan along it. Leaves FM (water
    // out of the cell through the edge), FA (the push on the cell) and FT.
    function edgeFace(E, k, hC, nrm, tan, zC) {
      const kind = E.kind[k];
      if (kind === 1) {
        const f = inflows[E.val[k]], q = f.w[k - f.a];                    // m2/s coming in
        const hin = Math.max(hC, Math.cbrt(q * q / G));                   // no shallower than the critical depth for it
        FM = -q; FT = 0; FA = 0.5 * G * hC * hC + (hin > 0 ? q * q / hin : 0); return;      // the edge's pressure and what the inflow brings
      }
      if (kind === 2) { const hO = Math.max(0, E.val[k] - zC); face(hC, nrm, tan, zC, hO, hO > 0 ? nrm : 0, tan, zC); return; }
      face(hC, nrm, tan, zC, hC, -nrm, tan, zC);                         // a wall: the water's own mirror
    }
    // rates of change of a state; returns the fastest signal, cells a second
    function rates(h, hu, hv) {
      const hmin = S.hmin, second = S.order === 2;
      let fastest = 0;
      for (let c = 0; c < n; c++) {
        if (h[c] > hmin) { const u = hu[c] / h[c], v = hv[c] / h[c], cs = Math.sqrt(G * h[c]); uc[c] = u; vc[c] = v; const a = Math.max(Math.abs(u), Math.abs(v)) + cs; if (a > fastest) fastest = a; }
        else { uc[c] = 0; vc[c] = 0; }
        dh[c] = 0; dhu[c] = 0; dhv[c] = 0;
      }
      // slopes, per cell width; none beside dry ground, a solid or an edge
      if (second) {
        for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
          const c = i + nx * j; let ok = h[c] > hmin && !solid[c];
          const w = c - 1, e = c + 1, no = c - nx, so = c + nx;
          if (ok && i > 0 && i < nx - 1 && h[w] > hmin && h[e] > hmin && !solid[w] && !solid[e]) {
            sxe[c] = minmod(h[c] + z[c] - h[w] - z[w], h[e] + z[e] - h[c] - z[c]); sxh[c] = minmod(h[c] - h[w], h[e] - h[c]);
            sxu[c] = minmod(uc[c] - uc[w], uc[e] - uc[c]); sxv[c] = minmod(vc[c] - vc[w], vc[e] - vc[c]);
          } else { sxe[c] = 0; sxh[c] = 0; sxu[c] = 0; sxv[c] = 0; }
          if (ok && j > 0 && j < ny - 1 && h[no] > hmin && h[so] > hmin && !solid[no] && !solid[so]) {
            sye[c] = minmod(h[c] + z[c] - h[no] - z[no], h[so] + z[so] - h[c] - z[c]); syh[c] = minmod(h[c] - h[no], h[so] - h[c]);
            syu[c] = minmod(uc[c] - uc[no], uc[so] - uc[c]); syv[c] = minmod(vc[c] - vc[no], vc[so] - vc[c]);
          } else { sye[c] = 0; syh[c] = 0; syu[c] = 0; syv[c] = 0; }
        }
      }
      const k2 = second ? 0.5 : 0, idx = 1 / dx;
      // faces across x: between cell c and the one east of it
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx - 1; i++) {
          const c = i + nx * j, e = c + 1;
          if (solid[c] && solid[e]) continue;
          if (solid[e]) { const hC = h[c] + k2 * sxh[c]; face(hC, uc[c] + k2 * sxu[c], vc[c], z[c] + k2 * (sxe[c] - sxh[c]), hC, -(uc[c] + k2 * sxu[c]), vc[c], z[c] + k2 * (sxe[c] - sxh[c])); dh[c] -= FM * idx; dhu[c] -= FA * idx; dhv[c] -= FT * idx; continue; }
          if (solid[c]) { const hC = h[e] - k2 * sxh[e]; face(hC, -(uc[e] - k2 * sxu[e]), vc[e], z[e] - k2 * (sxe[e] - sxh[e]), hC, uc[e] - k2 * sxu[e], vc[e], z[e] - k2 * (sxe[e] - sxh[e])); dh[e] += FM * idx; dhu[e] += FB * idx; dhv[e] += FT * idx; continue; }
          const hL = h[c] + k2 * sxh[c], hR = h[e] - k2 * sxh[e];
          face(hL, uc[c] + k2 * sxu[c], vc[c] + k2 * sxv[c], z[c] + k2 * (sxe[c] - sxh[c]), hR, uc[e] - k2 * sxu[e], vc[e] - k2 * sxv[e], z[e] - k2 * (sxe[e] - sxh[e]));
          dh[c] -= FM * idx; dhu[c] -= FA * idx; dhv[c] -= FT * idx;
          dh[e] += FM * idx; dhu[e] += FB * idx; dhv[e] += FT * idx;
        }
        // the west and east edges
        let c = nx * j;
        if (!solid[c]) { const hC = h[c] - k2 * sxh[c], zC = z[c] - k2 * (sxe[c] - sxh[c]); edgeFace(edge.W, j, hC, -(uc[c] - k2 * sxu[c]), vc[c], zC); dh[c] -= FM * idx; dhu[c] += FA * idx; dhv[c] -= FT * idx; if (edge.W.kind[j]) flow(edge.W.kind[j], FM); }
        c = nx - 1 + nx * j;
        if (!solid[c]) { const hC = h[c] + k2 * sxh[c], zC = z[c] + k2 * (sxe[c] - sxh[c]); edgeFace(edge.E, j, hC, uc[c] + k2 * sxu[c], vc[c], zC); dh[c] -= FM * idx; dhu[c] -= FA * idx; dhv[c] -= FT * idx; if (edge.E.kind[j]) flow(edge.E.kind[j], FM); }
      }
      // faces across y: between cell c and the one south of it
      for (let i = 0; i < nx; i++) {
        for (let j = 0; j < ny - 1; j++) {
          const c = i + nx * j, s = c + nx;
          if (solid[c] && solid[s]) continue;
          if (solid[s]) { const hC = h[c] + k2 * syh[c], zC = z[c] + k2 * (sye[c] - syh[c]), vn = vc[c] + k2 * syv[c]; face(hC, vn, uc[c], zC, hC, -vn, uc[c], zC); dh[c] -= FM * idx; dhv[c] -= FA * idx; dhu[c] -= FT * idx; continue; }
          if (solid[c]) { const hC = h[s] - k2 * syh[s], zC = z[s] - k2 * (sye[s] - syh[s]), vn = vc[s] - k2 * syv[s]; face(hC, -vn, uc[s], zC, hC, vn, uc[s], zC); dh[s] += FM * idx; dhv[s] += FB * idx; dhu[s] += FT * idx; continue; }
          face(h[c] + k2 * syh[c], vc[c] + k2 * syv[c], uc[c] + k2 * syu[c], z[c] + k2 * (sye[c] - syh[c]), h[s] - k2 * syh[s], vc[s] - k2 * syv[s], uc[s] - k2 * syu[s], z[s] - k2 * (sye[s] - syh[s]));
          dh[c] -= FM * idx; dhv[c] -= FA * idx; dhu[c] -= FT * idx;
          dh[s] += FM * idx; dhv[s] += FB * idx; dhu[s] += FT * idx;
        }
        let c = i;
        if (!solid[c]) { const hC = h[c] - k2 * syh[c], zC = z[c] - k2 * (sye[c] - syh[c]); edgeFace(edge.N, i, hC, -(vc[c] - k2 * syv[c]), uc[c], zC); dh[c] -= FM * idx; dhv[c] += FA * idx; dhu[c] -= FT * idx; if (edge.N.kind[i]) flow(edge.N.kind[i], FM); }
        c = i + nx * (ny - 1);
        if (!solid[c]) { const hC = h[c] + k2 * syh[c], zC = z[c] + k2 * (sye[c] - syh[c]); edgeFace(edge.S, i, hC, vc[c] + k2 * syv[c], uc[c], zC); dh[c] -= FM * idx; dhv[c] -= FA * idx; dhu[c] -= FT * idx; if (edge.S.kind[i]) flow(edge.S.kind[i], FM); }
      }
      // the ground's slope inside a cell, between its own two face values (second order only: at first order they are level)
      if (second) for (let c = 0; c < n; c++) {
        if (sxe[c] !== sxh[c]) dhu[c] -= G * h[c] * (sxe[c] - sxh[c]) * idx;
        if (sye[c] !== syh[c]) dhv[c] -= G * h[c] * (sye[c] - syh[c]) * idx;
      }
      return fastest;
    }
    // what comes in and goes out through the openings, m3/s, as of the stage being worked out
    let qIn = 0, qOut = 0;
    function flow(kind, fm) { if (kind === 1) qIn -= fm * dx; else qOut += fm * dx; }
    function tidy(h, hu, hv, dt) {
      const nn = S.manning, hmin = S.hmin;
      for (let c = 0; c < n; c++) {
        if (h[c] < 0) h[c] = 0;
        if (h[c] <= hmin || solid[c]) { hu[c] = 0; hv[c] = 0; continue; }
        if (nn > 0) { const sp = Math.hypot(hu[c], hv[c]) / h[c], f = 1 + dt * G * nn * nn * sp / Math.pow(h[c], 4 / 3); hu[c] /= f; hv[c] /= f; }
      }
    }
    S.step = (dtMax) => {
      const { h, hu, hv } = S;
      shareInflows(h);
      qIn = 0; qOut = 0;
      const fastest = rates(h, hu, hv);
      S.inQ = qIn; S.outQ = qOut;
      let dt = fastest > 0 ? S.cfl * dx / fastest : (dtMax || 1);
      // an inflow onto dry ground has no wave yet to set the step: no cell may be given more than a tenth of a metre
      let rise = 0; for (let c = 0; c < n; c++) if (dh[c] > rise) rise = dh[c];
      if (rise * dt > 0.1) dt = 0.1 / rise;
      if (dtMax && dt > dtMax) dt = dtMax;
      for (let c = 0; c < n; c++) { h1[c] = h[c] + dt * dh[c]; hu1[c] = hu[c] + dt * dhu[c]; hv1[c] = hv[c] + dt * dhv[c]; }
      tidy(h1, hu1, hv1, dt);
      rates(h1, hu1, hv1);
      for (let c = 0; c < n; c++) { h[c] = 0.5 * (h[c] + h1[c] + dt * dh[c]); hu[c] = 0.5 * (hu[c] + hu1[c] + dt * dhu[c]); hv[c] = 0.5 * (hv[c] + hv1[c] + dt * dhv[c]); }
      tidy(h, hu, hv, 0.5 * dt);
      S.time += dt; S.steps++;
      return dt;
    };
    S.advance = (seconds) => { const end = S.time + seconds; let k = 0; while (S.time < end - 1e-12) { S.step(end - S.time); k++; } return k; };
    return S;
  }
  return { create, G };
})();
if (typeof module !== 'undefined') module.exports = SWE;
