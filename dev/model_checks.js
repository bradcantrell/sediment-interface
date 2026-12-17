// Checks for the river model (model.js). Called by dev/headless_harness.js, which is shared
// by every repo that uses the interface; these travel with model.js.
//
//   - sediment travels downstream
//   - friction slows the grains near the bed and turns the water from rough ground, and the
//     friction brush adds and subtracts
//   - still water over a sloping bed stays still; with the inflow shut the water slows toward rest
//   - the bed is in the flow: speed-up over a rise equals the depth ratio, discharge is
//     conserved, a uniform rise changes nothing, deposit counts as bed
//
// Each was shown to fail with the code it covers broken. Verified to have teeth: with
// paintFriction turned into a silent no-op the brush checks fail and the harness exits 1,
// while node --check still passes.
module.exports = function ({ app, S, check }) {
  // ---------------------------------------------------------------- the scene carries the inflow
  {
    const sc = app.run("sceneState()");
    check(sc.inflow === S().inflowVel && sc.inflow > 0, "the river adds its inflow to the scene", `inflow ${sc.inflow}`);
  }

  // ---------------------------------------------------------------- transport runs downstream
  // Followed particle by particle. The mean x of the whole cloud is not a test once the run
  // is under way: particles that leave re-enter at the inflow, so it rises and falls.
  {
    app.setPaused(false);
    const before = new Map(S().particles.map(p => [p, p.x]));
    for (let i = 0; i < 20; i++) app.draw();
    let n = 0, dx = 0;
    for (const p of S().particles) { const x0 = before.get(p); if (x0 !== undefined) { n++; dx += p.x - x0; } }
    check(n > 100 && dx / n > 20, "particles travel downstream (+x)", `${n} followed, mean dx ${(n ? dx / n : 0).toFixed(1)} px in 20 frames`);
  }

  // ---------------------------------------------------------------- sand settles behind an object
  // The guide says sediment piles up in the slow water behind an object and is scoured beside
  // it. Grains used to follow their streamlines round an object and almost none got into its
  // wake (2026-11-18: 0 in the box behind a circle after 1500 frames, 43 after 3000). With the
  // river's turbulent spreading (rules.spread) they wander into it: 162 after 1500 frames, and
  // still none on the flanks, where the water squeezes past.
  {
    const st = S(), W = st.width, H = st.height, savedBed = st.bedPoints, savedObs = st.obstacles;
    const c = { x: W * 0.583, y: H * 0.5, d: 90 };
    app.setBedPoints([]); app.rebuildUserBedGrid();
    app.setObstacles([{ type: "circle", x: c.x, y: c.y, w: c.d, h: c.d, rotation: 0, clips: [{ start: 0, dur: Infinity }] }]);
    app.run("friction = 0; fricDirty = true; inflowVel = 2.5; depoGrid.fill(0); deposited = []; solidMaskDirty = true; restartFlow(false); initParticles(false); model.bedChanged()");
    app.setPaused(false);
    for (let k = 0; k < 1500; k++) app.draw();
    const box = (x0, x1, y0, y1) => app.run(`(() => { let a = 0; for (let j = 0; j < GH; j++) for (let i = 0; i < GW; i++) { const x = (i + 0.5) * DEPO_CELL, y = (j + 0.5) * DEPO_CELL;
      if (x >= ${x0} && x < ${x1} && y >= ${y0} && y < ${y1}) a += depoGrid[j * GW + i]; } return a; })()`);
    const r = c.d / 2;
    const lee = box(c.x + r, c.x + r + 155, c.y - 60, c.y + 60);
    const flanks = box(c.x - r - 15, c.x + r + 15, c.y - r - 95, c.y - r - 5) + box(c.x - r - 15, c.x + r + 15, c.y + r + 5, c.y + r + 95);
    check(lee > 60 && flanks < 0.2 * lee, "sand settles in the slow water behind an object, and not beside it",
      `after 1500 frames: ${lee.toFixed(0)} behind the circle, ${flanks.toFixed(0)} on its flanks (grains without the spread: 0 behind it)`);
    app.setObstacles(savedObs); app.setBedPoints(savedBed); app.rebuildUserBedGrid();
    app.run("depoGrid.fill(0); deposited = []; solidMaskDirty = true; restartFlow(false); model.bedChanged()");
  }

  // ---------------------------------------------------------------- grains move like water
  // The spread must not shake the grains. Its first setting (0.02, 10 frames) made a grain's
  // step turn 0.133 of its length from one frame to the next, nine times what it does with
  // no spread (0.015), and the page looked wrong (Brad, 2026-11-18). Measured on a plain
  // channel, each grain matched to itself, 60 frames. Now 0.023; the limit is 0.05.
  {
    const st = S(), savedBed = st.bedPoints, savedObs = st.obstacles;
    app.setBedPoints([]); app.rebuildUserBedGrid(); app.setObstacles([]);
    app.run("friction = 0; fricDirty = true; inflowVel = 2.5; depoGrid.fill(0); deposited = []; solidMaskDirty = true; restartFlow(false); initParticles(false); model.bedChanged()");
    app.setPaused(false);
    for (let k = 0; k < 150; k++) app.draw();
    app.run("globalThis.__H = new Map(); globalThis.__T = [0, 0]");
    for (let k = 0; k < 60; k++) {
      app.draw();
      app.run(`for (const p of particles) { const h = __H.get(p) || []; h.push([p.x, p.y]); if (h.length > 3) h.shift(); __H.set(p, h);
        if (h.length === 3) { const [a, b, c] = h, st = Math.hypot(c[0] - b[0], c[1] - b[1]); if (st < 40) { __T[0] += Math.hypot(c[0] - 2 * b[0] + a[0], c[1] - 2 * b[1] + a[1]); __T[1] += st; } } }`);
    }
    const turn = app.run("__T[0] / __T[1]");
    check(turn < 0.05, "the grains move smoothly with the water", `a grain's step turns ${turn.toFixed(3)} of its length a frame (no spread: 0.015, the first spread: 0.133, limit 0.05)`);
    app.setObstacles(savedObs); app.setBedPoints(savedBed); app.rebuildUserBedGrid();
    app.run("solidMaskDirty = true; restartFlow(false)");
  }

  // ---------------------------------------------------------------- friction reaches the physics
  // Friction acts before the pressure solve (2026-11-18), so it cannot take water out of the
  // river. On the sediment it acts through rules.nearBed: the settling and lifting rules see
  // the speed times (1 + f)^-0.6 (Manning's backwater, see model.js), so over a drawn bed more
  // settles and less is lifted. Measured 2026-11-18 over 3000 steps of this kind of scene: the
  // deposit 6.2k at friction 0, 9.9k at 1, 69k at 3. 300 frames here, from the same start.
  {
    const st = S(), w = st.width;
    const f0 = app.run("model.rules.nearBed(width / 2, height / 2)");
    app.setFriction(3);
    const f3 = app.run("model.rules.nearBed(width / 2, height / 2)");
    const savedBed = st.bedPoints;
    const grow = (fr) => {
      app.setFriction(fr);
      app.setBedPoints([{ x: w * 0.15, z: 10 }, { x: w * 0.5, z: 120 }, { x: w * 0.85, z: 20 }]); app.rebuildUserBedGrid();
      app.run("depoGrid.fill(0); deposited = []; restartFlow(false); initParticles(false); model.bedChanged()");
      for (let k = 0; k < 300; k++) app.draw();
      return app.run("depoGrid.reduce((a, b) => a + b, 0)");
    };
    const d0 = grow(0), d3 = grow(3);
    check(f0 === 1 && Math.abs(f3 - Math.pow(4, -0.6)) < 1e-12 && d3 > 1.15 * d0, "friction makes more of the sediment settle over a drawn bed",
      `near-bed factor ${f0} -> ${f3.toFixed(3)} at friction 3; deposit after 300 frames ${d0.toFixed(0)} -> ${d3.toFixed(0)}`);
    app.setFriction(0);
    app.setBedPoints(savedBed); app.rebuildUserBedGrid();
    app.run("depoGrid.fill(0); deposited = []; restartFlow(false); model.bedChanged()");
  }

  // ---------------------------------------------------------------- every friction change reaches the physics
  // The damping grid is derived and cached. The slider once changed it only the first time
  // (2026-11-17 stress test): the label moved and the solver kept the old value.
  {
    const seen = [];
    for (const f of [0.5, 3, 0, 1.5]) {
      app.setFriction(f);
      app.velocityStep();
      const g = S().fricDampGrid;
      seen.push(g ? g[0] : NaN);
      const want = f > 0 ? Math.exp(-f * app.run("DT")) : 1;
      if (!(g && Math.abs(g[0] - want) < 1e-6)) { check(false, "each friction change reaches the solver", `friction ${f}: damping ${g ? g[0] : 'none'}, want ${want}`); break; }
      if (f === 1.5) check(true, "each friction change reaches the solver", `damping ${seen.map(x => x.toFixed(4)).join(' -> ')}`);
    }
    app.setFriction(0);
  }

  // ---------------------------------------------------------------- obstacles beside the outflow
  // Two rectangles by the outflow, present from rest, sent the plain solver to 2e17 and NaN
  // within the 80-step spin-up (2026-11-17 stress test, project() read a solid neighbour's
  // stored zero pressure). The scene is from that report.
  {
    const keep = app.run("JSON.stringify(obstacles)");
    const clips = [{ start: 0, dur: 120 }];
    const obs = [{ type: "rect", x: 1171.35, y: 19.65, w: 94.32, h: 69.15, rotation: 340.17, clips },
                 { type: "rect", x: 1161.01, y: 410.40, w: 83.34, h: 83.20, rotation: 151.93, clips }];
    app.run(`obstacles = ${JSON.stringify(obs)}; buildSolidMask(); solidMaskDirty = false; restartFlow(false); depthGrid = null; depthDirty = false; simTime = 0; globalThis.__fric = [fricGrid, fricDampGrid]; fricGrid = null; fricDampGrid = null`);   // the plain solver and no friction, as on a fresh page with no bed drawn
    const plain = !app.run("depthGrid");
    for (let k = 0; k < 80; k++) app.run("simTime += DT; model.step()");
    let mx = 0, bad = 0;
    const U = S().U, V = S().V;
    for (let i = 0; i < U.length; i++) { const q = Math.hypot(U[i], V[i]); if (!Number.isFinite(q)) bad++; else if (q > mx) mx = q; }
    const inflow = S().inflowVel;
    check(plain && bad === 0 && mx < 3 * inflow, "obstacles beside the outflow spin up without blowing up",
      `${plain ? 'plain' : 'depth'} solver, max speed ${mx.toPrecision(3)} (inflow ${inflow}), ${bad} non-finite`);
    app.run(`obstacles = ${keep}; buildSolidMask(); solidMaskDirty = false; restartFlow(false); depthDirty = true; [fricGrid, fricDampGrid] = globalThis.__fric; fricDirty = true`);
    for (let k = 0; k < 80; k++) app.run("simTime += DT; model.step()");
  }

  // ---------------------------------------------------------------- a non-finite flow is restarted
  // One NaN spreads through the field and never clears; the interface puts the flow back at
  // rest and says so. R starts the solver's own fields from rest too.
  {
    app.setPaused(false);
    app.run("u[IX(20, 20)] = NaN; v[IX(30, 30)] = Infinity");
    app.draw();
    const U = S().U, V = S().V;
    let bad = 0; for (let i = 0; i < U.length; i++) if (!Number.isFinite(U[i]) || !Number.isFinite(V[i])) bad++;
    const noted = app.run("flowRestartedAt >= 0");
    check(bad === 0 && noted, "a non-finite flow is restarted from rest and noted", `${bad} non-finite after one frame, noted ${noted}`);
    app.run("flowRestartedAt = -1");
    for (let i = 0; i < 10; i++) app.draw();
    app.run("restartFlow(false)");
    const rest = app.run("[mac.uF, mac.vF, mac.p].every(a => a.every(x => x === 0)) && u.every(x => x === 0) && v.every(x => x === 0) && mac.store === 0");
    check(rest, "restarting the flow (R) clears the solver's own fields", rest ? "u, v, the faces, the pressure and any pond all zero" : "something kept its values");
    for (let k = 0; k < 80; k++) app.run("simTime += DT; model.step()");
  }

  // ---------------------------------------------------------------- the friction brush is three-state
  // fricGrid holds the painted zone values (0 by default). fricDampGrid is a derived damping
  // factor rebuilt only when fricDirty, so it is the wrong array to sum.
  {
    const grid = S().fricGrid;
    if (!grid) {
      check(false, "friction brush writes to its paint grid", "fricGrid missing");
    } else {
      const w = S().width, h = S().height;
      app.setFricMode(1);
      const sumBefore = grid.reduce((s, x) => s + x, 0);
      app.paintFriction(w * 0.5, h * 0.5, 1);
      const sumAdded = grid.reduce((s, x) => s + x, 0);
      app.paintFriction(w * 0.5, h * 0.5, 2);
      const sumSub = grid.reduce((s, x) => s + x, 0);
      check(sumAdded > sumBefore, "fric+ adds friction where it is painted", `${sumBefore.toFixed(2)} -> ${sumAdded.toFixed(2)}`);
      check(sumSub < sumAdded, "fric- takes friction back toward zero", `${sumAdded.toFixed(2)} -> ${sumSub.toFixed(2)}`);
      app.setFricMode(0);
    }
  }

  // ---------------------------------------------------------------- painted friction follows a resize
  // It used to stay at its old pixels, cleared from the screen but still acting (2026-11-17).
  {
    const W0 = app.run("width"), H0 = app.run("height");
    app.run("ensureFricGrid(); fricGrid.fill(0); paintFriction(width * 0.75, height * 0.5, 1)");
    const peak = () => app.run(`(() => { let m = -1, k = 0; for (let q = 0; q < fricGrid.length; q++) if (fricGrid[q] > m) { m = fricGrid[q]; k = q; }
      return [((k % GW + 0.5) * DEPO_CELL) / width, ((Math.floor(k / GW) + 0.5) * DEPO_CELL) / height, fricGrid.length === GW * GH]; })()`);
    const a = peak();
    let redrawn = 0;
    const realRedraw = app.run("redrawFricBuffer");
    app.run("(f) => { globalThis.__rf = f; }")(() => { redrawn++; });
    app.run("redrawFricBuffer = function () { globalThis.__rf(); }");
    app.run(`resizeCanvas(${W0 + 270 + 240}, ${H0 + 120}); windowResized()`);
    const b = peak();
    app.run("(f) => { redrawFricBuffer = f; }")(realRedraw);
    app.run(`resizeCanvas(${W0 + 270}, ${H0}); windowResized(); fricGrid.fill(0); fricDirty = true; redrawFricBuffer()`);
    check(b[2] && Math.abs(a[0] - b[0]) < 0.01 && Math.abs(a[1] - b[1]) < 0.01 && redrawn > 0,
          "painted friction stretches with a resize and is drawn again",
          `peak at ${a.slice(0, 2).map(v => v.toFixed(3)).join(",")} -> ${b.slice(0, 2).map(v => v.toFixed(3)).join(",")}, grid matches ${b[2]}, redrawn ${redrawn}x`);
  }

  // ---------------------------------------------------------------- reset puts every physics slider back
  {
    app.run("friction = 2; fricPaint = 2.5; fricRadius = 120");
    app.run("document.getElementById('reset-physics')").dispatchEvent({ type: "click" });
    const r = app.run("[friction, fricPaint, fricRadius]");
    check(r[0] === 0 && r[1] === 1 && r[2] === 40, "the physics reset puts friction and the brush back too", `friction ${r[0]}, zone mu ${r[1]}, brush r ${r[2]}`);
  }

  // ---------------------------------------------------------------- still water
  // The well-balanced question: on a sloping bed with no inflow, should anything move? No.
  // The bed enters the flow as depth in div(h u) = 0 and nothing else, so it cannot move
  // still water (9a).
  //
  // 9b used to measure the motion the collocated solver left with the inflow shut: it neither
  // decayed nor grew (mean 0.08-0.17, max 0.7-1.0, held to 0.30 and 1.50; notes of
  // 2026-10-28 and 2026-11-13 in git history). It came from the projection, which never drove
  // the divergence to zero. The staggered solver does, so with the inflow shut a running river
  // now comes to rest: the through-flow stops at once and what is left turning about decays,
  // slowly, since little but the drag of narrow openings and diffusion takes it out. Measured
  // 2026-11-18 from a developed flow over this bed: mean 0.23 after 120 steps, 0.17 after
  // 360, 0.095 after 1200. The check asks that it decays (the mean at least halves from 120 to
  // 1200 steps) and holds the 1200-step mean to twice the measured value, the rule as before.
  const STILL_TOL_MEAN = 0.19;
  const STILL_TOL_MAX  = 0.70;
  {
    const U = S().U, V = S().V;
    app.setFriction(0);
    const w = S().width, h = S().height;
    app.setBedPoints([{ x: w * 0.15, z: 10 }, { x: w * 0.5, z: 120 }, { x: w * 0.85, z: 20 }]);
    app.rebuildUserBedGrid();
    app.updateBedBuffer();
    const sample = () => {
      let mx = 0, s = 0, c = 0;
      for (let i = 0; i < U.length; i++) {
        const m = Math.abs(U[i]) + Math.abs(V[i]);
        if (!isFinite(m)) continue;
        if (m > mx) mx = m;
        s += m; c++;
      }
      return { max: mx, mean: s / Math.max(c, 1) };
    };
    for (let k = 0; k < 150; k++) app.velocityStep();   // a developed flow over the bed
    const keep = app.run("[u.slice(), v.slice()]");
    app.setInflow(0);
    // 9a. From true rest nothing may move.
    {
      app.run("u.fill(0); v.fill(0)");
      for (let k = 0; k < 600; k++) app.velocityStep();
      const r = sample();
      check(app.run("depthGrid") !== null && r.max < 1e-9,
            "still water over a sloping bed stays still", `max |u|+|v| ${r.max.toExponential(1)} after 600 steps, bed in the solver: ${app.run("depthGrid") !== null}`);
    }
    // 9b. From the developed flow, with the inflow shut.
    globalThis.__keep = keep;
    app.run("u.set(globalThis.__keep[0]); v.set(globalThis.__keep[1])");
    const marks = [120, 360, 1200];
    const out = [], means = [];
    let done = 0;
    for (const m of marks) {
      while (done < m) { app.velocityStep(); done++; }
      const r = sample();
      means.push(r.mean);
      out.push(`n=${m}: max ${r.max.toExponential(2)} mean ${r.mean.toExponential(2)}`);
    }
    const s = sample();
    check(isFinite(s.max) && means[2] <= 0.5 * means[0] && means[1] <= means[0] && s.mean <= STILL_TOL_MEAN && s.max <= STILL_TOL_MAX,
          "with the inflow shut the water slows toward rest",
          `${out.join(" | ")} (tol at 1200: mean ${STILL_TOL_MEAN}, max ${STILL_TOL_MAX})`);
  }

  // ---------------------------------------------------------------- the drawn bed reaches the flow
  // The velocity solver used to ignore the bed entirely (it steered particles only). These
  // checks pin the depth-averaged behaviour: discharge h*u is what is conserved, not u.
  {
    const st0 = S(), w = st0.width, NX = st0.NX, NY = st0.NY, IXf = (i, j) => i + j * (NX + 2);
    const savedBed = st0.bedPoints, savedXS = app.run("bedXSections"), savedObs = st0.obstacles;
    app.setObstacles([]);
    app.run("depoGrid.fill(0)");          // earlier checks left deposit, which is bed now
    app.run("bedXSections = []; friction = 0; fricGrid = null; fricDirty = true; solidMaskDirty = true; buildSolidMask()");
    app.setInflow(2.5);
    // Time-mean u for a bed, started from uniform flow so no run inherits the last one's field.
    const runMean = (pts) => {
      app.setBedPoints(pts); app.rebuildUserBedGrid();
      app.run("u.fill(inflowVel); v.fill(0)");
      for (let k = 0; k < 500; k++) app.velocityStep();
      const m = new Float64Array(st0.U.length), n = 60;
      for (let k = 0; k < n; k++) { app.velocityStep(); const U = S().U; for (let q = 0; q < m.length; q++) m[q] += U[q] / n; }
      return m;
    };
    const col = (m, i) => { let a = 0; for (let j = 1; j <= NY; j++) a += m[IXf(i, j)]; return a / NY; };

    const flat = runMean([]);
    check(app.run("depthGrid") === null && Math.abs(col(flat, NX >> 1) - 2.5) < 0.01,
          "with no bed drawn every depth is 1 and the channel runs at the inflow speed", `mid-channel u ${col(flat, NX >> 1).toFixed(3)}`);

    // A rise across the whole width: one-dimensional, so u must scale as 1/depth.
    const hump = runMean([{ x: w * 0.1, z: 0 }, { x: w * 0.5, z: 160 }, { x: w * 0.9, z: 0 }]);
    const H = app.run("depthGrid");
    if (!H) {
      check(false, "flow speeds up over a full-width rise by the depth ratio", "the solver has no depth grid with a bed drawn");
      check(false, "discharge is conserved along the channel over a bed", "no depth grid");
    } else {
      const ic = NX >> 1, up = col(hump, 6), crest = col(hump, ic), want = H[IXf(6, 1)] / H[IXf(ic, 1)];
      check(Math.abs(crest / up / want - 1) < 0.03,
            "flow speeds up over a full-width rise by the depth ratio", `u crest/upstream ${(crest / up).toFixed(3)}, depth ratio ${want.toFixed(3)}`);
      let qmin = Infinity, qmax = -Infinity;
      for (let i = 3; i <= NX - 2; i++) { let q = 0; for (let j = 1; j <= NY; j++) q += H[IXf(i, j)] * hump[IXf(i, j)]; q /= NY; qmin = Math.min(qmin, q); qmax = Math.max(qmax, q); }
      check(qmin > 0 && (qmax - qmin) / 2.5 < 0.01, "discharge is conserved along the channel over a bed", `h*u from ${qmin.toFixed(3)} to ${qmax.toFixed(3)} against an inflow of 2.5`);
    }

    // Raising the whole bed by the same amount changes the depth everywhere and the flow nowhere.
    const raised = runMean([{ x: 0, z: 100 }, { x: w, z: 100 }]);
    let d = 0; for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) d = Math.max(d, Math.abs(raised[IXf(i, j)] - flat[IXf(i, j)]));
    check(app.run("depthGrid") !== null && d / 2.5 < 0.02, "a uniformly raised bed leaves the flow unchanged", `max |u - flat| ${(d / 2.5 * 100).toFixed(2)}% of inflow`);

    // Accumulated deposit is bed too. A band of deposit across the channel, with nothing drawn,
    // must speed the flow up by the depth ratio just as a drawn rise does.
    {
      const h = st0.height, x0 = w * 0.45, x1 = w * 0.55;
      app.run("depoGrid.fill(0)");
      for (let pass = 0; pass < 40; pass++)
        for (let y = 2; y < h; y += 4) for (let x = x0; x <= x1; x += 4) app.run("addDeposit")(x, y, 4);
      const depo = runMean([]);
      const Hd = app.run("depthGrid");
      if (!Hd) check(false, "accumulated deposit shallows the flow like a drawn bed", "no depth grid with deposit on the bed");
      else {
        const ic = Math.round((w * 0.5) / st0.cellW), up = col(depo, 6), over = col(depo, ic), want = Hd[IXf(6, NY >> 1)] / Hd[IXf(ic, NY >> 1)];
        check(want > 1.05 && Math.abs(over / up / want - 1) < 0.03,
              "accumulated deposit shallows the flow like a drawn bed", `u over deposit/upstream ${(over / up).toFixed(3)}, depth ratio ${want.toFixed(3)}`);
      }
      app.run("depoGrid.fill(0)");
      const cleared = runMean([]);
      check(app.run("depthGrid") === null && Math.abs(col(cleared, NX >> 1) - 2.5) < 0.01,
            "clearing the deposit returns the solver to a flat bed", `mid-channel u ${col(cleared, NX >> 1).toFixed(3)}`);
    }

    app.setBedPoints(savedBed); app.run("bedXSections = globalThis.__xs", (globalThis.__xs = savedXS)); app.rebuildUserBedGrid();
    app.setObstacles(savedObs); app.run("solidMaskDirty = true");
  }

  // ---------------------------------------------------------------- the staggered solver conserves water at obstacles
  // The collocated solver this replaced lost or made water at obstacles (2026-11-17 stress
  // test, items 5, 20, 21): a gap in a wall passed 12-45% of the flow, the flow behind a wide
  // wall was up to 170% of the inflow, a wall dropped into running water left 45-66% flowing
  // behind it, and under friction the plain projection lost 99.9% of the discharge by the
  // outflow. The MAC solver carries the normal velocity on faces and solves div(h u) = 0 to a
  // residual, so the discharge through every column of faces is the inflow's, less what a
  // dammed pond stores. The collocated solver failed checks 1-3 (dev/MAC-GRID.md).
  //
  // Discharge here is the sum of h * u over a column of faces (mac.hU, mac.uF), and also over
  // a column of cells (depthGrid, u), which is what the stress test measured and what the
  // particles see. The tolerance is 0.5% of the inflow's discharge: measured spread is 0.001%
  // on faces and 0.1% on cells (where the depth is taken at the centre, not on the face).
  {
    const st0 = S(), NX = st0.NX, NY = st0.NY, IXf = (i, j) => i + j * (NX + 2);
    const keep = { obs: app.run("JSON.stringify(obstacles)"), bed: st0.bedPoints,
                   xs: app.run("bedXSections"), fric: app.run("friction"), inflow: st0.inflowVel };
    const clips = [{ start: 0, dur: 1e9 }];
    const setScene = (obs, bed, fric) => {
      app.run(`obstacles = ${JSON.stringify(obs)}; buildSolidMask(); solidMaskDirty = false;
               bedXSections = []; depoGrid.fill(0); friction = ${fric}; fricGrid = null; fricDirty = true; inflowVel = 2.5;
               restartFlow(false); simTime = 6.4`);
      app.setBedPoints(bed); app.rebuildUserBedGrid();
    };
    const steps = (n) => { for (let k = 0; k < n; k++) app.run("simTime += DT; model.step()"); };
    const faceQ = (i) => app.run(`(() => { let s = 0; for (let j = 1; j <= NY; j++) { let c = IX(${i}, j); s += mac.hU[c] * mac.uF[c]; } return s; })()`);
    const cellQ = (i) => { const U = S().U, sol = S().solid, Hg = app.run("depthGrid"); let s = 0; for (let j = 1; j <= NY; j++) { const c = IXf(i, j); if (!sol[c]) s += (Hg ? Hg[c] : 1) * U[c]; } return s; };
    const wallCol = () => { const sol = S().solid; let best = 0, bi = 0; for (let i = 1; i <= NX; i++) { let n = 0; for (let j = 1; j <= NY; j++) if (sol[IXf(i, j)]) n++; if (n > best) { best = n; bi = i; } } return [bi, NY - best]; };
    const spread = (qs, q0) => Math.max(...qs.map(q => Math.abs(q / q0 - 1)));
    const bedPts = [{ x: 150, z: 10 }, { x: 600, z: 120 }, { x: 1000, z: 20 }].map(p => ({ x: p.x * st0.width / 1200, z: p.z }));
    const gapWall = { type: "rect", x: st0.width * 0.5, y: st0.height * 0.45, w: 40, h: st0.height * 0.875, rotation: 0, clips };

    // 1. A gap in a wall passes all the water, plain and over a drawn bed.
    for (const [label, bed] of [["", []], [" over a drawn bed", bedPts]]) {
      setScene([gapWall], bed, 0);
      steps(150);
      const [wc, open] = wallCol(), q0 = faceQ(0);
      const fq = [15, wc, wc + 2, 100, 140, NX].map(faceQ), cq = [15, wc, 140].map(cellQ);
      const ok = open > 0 && open < NY / 4 && spread(fq, q0) < 0.005 && spread(cq, q0) < 0.005;
      check(ok, "MAC: a gap in a wall passes all the inflow" + label,
        `${open} rows open at column ${wc}; faces ${fq.map(q => (100 * q / q0).toFixed(2)).join(", ")}% and cells upstream, at the gap, downstream ${cq.map(q => (100 * q / q0).toFixed(1)).join(", ")}% of the inflow ${q0.toFixed(1)}`);
    }

    // 2. A wall dropped into running water, across part of the channel: the flow behind it is
    // the inflow's from the first step after.
    {
      setScene([], bedPts, 0);
      steps(150);
      app.run(`obstacles = ${JSON.stringify([gapWall])}; solidMaskDirty = true; buildSolidMask(); solidMaskDirty = false`);
      steps(1);
      const qGap = [15, wallCol()[0], 100, 140].map(faceQ), q0g = faceQ(0);
      check(spread(qGap, q0g) < 0.005, "MAC: a wall dropped into running water conserves the flow at once",
        `gap wall, one step after: ${qGap.map(q => (100 * q / q0g).toFixed(2)).join(", ")}% of the inflow upstream, at the gap, behind`);
    }

    // 2b. Across all of it, the wall is a dam (Brad, 2026-11-18: spill over when enough water
    // or sediment has built up). The inflow is stored as a pond whose level rises; nothing
    // passes until the level reaches the crest, WALL_FREEBOARD above the river; then the wall
    // spills as a weir. Water is conserved throughout: inflow = what the pond stores + what
    // goes downstream.
    {
      const fullWall = { ...gapWall, h: st0.height * 3 };
      setScene([], [], 0);
      steps(150);
      app.run(`obstacles = ${JSON.stringify([fullWall])}; buildSolidMask(); solidMaskDirty = false`);
      steps(1);
      const pond = app.run("[mac.nPond, mac.weirWidth, WALL_FREEBOARD, MAC_ADV]");
      const qIn = app.run("mac.qIn");
      // Steps until the level reaches the crest, from the pond's area and the inflow.
      const fillSteps = Math.ceil(pond[2] * pond[0] / (qIn * pond[3]));
      steps(Math.max(1, fillSteps - 3));
      const before = [app.run("mac.spilling"), Math.max(...[100, 140, NX].map(i => Math.abs(faceQ(i))))];
      steps(40);
      const after = app.run("[mac.spilling, mac.head, mac.qSpill, mac.qIn, mac.level]");
      const down = [100, 140, NX].map(faceQ);
      // The pond stores qIn - qSpill each step; downstream carries qSpill.
      const okFill = !before[0] && before[1] < 0.005 * qIn;
      const okSpill = after[0] && after[2] > 0 && spread(down, after[2]) < 0.01;
      check(pond[0] > 0 && okFill && okSpill, "MAC: a wall across the whole channel holds the river until the pond reaches its crest, then spills",
        `pond ${pond[0]} cells, crest ${pond[1]} cells long; ${fillSteps - 3} steps in (crest due at ${fillSteps}): spilling ${before[0]}, largest discharge behind ${before[1].toExponential(1)}; 40 steps later: head ${after[1].toFixed(3)}, spill ${after[2].toFixed(1)} of ${after[3].toFixed(1)}, discharge behind ${down.map(q => q.toFixed(1)).join(", ")}`);
      // Long after, the spill carries the whole inflow (the pond has stopped rising).
      steps(1500);
      const late = app.run("[mac.qSpill, mac.qIn, mac.head]"), downL = [100, NX].map(faceQ);
      check(Math.abs(late[0] / late[1] - 1) < 0.02 && spread(downL, late[1]) < 0.03,
        "MAC: a spilling dam settles to passing all the inflow over its crest",
        `after 1500 more steps: spill ${late[0].toFixed(1)} of an inflow of ${late[1].toFixed(1)}, head over the crest ${late[2].toFixed(3)} (weir law ${((late[1] / (app.run("WEIR_C") * pond[1])) ** (2 / 3)).toFixed(3)}); discharge behind ${downL.map(q => q.toFixed(1)).join(", ")}`);
      // Grains go over a spilling crest instead of bouncing off it. One grain, one frame: the
      // turbulent spread is switched off for it, since one random step can outweigh a frame's
      // drift.
      const g = app.run(`(() => { const pass = model.passable; if (!pass) return null; const e0 = SPREAD_E; SPREAD_E = 0;
        let c = -1; for (let k = 0; k < pass.length; k++) if (pass[k]) { c = k; break; }
        const W = NX + 2, i = c % W, j = (c - i) / W, x = (i + 0.5) * cellW, y = (j + 0.5) * cellH;
        const keepP = particles; particles = [{ x, y, vx: 0, vy: 0, born: simTime }];
        updateParticles(); const p = particles[0]; particles = keepP; SPREAD_E = e0;
        return [x, y, p ? p.x : null, p ? p.y : null, getVelocityAt(x, y).vx]; })()`);
      check(g && g[2] !== null && g[2] > g[0] && Math.abs(g[3] - g[1]) < 2 && g[4] > 0,
        "MAC: grains cross a spilling crest with the water",
        g ? `grain on the crest at ${g[0].toFixed(0)},${g[1].toFixed(0)} moved to ${g[2] === null ? 'gone' : g[2].toFixed(1) + ',' + g[3].toFixed(1)}; water there ${g[4].toFixed(1)} px/frame` : "nothing passable");
      // Sediment settling in the pond takes up room: the level rises by its volume.
      setScene([], [], 0);
      app.run(`obstacles = ${JSON.stringify([fullWall])}; buildSolidMask(); solidMaskDirty = false`);
      steps(2);
      const l0 = app.run("mac.level"), s0 = app.run("mac.store");
      app.run("for (let y = 2; y < height; y += 4) for (let x = cellW * 3; x < width * 0.4; x += 4) addDeposit(x, y, 20); model.bedChanged()");
      steps(1);
      const r = app.run(`(() => { let sed = 0; for (let k = 0; k < mac.nPond; k++) { let c = mac.pondCells[k]; sed += mac.h0[c] - depthGrid[c]; } return [mac.level, mac.store, sed / mac.nPond]; })()`);
      const want = r[1] / pond[0] + r[2];
      check(r[2] > 0.005 && Math.abs(r[0] - want) < 1e-9 && r[0] > l0 + r[2] * 0.99,
        "MAC: sediment settling in a pond lifts its level",
        `level ${l0.toFixed(4)} -> ${r[0].toFixed(4)}, of which sediment ${r[2].toFixed(4)} and water ${(r[1] / pond[0]).toFixed(4)}`);
      app.run("depoGrid.fill(0); model.bedChanged()");
    }

    // 2c. A narrow opening loses head (K_OPEN), so less of the river goes through a slot. The
    // scene is the stress test's R8: a wall leaving a 2-row slot at the bank and a 24-row
    // gap. Potential flow (dev/mac-grid/potential.py) puts 22% of the discharge through the
    // slot, and the solver at the old advection scale gave 21%. At the particles' scale
    // (MAC_ADV) diffusion counts for more and the slot carries 8%; the head loss takes that
    // to 7%. The check runs the scene with K_OPEN and without, from the same start.
    {
      const H0 = st0.height, rowsPx = H0 / NY;
      const slotWall = [{ type: "rect", x: st0.width * 0.45, y: rowsPx * 2 + (H0 * 0.5 - rowsPx * 2) / 2, w: 40, h: H0 * 0.5 - rowsPx * 2, rotation: 0, clips },
                        { type: "rect", x: st0.width * 0.45, y: H0 * 0.5 + rowsPx * 24 + (H0 * 0.5 - rowsPx * 24) / 2, w: 40, h: H0 * 0.5 - rowsPx * 24, rotation: 0, clips }];
      const share = () => app.run(`(() => { const sol = solid; let i = 0, best = 0; for (let q = 1; q <= NX; q++) { let n = 0; for (let j = 1; j <= NY; j++) if (sol[IX(q, j)]) n++; if (n > best) { best = n; i = q; } }
        let runs = [], cur = null; for (let j = 1; j <= NY; j++) { const c = IX(i, j); if (!sol[c]) { if (!cur) { cur = { j0: j, q: 0 }; runs.push(cur); } cur.q += mac.hU[c] * mac.uF[c]; } else cur = null; }
        const tot = runs.reduce((a, b) => a + b.q, 0); return [runs.length, runs.length ? runs[0].q / tot : NaN]; })()`);
      const k = app.run("K_OPEN");
      setScene(slotWall, [], 0); steps(300);
      const withLoss = share();
      app.run("K_OPEN = 0");
      setScene(slotWall, [], 0); steps(300);
      const without = share();
      app.run(`K_OPEN = ${k}`);
      check(withLoss[0] === 2 && without[0] === 2 && k > 0 && withLoss[1] < 0.9 * without[1], "MAC: a narrow slot loses head and carries less of the river",
        `the 2-row slot carries ${(100 * withLoss[1]).toFixed(1)}% of the flow with the head loss (K_OPEN ${k}), ${(100 * without[1]).toFixed(1)}% without (inviscid 22%)`);
    }

    // 2d. Object heights (Brad, 2026-11-18). A wall across the whole channel whose top is
    // under the water is a sill: not solid, raised bed, so the river goes over it with all of
    // its water and speeds up by the depth ratio, and grains cross it. Half the depth here.
    {
      const sill = { ...gapWall, h: st0.height * 3, w: 60, top: -1.0 };
      setScene([sill], [], 0);
      steps(150);
      const ic = Math.round(sill.x / st0.cellW), Hd = app.run("depthGrid");
      const solidN = app.run(`(() => { let n = 0; for (let k = 0; k < solid.length; k++) n += solid[k]; return n; })()`);
      const q = [15, ic, 140, NX].map(faceQ), q0 = faceQ(0);
      const uOver = app.run(`(() => { let a = 0; for (let j = 5; j <= NY - 5; j++) a += u[IX(${ic}, j)]; return a / (NY - 9); })()`);
      const uUp = app.run(`(() => { let a = 0; for (let j = 5; j <= NY - 5; j++) a += u[IX(15, j)]; return a / (NY - 9); })()`);
      const want = Hd ? Hd[IXf(15, NY >> 1)] / Hd[IXf(ic, NY >> 1)] : NaN;
      check(solidN === 0 && Hd && Math.abs(Hd[IXf(ic, NY >> 1)] - 0.5) < 1e-6 && spread(q, q0) < 0.005 && Math.abs(uOver / uUp / want - 1) < 0.05,
        "MAC: an object with its top under the water is a sill the river flows over",
        `top -1.0 m: ${solidN} solid cells, depth over it ${Hd ? Hd[IXf(ic, NY >> 1)].toFixed(3) : 'none'}; discharge ${q.map(x => (100 * x / q0).toFixed(2)).join(", ")}% of the inflow; speed over it ${(uOver / uUp).toFixed(3)} times upstream, depth ratio ${want.toFixed(3)}`);
    }
    // A dam of two walls, the upper half 0.2 m above the water and the lower 1.5 m, at the
    // lowest inflow (0.5): once the pond passes 0.2 m it spills over the low half only, and
    // settles where that half alone passes the inflow. (At the default inflow the head that
    // half needs, over 3 m, tops the tall half too, and both spill.)
    {
      const H0 = st0.height, wall = (y, h, top) => ({ type: "rect", x: st0.width * 0.5, y, w: 40, h, rotation: 0, clips, top });
      setScene([wall(H0 * 0.25 - 20, H0 * 0.5 + 40, 0.2), wall(H0 * 0.75 + 20, H0 * 0.5 + 40, 1.5)], [], 0);
      app.run("inflowVel = 0.5");
      steps(2500);
      const r = app.run(`(() => { const M = mac, W = NX + 2; let lo = 0, hi = 0, nLo = 0;
        for (let f = 0; f < M.weirWidth; f++) if (M.weirFb[f] < 0.2) nLo++;
        let i = 0, best = 0; for (let q = 1; q <= NX; q++) { let n = 0; for (let j = 1; j <= NY; j++) if (solid[IX(q, j)]) n++; if (n > best) { best = n; i = q; } }
        for (let j = 1; j <= NY; j++) { const c = IX(i, j), q = M.hU[c] * M.uF[c]; if (j <= NY / 2) lo += q; else hi += q; }
        return [M.spilling, M.level, M.qSpill, M.qIn, lo, hi, nLo]; })()`);
      const lvl = 0.1 + Math.pow(r[3] / (app.run("WEIR_C") * r[6]), 2 / 3);
      check(r[0] && Math.abs(r[2] / r[3] - 1) < 0.02 && Math.abs(r[5]) < 0.005 * r[3] && Math.abs(r[4] / r[3] - 1) < 0.02 && Math.abs(r[1] - lvl) < 0.01,
        "MAC: a dam spills over its lowest wall, by the weir law for that wall alone",
        `level ${r[1].toFixed(3)} (weir law over the ${r[6]} faces of the 0.2 m wall: ${lvl.toFixed(3)}); spill ${r[2].toFixed(1)} of ${r[3].toFixed(1)}; over the low half ${(100 * r[4] / r[3]).toFixed(1)}%, the high half ${(100 * r[5] / r[3]).toFixed(2)}%`);
    }

    // 3. No face that touches a solid cell carries water, and every connected cell has
    // div(h u) within the solver tolerance.
    {
      setScene([{ type: "circle", x: st0.width * 0.3, y: st0.height * 0.4, w: 90, h: 90, rotation: 0, clips },
                { type: "rect", x: st0.width * 0.6, y: st0.height * 0.6, w: 120, h: 50, rotation: 35, clips }], bedPts, 1);
      steps(100);
      const r = app.run(`(() => { const M = mac, W = NX + 2; let leak = 0, div = 0;
        for (let j = 1; j <= NY; j++) for (let i = 0; i <= NX; i++) { let c = IX(i, j);
          let a = i >= 1 && solid[c], b = i < NX && solid[c + 1]; if ((a || b) && M.uF[c] !== 0) leak++; }
        for (let j = 0; j <= NY; j++) for (let i = 1; i <= NX; i++) { let c = IX(i, j);
          let a = j >= 1 && solid[c], b = j < NY && solid[c + W]; if ((a || b || j === 0 || j === NY) && M.vF[c] !== 0) leak++; }
        return [leak, M.nCells]; })()`);
      // Friction acts before the solve, so the divergence after it is the solver's own.
      steps(1);
      const d = app.run(`(() => { const M = mac, W = NX + 2; let mx = 0; for (let k = 0; k < M.nCells; k++) { let c = M.cells[k];
        let q = M.hU[c] * M.uF[c] - M.hU[c-1] * M.uF[c-1] + M.hV[c] * M.vF[c] - M.hV[c-W] * M.vF[c-W]; mx = Math.max(mx, Math.abs(q)); } return mx; })()`);
      const tol = app.run("MAC_TOL");
      check(r[0] === 0 && d <= tol * 1.0001, "MAC: no face into a solid carries water, and div(h u) is solved away in every cell",
        `${r[0]} faces against a solid carry water; largest |div(h u)| ${d.toExponential(2)} over ${r[1]} cells (tolerance ${tol})`);
    }

    // 4. Friction does not drain the channel: the discharge is the same at every column
    // whatever its value; the collocated solver's plain projection lost 99.9% of it by the
    // outflow at friction 3.
    {
      setScene([], [], 3);
      steps(13);    // about one second, when the plain projection was worst
      const q = [5, 40, 80, 120, 155].map(cellQ);
      check(spread(q, q[0]) < 0.005, "MAC: friction does not drain the river along the channel",
        `friction 3, one second from rest: discharge at columns 5, 40, 80, 120, 155 is ${q.map(x => x.toFixed(1)).join(", ")}`);
    }

    // 5. Rough ground turns the water aside. A patch painted across the middle third of the
    // channel: less of the river goes through it than through the same rows unpainted, and the
    // column still carries all of it.
    {
      const rows = (i) => app.run(`(() => { let a = 0, t = 0; for (let j = 1; j <= NY; j++) { let c = IX(${i}, j), q = mac.hU[c] * mac.uF[c]; t += q; if (j > NY / 3 && j <= 2 * NY / 3) a += q; } return [a / t, t]; })()`);
      setScene([], [], 0);
      steps(100);
      const ic = NX >> 1, plain = rows(ic);
      app.run("ensureFricGrid(); fricGrid.fill(0); for (let y = height / 3; y <= 2 * height / 3; y += 10) for (let x = width * 0.4; x <= width * 0.6; x += 10) { fricPaint = 3; fricRadius = 20; paintFriction(x, y, 1); } fricPaint = 1; fricRadius = 40");
      steps(100);
      const rough = rows(ic), q0 = faceQ(0);
      check(rough[0] < plain[0] - 0.02 && Math.abs(rough[1] / q0 - 1) < 0.005, "MAC: painted roughness turns the water aside without losing any",
        `the middle third of the channel carries ${(100 * plain[0]).toFixed(1)}% of the river, ${(100 * rough[0]).toFixed(1)}% when painted rough; the column carries ${(100 * rough[1] / q0).toFixed(2)}% of the inflow`);
      app.run("fricGrid.fill(0); fricDirty = true; redrawFricBuffer()");
    }

    app.run(`obstacles = ${keep.obs}; buildSolidMask(); solidMaskDirty = true; depoGrid.fill(0); friction = ${keep.fric}; fricDirty = true; inflowVel = ${keep.inflow}; restartFlow(false)`);
    app.setBedPoints(keep.bed); app.run("bedXSections = globalThis.__xs", (globalThis.__xs = keep.xs)); app.rebuildUserBedGrid();
    for (let k = 0; k < 80; k++) app.run("simTime += DT; model.step()");
  }

  // ---------------------------------------------------------------- a terrain: real ground under the river
  // Imported surfaces, stage 2 steps 1 and 2 (2026-12-10). setTerrain gives the river the ground's height
  // in metres at every flow cell and a water level; depth is the level less the ground, and ground at or
  // above the water, or missing, is dry.
  {
    const keep = app.run("JSON.stringify({ obs: obstacles, inflow: inflowVel, fric: friction })");
    const W0 = app.run("width"), H0 = app.run("height");     // a terrain gives the canvas its proportions: put back at the end
    app.run("depoGrid.fill(0); rebuildDepthGrid(); globalThis.__d0 = depthGrid ? Float32Array.from(depthGrid) : null");   // the plain river's depths, to come back to
    const run = (fn, level, frames = 150) => { globalThis.__tz = new Float32Array(S().NX * S().NY); const NXv = S().NX;
      for (let j = 0; j < S().NY; j++) for (let i = 0; i < NXv; i++) globalThis.__tz[i + NXv * j] = fn(i + 1, j + 1);
      app.run(`obstacles = []; friction = 0; fricDirty = true; inflowVel = 2.5; depoGrid.fill(0); setTerrain({ z: globalThis.__tz, cell: 2.5, level: ${level}, manning: 0 }); buildSolidMask(); restartFlow(false)`);
      for (let k = 0; k < frames; k++) app.run("simTime += DT; model.step()"); };
    const NX = S().NX, NY = S().NY;
    const colQ = (i) => app.run(`(() => { let q = 0; for (let j = 1; j <= NY; j++) q += mac.hU[IX(${i}, j)] * mac.uF[IX(${i}, j)]; return q; })()`);
    const uAt = (i, j) => app.run(`u[IX(${i}, ${j})]`), vAt = (i, j) => app.run(`v[IX(${i}, ${j})]`);

    // 1. level ground: one depth everywhere, so the river runs as it does with no bed at all
    run(() => -2, 0);
    const flat = [uAt(40, 20), uAt(80, 45), uAt(120, 70)], dref = app.run("terrain.dref");
    check(Math.abs(dref - 2) < 1e-6 && flat.every(x => Math.abs(x - 2.5) < 0.2), "terrain: level ground 2 m under the water runs as a plain channel",
      `deepest water ${dref.toFixed(2)} m, speed ${flat.map(x => x.toFixed(2)).join(", ")} (inflow 2.5)`);

    // 2. a rise right across the channel: 4 m of water, 1 m over the rise, so four times the speed over it
    run((i) => (i > 70 && i <= 90) ? -1 : -4, 0, 300);
    const deepU = uAt(30, 45), riseU = uAt(80, 45), qs = [5, 60, 80, 100, 155].map(colQ);
    check(Math.abs(riseU / deepU - 4) < 0.25 && Math.max(...qs) - Math.min(...qs) < 0.005 * qs[0], "terrain: over a rise the water speeds up by the ratio of the depths, and none is lost",
      `speed ${deepU.toFixed(2)} in 4 m, ${riseU.toFixed(2)} in 1 m (ratio ${(riseU / deepU).toFixed(2)}); discharge by column ${qs.map(x => x.toFixed(3)).join(", ")}`);

    // 3. the water level decides what is dry: an island 0.5 m high is dry at level 0 and under water at level 1,
    //    and ground the model does not cover (NaN) is dry at any level
    const island = (i, j) => (j <= 4 ? NaN : (i > 60 && i <= 100 && j > 30 && j <= 60) ? 0.5 : -2);
    run(island, 0);
    const dry0 = app.run("(() => { let n = 0; for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) n += solid[IX(i, j)]; return n; })()");
    const inIsland = Math.hypot(uAt(80, 45), vAt(80, 45)), q0 = [5, 80, 155].map(colQ), beside = uAt(80, 15);
    run(island, 1);
    const dry1 = app.run("(() => { let n = 0; for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) n += solid[IX(i, j)]; return n; })()");
    const over = uAt(80, 45);
    check(dry0 === 40 * 30 + 4 * NX && dry1 === 4 * NX && inIsland === 0 && beside > 2.6 && over > 2.6 && Math.max(...q0) - Math.min(...q0) < 0.005 * q0[0],
      "terrain: ground above the water is dry and the river goes round it; raise the water and it runs over; ground the model lacks stays dry",
      `${dry0} dry cells at level 0 (island 1200 + 4 uncovered rows), ${dry1} at level 1; speed on the island ${inIsland}, beside it ${beside.toFixed(2)}, over it when under water ${over.toFixed(2)}`);

    // 4. water cut off by dry ground stands still, and is not a dam's pond
    run((i, j) => (i > 50 && i <= 110 && j > 20 && j <= 70 && !(i > 60 && i <= 100 && j > 30 && j <= 60)) ? 1 : -2, 0);
    const pool = Math.hypot(uAt(80, 45), vAt(80, 45)), ponds = app.run("mac.nPond"), wetPool = app.run("solid[IX(80, 45)]");
    check(pool === 0 && ponds === 0 && wetPool === 0, "terrain: a pool ringed by dry ground stands still and does not fill like a dam's pond", `speed in the pool ${pool}, pond cells ${ponds}`);

    // 5. the inflow by depth: across a section 4 m deep on one side and 0.5 m on the other, the shallow side
    //    comes in slower by (0.5 / 4)^(2/3) = 0.25
    run((i, j) => (j <= NY / 2 ? -4 : -0.5), 0, 60);
    const fin = app.run("[mac.uF[IX(0, 20)], mac.uF[IX(0, 70)]]");
    check(Math.abs(fin[0] - 2.5) < 0.2 && Math.abs(fin[1] / fin[0] - 0.25) < 0.03, "terrain: shallow water comes in slower, as depth to the two thirds",
      `inflow ${fin[0].toFixed(2)} in 4 m, ${fin[1].toFixed(2)} in 0.5 m (ratio ${(fin[1] / fin[0]).toFixed(3)}, 0.250 expected)`);

    // 6. deposit lies on the ground and takes depth away; taking the terrain off puts the plain river back
    run(() => -1, 0, 20);
    const d0 = app.run("depthGrid[IX(80, 45)] * terrain.dref");
    app.run("depoGrid.fill(64); model.bedChanged(); rebuildDepthGrid()");
    const d1 = app.run("depthGrid[IX(80, 45)] * terrain.dref");
    app.run("depoGrid.fill(0); setTerrain(null); buildSolidMask(); rebuildDepthGrid()");
    const back = app.run("[(() => { const a = globalThis.__d0; if (!a || !depthGrid) return a === null && depthGrid === null; for (let c = 0; c < a.length; c++) if (a[c] !== depthGrid[c]) return false; return true; })(), (() => { let n = 0; for (const x of solid) n += x; return n; })()]");
    check(Math.abs(d0 - 1) < 1e-6 && Math.abs((d0 - d1) - 0.2) < 0.01 && back[0] === true && back[1] === 0, "terrain: deposit takes depth off the water at its usual scale, and removing the terrain restores the plain river",
      `1 m of water, ${d1.toFixed(3)} m with 64 px (0.2 m) of deposit; without the terrain: depths as before ${back[0]}, ${back[1]} solid cells`);

    // 7. a river on a gradient: the bed falls 2 m along the reach. Under one flat level, set for 1 m of water
    //    at the outflow, the upstream half of the bed stands above the water: dry, and nothing flows. With an
    //    upstream level 2 m higher the surface runs parallel to the bed, the water is 1 m deep all along and
    //    the speed is the same from end to end.
    const fall = (i) => -2 * (i - 0.5) / NX;               // the bed: 0 m at the inflow edge to -2 m at the outflow
    const runT = (t, frames = 200) => { globalThis.__tz = new Float32Array(NX * NY); for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) globalThis.__tz[i + NX * j] = fall(i + 1);
      globalThis.__tt = Object.assign({ z: globalThis.__tz, cell: 2.5, manning: 0 }, t);
      app.run("obstacles = []; friction = 0; fricDirty = true; inflowVel = 2.5; depoGrid.fill(0); setTerrain(globalThis.__tt); buildSolidMask(); restartFlow(false)");
      for (let q = 0; q < frames; q++) app.run("simTime += DT; model.step()"); };
    const dAt = (i) => app.run(`depthGrid[IX(${i}, 45)] * terrain.dref`);
    runT({ level: -1 });
    const flatDry = app.run("(() => { let n = 0; for (let i = 1; i <= NX; i++) n += solid[IX(i, 45)]; return n; })()"), flatU = uAt(155, 45);
    runT({ level: -1, levelUp: 1 });
    const slopeD = [dAt(1), dAt(80), dAt(NX)], slopeU = [uAt(5, 45), uAt(80, 45), uAt(155, 45)];
    check(flatDry > 0.45 * NX && flatDry < 0.6 * NX && flatU === 0
          && slopeD.every(d => Math.abs(d - 1) < 0.02) && slopeU.every(x => Math.abs(x - 2.5) < 0.1),
      "terrain: with an upstream level the water surface slopes with the river, and the depth and the speed hold along it",
      `one flat level: ${flatDry} of ${NX} cells along the reach dry, speed ${flatU}; sloping: ${slopeD.map(d => d.toFixed(2)).join(", ")} m deep, speed ${slopeU.map(x => x.toFixed(2)).join(", ")}`);
    // a slope too steep for the bed dries the upstream end out instead of inventing water
    runT({ level: -1, levelUp: -0.5 }, 5);
    const dryUp = app.run("solid[IX(1, 45)] + solid[IX(20, 45)]"), wetDown = app.run("solid[IX(150, 45)]");
    check(dryUp === 2 && wetDown === 0, "terrain: where the sloping surface lies under the ground, the ground is dry", `inflow end dry ${dryUp === 2}, outflow end wet ${wetDown === 0}`);

    // 8. speeds in metres a second: 90 m3/s through a section 225 m wide and 2 m deep is 0.2 m/s, and four
    //    times that over a rise that leaves 0.5 m of water; with no discharge set the speeds are the solver's
    globalThis.__tz = new Float32Array(NX * NY); for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) globalThis.__tz[i + NX * j] = (i >= 70 && i < 90) ? -0.5 : -2;
    globalThis.__tt = { z: globalThis.__tz, cell: 2.5, level: 0, discharge: 90, manning: 0 };
    app.run("setTerrain(globalThis.__tt); buildSolidMask(); restartFlow(false)"); for (let q = 0; q < 300; q++) app.run("simTime += DT; model.step()");
    const st = app.run("terrainStats()"), sc = st.scale, vDeep = sc * uAt(30, 45), vRise = sc * uAt(80, 45);
    app.run("terrain.discharge = 0"); const sc0 = app.run("terrainSpeedScale()");
    check(Math.abs(st.discharge - 90) < 1e-6 && Math.abs(st.inflowArea - 450) < 0.01 && Math.abs(st.inflowSpeed - 0.2) < 1e-6 && Math.abs(vDeep - 0.2) < 0.01 && Math.abs(vRise - 0.8) < 0.04 && sc0 === 1,
      "terrain: with a discharge the speeds read in metres a second",
      `${st.discharge.toFixed(1)} m3/s through ${st.inflowArea.toFixed(0)} m2: ${vDeep.toFixed(3)} m/s in 2 m of water, ${vRise.toFixed(3)} m/s in 0.5 m (0.200 and 0.800 expected); fastest ${st.maxSpeed.toFixed(2)} m/s; scale without a discharge ${sc0}`);
    // 9. the inflow through part of the edge: a level bed 2 m under the water, the river let in between 50 m
    //    and 125 m along the 225 m edge. Only those faces bring water, the whole discharge is theirs, the
    //    water spreads to fill the section downstream, and the grains come in where the water does.
    globalThis.__tz = new Float32Array(NX * NY).fill(-2);
    globalThis.__tt = { z: globalThis.__tz, cell: 2.5, level: 0, discharge: 60, inflow: [125, 50], manning: 0 };
    app.run("setTerrain(globalThis.__tt); buildSolidMask(); restartFlow(false)"); for (let q = 0; q < 400; q++) app.run("simTime += DT; model.step()");
    const seg = app.run("(() => { let open = 0, first = 0, last = 0; for (let j = 1; j <= NY; j++) if (mac.openU[IX(0, j)]) { open++; if (!first) first = j; last = j; } return [open, first, last]; })()");
    const st9 = app.run("terrainStats()"), qCols = [0, 40, 155].map(colQ), far = [uAt(150, 10), uAt(150, 45), uAt(150, 80)];
    const ys = app.run("(() => { const a = []; for (let k = 0; k < 400; k++) a.push(spawnParticle().y / cellH, respawnParticle().y / cellH); return [Math.min(...a), Math.max(...a)]; })()");
    app.run("setTerrainInflow(null)"); for (let q = 0; q < 5; q++) app.run("simTime += DT; model.step()");
    const openAll = app.run("(() => { let n = 0; for (let j = 1; j <= NY; j++) n += mac.openU[IX(0, j)]; return n; })()");
    check(seg[0] === 30 && seg[1] === 21 && seg[2] === 50 && Math.abs(st9.inflowWidth - 75) < 1e-9 && Math.abs(st9.discharge - 60) < 1e-6 && Math.abs(st9.inflowSpeed - 0.4) < 1e-6
          && Math.max(...qCols) - Math.min(...qCols) < 0.005 * qCols[0] && far.every(x => x > 0.2 * 2.5 / 3) && ys[0] >= 21 && ys[1] < 51 && openAll === NY,
      "terrain: the river can come in through part of the edge, with the whole discharge, and the grains with it",
      `faces ${seg[1]} to ${seg[2]} open (${seg[0]} of ${NY}), ${st9.inflowWidth} m wide, ${st9.discharge.toFixed(1)} m3/s at ${st9.inflowSpeed.toFixed(2)} m/s; discharge by column ${qCols.map(x => x.toFixed(2)).join(", ")}; near the outflow the speed across the section is ${far.map(x => x.toFixed(2)).join(", ")}; grains enter between rows ${ys[0].toFixed(1)} and ${ys[1].toFixed(1)}; with the segment cleared ${openAll} faces open`);
    app.run("setTerrain(null); buildSolidMask(); rebuildDepthGrid()");

    // 9b. bed friction (Manning): a section 4 m deep on one side and 0.5 m on the other, the water let in at one
    //     speed across it. With no roughness it stays that way; with n = 0.03 the shallow side slows until, far
    //     down the reach, its speed is (0.5 / 4)^(2/3) = 0.25 of the deep side's, and no water is lost.
    {
      const two = (n) => { globalThis.__tz = new Float32Array(NX * NY); for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) globalThis.__tz[i + NX * j] = j < NY / 2 ? -4 : -0.5;
        globalThis.__tt = { z: globalThis.__tz, cell: 25, level: 0, manning: n };       // 4 km of reach: long enough to come to balance
        app.run("obstacles = []; friction = 0; fricDirty = true; inflowVel = 2.5; depoGrid.fill(0); setTerrain(globalThis.__tt); buildSolidMask(); restartFlow(false)");
        for (let q = 0; q < 1500; q++) app.run("simTime += DT; model.step()");
        return { deep: uAt(140, 20), shal: uAt(140, 70), q: [5, 80, 155].map(colQ), def: app.run("terrain.manning") }; };
      const smooth = two(0), rough = two(0.03), dflt = app.run("(() => { setTerrain({ z: globalThis.__tz, cell: 25, level: 0 }); return terrain.manning; })()");
      // without friction the inflow's own depth^(2/3) split is carried down unchanged
      check(Math.abs(rough.shal / rough.deep - 0.25) < 0.03 && Math.max(...rough.q) - Math.min(...rough.q) < 0.005 * rough.q[0] && dflt === 0.03 && smooth.def === 0,
        "terrain: bed friction slows shallow water as depth to the two thirds (Manning), and loses none",
        `n 0.03, 3.5 km down a section 4 m and 0.5 m deep: ${rough.deep.toFixed(2)} and ${rough.shal.toFixed(2)} (ratio ${(rough.shal / rough.deep).toFixed(3)}, 0.250 expected); discharge by column ${rough.q.map(x => x.toFixed(1)).join(", ")}; the default n is ${dflt}`);
      // and it is the friction that holds the split: let the water in at ONE speed and see it sort itself
      const even = (n) => { app.run(`setTerrain({ z: globalThis.__tz, cell: 25, level: 0, manning: ${n} }); buildSolidMask(); restartFlow(false); mac.evenInflow = true`);
        for (let q = 0; q < 1500; q++) app.run("simTime += DT; model.step()"); const r = uAt(140, 70) / uAt(140, 20); app.run("mac.evenInflow = false"); return r; };
      const eN = even(0.03), e0 = even(0);
      check(Math.abs(eN - 0.25) < 0.05 && e0 > 0.8, "terrain: let in at one speed, the water sorts itself by depth under bed friction, and not without it",
        `shallow over deep speed far downstream: ${eN.toFixed(3)} with n 0.03 (0.250 expected), ${e0.toFixed(3)} with none`);
      app.run("setTerrain(null); buildSolidMask(); rebuildDepthGrid()");
    }

    // 11. openings on any edge (stage 3): level ground 2 m under the water, 2.5 m cells (400 m by 225 m)
    {
      const open = (list, frames = 400, z = -2) => { globalThis.__tz = new Float32Array(NX * NY).fill(z);
        globalThis.__tt = { z: globalThis.__tz, cell: 2.5, level: 0, manning: 0, openings: list };
        app.run("obstacles = []; friction = 0; fricDirty = true; inflowVel = 2.5; depoGrid.fill(0); setTerrain(globalThis.__tt); buildSolidMask(); restartFlow(false)");
        for (let q = 0; q < frames; q++) app.run("simTime += DT; model.step()"); return app.run("terrainStats()"); };
      const rowQ = (j) => app.run(`(() => { let q = 0; for (let i = 1; i <= NX; i++) q += mac.hV[IX(i, ${j})] * mac.vF[IX(i, ${j})]; return q; })()`);
      const finite = () => app.run("(() => { for (let c = 0; c < SIZE; c++) if (!isFinite(u[c]) || !isFinite(v[c])) return false; return true; })()");

      // the river turned round: in at the east edge, out at the west
      open([{ edge: 'E', kind: 'in' }, { edge: 'W', kind: 'out' }]);
      const back = [uAt(20, 20), uAt(80, 45), uAt(140, 70)], qb = [0, 80, NX].map(colQ);
      // and from the north edge to the south
      open([{ edge: 'N', kind: 'in' }, { edge: 'S', kind: 'out' }]);
      const down = [vAt(20, 20), vAt(80, 45), vAt(140, 70)], qd = [0, 45, NY].map(rowQ), across = Math.abs(uAt(80, 45));
      check(back.every(x => Math.abs(x + 2.5) < 0.2) && qb.every(q => Math.abs(q / qb[0] - 1) < 0.005) && qb[0] < 0
            && down.every(x => Math.abs(x - 2.5) < 0.2) && qd.every(q => Math.abs(q / qd[0] - 1) < 0.005) && across < 0.05 && finite(),
        "openings: the river can run from any edge to any other, east to west and north to south as well as it runs west to east",
        `east to west: speed ${back.map(x => x.toFixed(2)).join(", ")}, discharge by column ${qb.map(x => x.toFixed(2)).join(", ")}; north to south: speed ${down.map(x => x.toFixed(2)).join(", ")}, discharge by row ${qd.map(x => x.toFixed(2)).join(", ")}`);

      // a tributary: 60 m3/s in at the west edge, 30 m3/s in through 50 m of the north edge (150 to 200 m along it),
      // all of it out at the east. Upstream of the tributary the river carries 60, downstream 90.
      const tr = open([{ edge: 'W', kind: 'in', q: 60 }, { edge: 'N', kind: 'in', a: 150, b: 200, q: 30 }, { edge: 'E', kind: 'out' }], 800);
      const up = colQ(30) * tr.scale * 2 * 2.5, dn = colQ(140) * tr.scale * 2 * 2.5, nIn = app.run("mac.bIn.filter(f => !f[1]).length");
      const ys = app.run("(() => { let n = 0, top = 0; for (let k = 0; k < 2000; k++) { const p = spawnParticle(); if (p.y < 3 * cellH && p.x > 61 * cellW && p.x < 81 * cellW && p.vy > 0) top++; n++; } return top / n; })()");
      check(Math.abs(tr.discharge - 90) < 1e-6 && Math.abs(tr.openings[0] - 60) < 0.6 && Math.abs(tr.openings[1] - 30) < 0.3 && Math.abs(tr.openings[2] + 90) < 0.9
            && Math.abs(up - 60) < 0.6 && Math.abs(dn - 90) < 0.9 && nIn === 20 && Math.abs(ys - 1 / 3) < 0.05 && finite(),
        "openings: a tributary brings its own discharge in through another edge, and the river below it carries both",
        `through the openings ${tr.openings.map(x => x.toFixed(1)).join(", ")} m3/s (60 and 30 in, 90 out); the river carries ${up.toFixed(1)} above the tributary and ${dn.toFixed(1)} below; ${nIn} faces of the north edge open; ${(100 * ys).toFixed(0)}% of the grains come in with the tributary`);

      // two ways out: in at the west, out at the east and through the south edge between 250 and 350 m. What comes in goes out.
      const two = open([{ edge: 'W', kind: 'in', q: 80 }, { edge: 'E', kind: 'out' }, { edge: 'S', kind: 'out', a: 250, b: 350 }], 800);
      check(Math.abs(two.openings[0] - 80) < 0.8 && two.openings[1] < -5 && two.openings[2] < -5 && Math.abs(two.openings[0] + two.openings[1] + two.openings[2]) < 0.5 && finite(),
        "openings: with two ways out the water divides between them and none is lost",
        `in ${two.openings[0].toFixed(1)} m3/s, out ${(-two.openings[1]).toFixed(1)} at the east edge and ${(-two.openings[2]).toFixed(1)} through the south, sum ${(two.openings[0] + two.openings[1] + two.openings[2]).toFixed(2)}`);

      // no way out: nothing flows, and nothing breaks
      const shut = open([{ edge: 'W', kind: 'in', q: 50 }], 30), still = app.run("(() => { let m = 0; for (let c = 0; c < SIZE; c++) m = Math.max(m, Math.abs(u[c]), Math.abs(v[c])); return m; })()");
      check(still === 0 && finite() && app.run("mac.bIn.length") === 0, "openings: with no way out nothing flows", `fastest speed ${still}, inflow faces open ${app.run("mac.bIn.length")}`);

      // with no list the terrain is as it was: in across the west edge, out across the east
      const plain = open(null, 100), dflt = app.run("[mac.bIn.length, mac.bOut.length, mac.bIn.every(f => f[1] === 1 && f[2] === 1), mac.bOut.every(f => f[1] === 1 && f[2] === -1)]");
      check(dflt[0] === NY && dflt[1] === NY && dflt[2] && dflt[3] && Math.abs(uAt(80, 45) - 2.5) < 0.2, "openings: with none named the river comes in across the west edge and leaves across the east", `${dflt[0]} inflow faces, ${dflt[1]} outflow faces`);
      app.run("setTerrain(null); buildSolidMask(); rebuildDepthGrid()");
    }

    // 13. the bed moves (stage 4): Meyer-Peter and Mueller bedload from the real speeds, Exner, slumping
    {
      const bed = (fn, t, frames) => { globalThis.__tz = new Float32Array(NX * NY); for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) globalThis.__tz[i + NX * j] = fn(i + 1, j + 1);
        globalThis.__tt = Object.assign({ z: globalThis.__tz, cell: 2.5, level: 0, manning: 0.03, erosion: true, grain: 0.0005, morfac: 200 }, t);
        app.run("obstacles = []; friction = 0; fricDirty = true; inflowVel = 2.5; depoGrid.fill(0); setTerrain(globalThis.__tt); terrainBedReset(); terrain.erosion = globalThis.__tt.erosion; buildSolidMask(); restartFlow(false)");
        for (let q = 0; q < frames; q++) app.run("simTime += DT; model.step()");
        return app.run("({ dz: terrain.dz ? Array.from(terrain.dz) : null, st: Object.assign({}, bedStats), scale: terrainSpeedScale() })"); };
      const dzAt = (r, i, j) => r.dz[(i - 1) + NX * (j - 1)];
      // the formula: nothing under the critical Shields number, and above it the textbook value
      const qb = app.run("[bedloadMPM(0.2, 2, 0.03, 0.0005), bedloadMPM(1, 4, 0.03, 0.0005), bedloadMPM(1, 4, 0.03, 0.02)]");
      const theta = 0.03 * 0.03 * 1 / (1.65 * 0.0005 * Math.cbrt(4)), want = 8 * Math.pow(theta - 0.047, 1.5) * Math.sqrt(1.65 * 9.81 * Math.pow(0.0005, 3));
      check(qb[0] === 0 && Math.abs(qb[1] / want - 1) < 1e-9 && qb[2] === 0, "bed: bedload is Meyer-Peter and Mueller's, and nothing moves under the critical shear",
        `0.2 m/s in 2 m of water carries ${qb[0]}; 1 m/s in 4 m carries ${qb[1].toExponential(3)} m2/s of 0.5 mm sand (${want.toExponential(3)} by the formula) and ${qb[2]} of 20 mm gravel`);

      // a level bed in uniform flow is in balance: 450 m3/s through 225 m by 2 m is 1 m/s everywhere, and the bed holds
      const level = bed(() => -2, { discharge: 450 }, 300);
      const lv = level.dz.reduce((p, q) => Math.max(p, Math.abs(q)), 0);
      check(lv < 2e-3 && level.st.in > 0 && Math.abs(level.st.in / level.st.out - 1) < 0.01, "bed: a level bed under uniform flow holds, as much sand leaving as coming in",
        `largest change ${(lv * 1000).toFixed(2)} mm after ${(level.st.time / 3600).toFixed(1)} h of the bed's time; sand in ${level.st.in.toFixed(2)} m3, out ${level.st.out.toFixed(2)} m3`);

      // a hump across the channel, 1 m high in 3 m of water: the flow speeds up over it, takes sand off its crest
      // and upstream face and lays it down in its lee, so the hump moves downstream. Sand is conserved.
      const hump = bed((i) => -3 + Math.exp(-Math.pow((i - 60) / 8, 2)), { discharge: 500 }, 500);
      const prof = (r) => { const a = []; for (let i = 1; i <= NX; i++) a.push(-3 + Math.exp(-Math.pow((i - 60) / 8, 2)) + dzAt(r, i, 45)); return a; };
      const cen = (a) => { let s = 0, m = 0; a.forEach((z, k) => { const w = Math.max(0, z + 3); s += w * (k + 1); m += w; }); return s / m; };
      const h1 = prof(hump), moved = cen(h1) - 60, vol = hump.dz.reduce((p, q) => p + q, 0) * 2.5 * 2.5 * 0.6;
      check(dzAt(hump, 56, 45) < -0.01 && dzAt(hump, 70, 45) > 0.01 && moved > 0.5 && Math.abs(vol - (hump.st.in - hump.st.out)) < 0.02 * hump.st.eroded && hump.st.eroded > 1,
        "bed: a hump is cut on its upstream face and built in its lee, so it moves downstream, and no sand is made or lost",
        `after ${(hump.st.time / 3600).toFixed(1)} h: ${(dzAt(hump, 56, 45) * 100).toFixed(1)} cm on the upstream face, ${(dzAt(hump, 70, 45) * 100).toFixed(1)} cm in the lee, the hump ${(moved * 2.5).toFixed(1)} m downstream; bed volume changed ${vol.toFixed(2)} m3, sand in less out ${(hump.st.in - hump.st.out).toFixed(2)} m3, ${hump.st.eroded.toFixed(0)} m3 moved`);

      // a narrowing: banks close the channel to a third of its width. The water runs three times as fast there and scours.
      const gap = bed((i, j) => (i > 70 && i <= 90 && (j <= 30 || j > 60)) ? 1 : -2, { discharge: 150 }, 500);
      const inGap = dzAt(gap, 80, 45), wide = dzAt(gap, 20, 45), below = Math.max(...[100, 105, 110, 115, 120].map(i => dzAt(gap, i, 45)));
      check(inGap < -0.05 && Math.abs(wide) < 0.2 * Math.abs(inGap) && below > 0.01, "bed: where banks narrow the channel the faster water scours, and the sand settles where it widens again",
        `after ${(gap.st.time / 3600).toFixed(1)} h: ${(inGap * 100).toFixed(0)} cm in the narrows, ${(wide * 100).toFixed(1)} cm upstream of it, +${(below * 100).toFixed(0)} cm below it`);

      // hard ground (stage 3, step 3b): the same narrows with its bed marked hard. The rock is not cut, the scour
      // moves to the sand below it, and the books still balance.
      {
        const hardMask = (fn) => { const h = new Uint8Array(NX * NY); for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) h[i + NX * j] = fn(i + 1, j + 1) ? 1 : 0; return h; };
        const rock = bed((i, j) => (i > 70 && i <= 90 && (j <= 30 || j > 60)) ? 1 : -2, { discharge: 150, hard: hardMask((i) => i > 66 && i <= 94) }, 500);
        let lowHard = 0, lowSand = 0; for (let j = 31; j <= 60; j++) for (let i = 1; i <= NX; i++) { const v = dzAt(rock, i, j); if (i > 66 && i <= 94) lowHard = Math.min(lowHard, v); else lowSand = Math.min(lowSand, v); }
        const volR = rock.dz.reduce((p, q) => p + q, 0) * 2.5 * 2.5 * 0.6;
        check(inGap < -0.05 && lowHard > -1e-6 && lowSand < -0.02 && Math.abs(volR - (rock.st.in - rock.st.out)) < 0.02 * Math.max(1, rock.st.eroded),
          "hard ground: the water does not cut it, the scour goes to the sand beside it, and no sand is made or lost",
          `the narrows cut ${(-inGap * 100).toFixed(0)} cm in sand and ${(-lowHard * 1000).toFixed(2)} mm in rock; the sand outside the rock is cut ${(-lowSand * 100).toFixed(0)} cm; bed volume changed ${volR.toFixed(2)} m3, sand in less out ${(rock.st.in - rock.st.out).toFixed(2)} m3`);
        // sand crosses a band of rock in a level channel: a thin sheet lies on it and the bed below is fed
        const band = bed(() => -2, { discharge: 450, hard: hardMask((i) => i > 60 && i <= 100) }, 900);
        let onMin = Infinity, onMax = -Infinity; for (let i = 61; i <= 100; i++) { const v = dzAt(band, i, 45); onMin = Math.min(onMin, v); onMax = Math.max(onMax, v); }
        const volB = band.dz.reduce((p, q) => p + q, 0) * 2.5 * 2.5 * 0.6, fed = dzAt(band, 130, 45);
        check(onMin > -1e-6 && onMax > 0.002 && onMax < 0.08 && Math.abs(volB - (band.st.in - band.st.out)) < 0.02 * Math.max(1, band.st.in) && band.st.out > 0.5 * band.st.in && Math.abs(fed) < 0.1,
          "hard ground: sand from upstream crosses a band of rock as a thin sheet and goes on downstream",
          `after ${(band.st.time / 3600).toFixed(1)} h the sheet on the rock is ${(onMin * 1000).toFixed(1)} to ${(onMax * 1000).toFixed(1)} mm thick; sand in ${band.st.in.toFixed(2)} m3, out ${band.st.out.toFixed(2)} m3; the bed 75 m below the rock changed ${(fed * 100).toFixed(1)} cm`);
        // a hard bank does not slide into the scour beside it
        const slid = app.run(`(() => { const z = new Float32Array(NX * NY).fill(-2); setTerrain({ z, cell: 2.5, level: 0, erosion: true }); const T = terrain; T.dz = new Float32Array(NX * NY);
          const q0 = 79 + NX * 44; T.dz[q0] = -3; const h = new Uint8Array(NX * NY); h[q0 - 1] = 1; h[q0 - NX] = 1; terrainHardSet(h); for (let q = 0; q < 200; q++) terrainSlump();
          return [T.dz[q0 - 1], T.dz[q0 - NX], T.dz[q0 + 1], T.dz[q0 + NX]]; })()`);
        check(slid[0] === 0 && slid[1] === 0 && slid[2] < -0.1 && slid[3] < -0.1, "hard ground: beside a hole the sand slides in and the rock stands",
          `the rock cells moved ${slid[0]} and ${slid[1]} m, the sand cells ${slid[2].toFixed(2)} and ${slid[3].toFixed(2)} m`);
      }

      // shallow margins: a channel 3 m deep between shelves under 30 cm of water, the river let in at one speed across
      // all of it, so the shelves' water arrives faster than they can keep it and drops its sand. The shelves build
      // up, but never out of the water: sand a cell has no room for goes on downstream, the section the river
      // comes in through stays as wide as it was, and the books still balance.
      app.run("mac.evenInflow = true");
      const shelf = bed((i, j) => (j > 30 && j <= 60) ? -3 : -0.3, { discharge: 200 }, 600);
      app.run("mac.evenInflow = false");
      const sh = app.run("(() => { let top = -Infinity, dry = 0; for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) { const g = terrainGround(i, j); if (g > top) top = g; dry += solid[IX(i, j)]; } return [top, dry, mac.bIn.length, terrainStats().maxSpeed]; })()");
      const shVol = shelf.dz.reduce((p, q) => p + q, 0) * 2.5 * 2.5 * 0.6, built = shelf.dz.reduce((p, q) => Math.max(p, q), 0);
      check(built > 0.05 && sh[0] <= -0.14 && sh[1] === 0 && sh[2] === NY && sh[3] < 5 && Math.abs(shVol - (shelf.st.in - shelf.st.out)) < 0.02 * shelf.st.eroded,
        "bed: sand does not fill shallow water to the surface, so the river is never squeezed out of its margins, and the sand it could not drop is still accounted for",
        `the shelves built up ${(built * 100).toFixed(0)} cm, to ${(-sh[0] * 100).toFixed(0)} cm under the water at the least; ${sh[1]} cells dry, ${sh[2]} of ${NY} inflow faces open, fastest water ${sh[3].toFixed(2)} m/s; bed volume ${shVol.toFixed(1)} m3 against sand in less out ${(shelf.st.in - shelf.st.out).toFixed(1)} m3`);

      // slumping: a pit 3 m deep and one cell wide cut in a level bed under still water relaxes to the angle of repose (32 degrees), with its volume kept
      app.run("setTerrain({ z: new Float32Array(NX * NY).fill(-2), cell: 2.5, level: 0, erosion: true }); terrain.dz = new Float32Array(NX * NY); terrain.dz[79 + NX * 44] = -3; for (let q = 0; q < 200; q++) terrainSlump()");
      const pit = app.run("(() => { let steep = 0, sum = 0; const d = terrain.dz; for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) { sum += d[i + NX * j]; if (i + 1 < NX) steep = Math.max(steep, Math.abs(d[i + NX * j] - d[i + 1 + NX * j]) / 2.5); if (j + 1 < NY) steep = Math.max(steep, Math.abs(d[i + NX * j] - d[i + NX * (j + 1)]) / 2.5); } return [steep, sum, d[79 + NX * 44]]; })()");
      // and a bank that came in steep stands until the bed deepens beside it
      app.run("(() => { const z = new Float32Array(NX * NY).fill(-2); for (let j = 0; j < 20; j++) for (let i = 0; i < NX; i++) z[i + NX * j] = 2; setTerrain({ z, cell: 2.5, level: 0, erosion: true }); terrain.dz = new Float32Array(NX * NY); for (let q = 0; q < 50; q++) terrainSlump(); })()");
      const stood = app.run("terrain.dz.reduce((p, q) => Math.max(p, Math.abs(q)), 0)");
      app.run("for (let i = 0; i < NX; i++) terrain.dz[i + NX * 20] = -2; for (let q = 0; q < 100; q++) terrainSlump()");
      const fell = app.run("[terrain.dz[80 + NX * 19], terrain.dz[80 + NX * 20]]");
      check(Math.abs(pit[0] - Math.tan(32 * Math.PI / 180)) < 0.02 && Math.abs(pit[1] + 3) < 1e-3 && pit[2] > -3 && stood === 0 && fell[0] < -0.2 && fell[1] > -2,
        "bed: ground steeper than the angle of repose slumps to it and keeps its volume; a bank drawn steep stands until the bed is cut away beside it, then falls in",
        `the pit: steepest slope ${pit[0].toFixed(3)} (tan 32 degrees is 0.625), volume ${pit[1].toFixed(3)} m per cell (-3 cut); a 4 m bank left alone moved ${stood} m; with the bed beside it cut 2 m deeper the bank's edge dropped ${(-fell[0]).toFixed(2)} m`);

      // with no discharge there are no real speeds and the bed does not move; with erosion off there is no bed layer at all
      const noQ = bed((i) => -3 + Math.exp(-Math.pow((i - 60) / 8, 2)), { discharge: 0 }, 60), off = bed(() => -2, { discharge: 450, erosion: false }, 20);
      const grainsStill = app.run("(() => { setTerrain({ z: new Float32Array(NX * NY).fill(-2), cell: 2.5, level: 0, erosion: true, discharge: 10 }); const a = [model.rules.settleProb, model.rules.erosionProb]; terrain.erosion = false; return a.concat([model.rules.settleProb > 0]); })()");
      check(noQ.dz === null && off.dz === null && grainsStill[0] === 0 && grainsStill[1] === 0 && grainsStill[2] === true,
        "bed: without a discharge, or with erosion off, the bed does not move; while it moves the grains only show the flow",
        `no discharge: bed layer ${noQ.dz === null ? "none" : "made"}; erosion off: ${off.dz === null ? "none" : "made"}; the grains' settle and lift chances while the bed moves: ${grainsStill[0]}, ${grainsStill[1]}`);
      app.run("setTerrain(null); buildSolidMask(); rebuildDepthGrid()");
    }

    // 10. the page's side: a mesh is placed, run on, saved with the scene, put back, and removed
    {
      globalThis.SURFACE = require('../surface.js');
      // level ground at 0 m, 600 m by 400 m, with a channel 100 m wide and 3 m deep along it and a creek 2 m wide and 2 m deep across it
      const L = [], f = (x, y) => (Math.abs(y - 200) < 50 ? -3 : (Math.abs(x - 300) < 1 ? -2 : 0));
      const xs = [0, 299, 299.001, 300.999, 301, 600], ys = [0, 150, 150.001, 249.999, 250, 400];
      for (const y of ys) for (const x of xs) L.push(`v ${x} ${y} ${f(x, y)}`);
      const id = (a, b) => 1 + a + xs.length * b;
      for (let b = 0; b + 1 < ys.length; b++) for (let a = 0; a + 1 < xs.length; a++) L.push(`f ${id(a, b)} ${id(a + 1, b)} ${id(a + 1, b + 1)} ${id(a, b + 1)}`);
      globalThis.__mesh = globalThis.SURFACE.parseOBJ('o terrain\n' + L.join('\n'));
      app.run("obstacles = [{ type: 'circle', x: 300, y: 300, w: 40, h: 40, size: 40, rotation: 0, clips: [{ start: 0, dur: Infinity }] }]");   // an object from the scene before
      const used = app.run("surfUse(globalThis.__mesh, 'test.obj')");
      const placed = app.run("[surfUI.placing, paused, surfUI.win.length, surfUI.win.width]");
      // the window: 400 m long on the channel, the water 1 m under the ground
      app.run("surfUI.win = { cx: 300, cy: 200, length: 400, width: 225, rotation: 0 }; surfUI.level = -1; surfUI.discharge = 100; surfApply()");
      const T1 = app.run("({ on: !!terrain, cell: terrain.cell, render: typeof model.renderBed, placing: surfUI.placing, mid: terrain.z[80 + NX * 45], bank: terrain.z[40 + NX * 5], creek: terrain.z[79 + NX * 5], dryBank: solid[IX(41, 6)], wetMid: solid[IX(81, 46)] })");
      const cleared = app.run("obstacles.length");
      const shape = app.run("[width / height, (NX + 2) / (NY + 2), cellW / cellH]");
      for (let q = 0; q < 200; q++) app.run("simTime += DT; model.step()");
      const st = app.run("terrainStats()");
      // placing the window again keeps what has been put on the site; the 3D view and the readouts show the terrain
      app.run("obstacles = [{ type: 'circle', x: 300, y: 300, w: 40, h: 40, size: 40, rotation: 0, top: -0.5, clips: [{ start: 0, dur: Infinity }] }]; surfApply()");
      const keptObs = app.run("obstacles.length");
      const shownZ = app.run("[shownBedZ(81.5 * cellW, 46.5 * cellH), shownBedZ(41.5 * cellW, 6.5 * cellH), zShown(shownBedZ(81.5 * cellW, 46.5 * cellH)), bedZ(81.5 * cellW, 46.5 * cellH)]");
      app.run("obstacles = []; solidMaskDirty = true; buildSolidMask()");
      check(Math.abs(shape[0] - shape[1]) < 0.01 && Math.abs(shape[2] - 1) < 0.01, "surface: on a terrain the canvas takes the grid's proportions, so the site is not drawn stretched",
        `canvas ${shape[0].toFixed(3)} wide for 1 high, the grid ${shape[1].toFixed(3)}; a cell is ${shape[2].toFixed(3)} times as wide as tall on the screen`);
      check(cleared === 0 && keptObs === 1 && Math.abs(shownZ[2] + 3) < 0.01 && Math.abs(shownZ[1]) < 1 && Math.abs(shownZ[3]) < 1e-6,
        "surface: a new site clears the old scene's objects, moving the window keeps the site's, and the 3D view and readouts show the terrain's own heights",
        `objects after the first run ${cleared}, after running again ${keptObs}; shown height in the channel ${shownZ[2].toFixed(2)} m, on the bank ${(shownZ[1] / 320).toFixed(2)} m; the grains' bed there ${shownZ[3]}`);
      // moving a pointer in the placing view: the window follows a drag inside it, and the turn handle turns it
      app.run("surfPlace(true)");
      const drag = app.run(`(() => { const w = surfUI.win, a = surfToCanvas(w.cx, w.cy), b = surfToCanvas(w.cx + 50, w.cy - 30);
        model.pointer('press', a[0], a[1]); model.pointer('drag', b[0], b[1]); const moved = [w.cx, w.cy];
        const h = surfCorners(w).turn, c = surfToCanvas(h[0], h[1]), d = surfToCanvas(w.cx, w.cy + 100);
        model.pointer('press', c[0], c[1]); model.pointer('drag', d[0], d[1]); return [moved[0], moved[1], w.rotation]; })()`);
      app.run("surfUI.win = { cx: 300, cy: 200, length: 400, width: 225, rotation: 0 }; surfPlace(false)");
      // saved with the scene, and put back without the mesh
      const saved = JSON.stringify(app.run("captureScene()"));
      const z0 = app.run("Array.from(terrain.z)");
      app.run("surfRemove()");
      const gone = app.run("[!!terrain, typeof model.renderBed, (() => { let n = 0; for (const x of solid) n += x; return n; })()]");
      globalThis.__sc = JSON.parse(saved); app.run("applySavedScene(globalThis.__sc)");
      const back = app.run("({ on: !!terrain, cell: terrain && terrain.cell, level: terrain && terrain.level, q: terrain && terrain.discharge, mesh: !!surfUI.mesh, render: typeof model.renderBed })");
      const z1 = app.run("Array.from(terrain.z)"); let dz = 0; for (let q = 0; q < z0.length; q++) dz = Math.max(dz, Math.abs(z0[q] - z1[q]));
      app.run("surfRemove()");
      check(used === true && placed[0] === true && placed[1] === true && Math.abs(placed[2] - 600) < 1e-6
            && T1.on && Math.abs(T1.cell - 2.5) < 1e-9 && T1.render === "function" && T1.placing === false && Math.abs(T1.mid + 3) < 1e-6 && Math.abs(T1.bank) < 1e-6 && T1.dryBank === 1 && T1.wetMid === 0
            && Math.abs(st.inflowWidth - 100) < 1e-6 && Math.abs(st.inflowSpeed - 0.5) < 1e-6,
        "surface: a mesh is shown for placing, and run on: the window's ground becomes the terrain and the river reads in m/s",
        `placing ${placed[0]}, paused ${placed[1]}, first window ${placed[2].toFixed(0)} m; cells ${T1.cell} m, channel bed ${T1.mid.toFixed(2)} m, bank ${T1.bank.toFixed(2)} m (dry ${T1.dryBank === 1}); 100 m3/s through ${st.inflowWidth.toFixed(0)} m of 2 m water at ${st.inflowSpeed.toFixed(2)} m/s`);
      // the creek (299 to 301 m) lies across two cells; this one (297.5 to 300 m) has it under one of its three sample columns
      check(Math.abs(T1.creek + 2 / 3) < 0.01, "surface: a creek narrower than a cell lowers its cell's ground by its share, rather than vanishing or taking the whole cell",
        `a 2 m creek, 2 m deep, under a third of a 2.5 m cell: the cell's ground is ${T1.creek.toFixed(2)} m (bank 0, creek bed -2, a third of it -0.67)`);
      check(Math.abs(drag[0] - 350) < 0.5 && Math.abs(drag[1] - 170) < 0.5 && Math.abs(drag[2] - Math.PI / 2) < 0.01, "surface: the window follows a drag inside it, and its handle turns it",
        `dragged to (${drag[0].toFixed(1)}, ${drag[1].toFixed(1)}), turned to ${(drag[2] * 180 / Math.PI).toFixed(1)} degrees`);
      check(gone[0] === false && gone[1] === "undefined" && gone[2] === 0 && back.on && Math.abs(back.cell - 2.5) < 1e-9 && back.level === -1 && back.q === 100 && back.mesh === false && back.render === "function" && dz < 0.0006,
        "surface: the terrain is saved with the scene and put back from it without the file; removing it restores the plain river",
        `removed: terrain ${gone[0]}, ${gone[2]} solid cells; restored: cells ${back.cell} m, level ${back.level} m, ${back.q} m3/s, heights within ${(dz * 1000).toFixed(2)} mm`);
    }

    // 12. openings on the page: a model that marks them (an inflow curve on its west side, a tributary of 30 m3/s on
    //     its north side, no outflow marked), the list following the window, an edit by hand, the scene
    {
      const S2 = require('../surface.js'); globalThis.SURFACE = S2;
      const L = ['o terrain', 'v 0 0 -2', 'v 400 0 -2', 'v 400 225 -2', 'v 0 225 -2', 'f 1 2 3 4',
        'o inflow_60', 'v 0.5 200 0', 'v 0.5 25 0', 'l -2 -1', 'o inflow_trib 30', 'v 150 224.5 0', 'v 200 224.5 0', 'l -2 -1'];
      globalThis.__mesh = S2.parseOBJ(L.join('\n'));
      app.run("surfUse(globalThis.__mesh, 'marked.obj')");
      const first = app.run("JSON.stringify(surfUI.openings)");
      app.run("surfUI.level = 0; surfApply()");
      for (let q = 0; q < 600; q++) app.run("simTime += DT; model.step()");
      const st = app.run("terrainStats()"), o1 = JSON.parse(first);
      // the window moved 10 m east: the tributary's stretch is the same ground, so 10 m less far along the edge
      app.run("surfPlace(true); surfUI.win = { cx: 210, cy: 112.5, length: 400, width: 225, rotation: 0 }; surfMarked()");
      const moved = JSON.parse(app.run("JSON.stringify(surfUI.openings)"));
      // by hand: the tributary's discharge changed, then the window moved again: the list stays the user's
      app.run("surfEditOpening(1, 'q', '45'); surfUI.win.cx = 230; surfMarked()");
      const hand = JSON.parse(app.run("JSON.stringify({ o: surfUI.openings, by: surfUI.byHand })"));
      app.run("surfUI.win = { cx: 200, cy: 112.5, length: 400, width: 225, rotation: 0 }; surfUI.openings = null; surfUI.byHand = false; surfApply()");
      const saved = JSON.stringify(app.run("captureScene()")); app.run("surfRemove()");
      globalThis.__sc = JSON.parse(saved); app.run("applySavedScene(globalThis.__sc)");
      const back = JSON.parse(app.run("JSON.stringify({ o: terrain.openings, by: surfUI.byHand })"));
      app.run("surfRemove()");
      const W1 = o1.find(o => o.edge === 'W'), N1 = o1.find(o => o.edge === 'N'), E1 = o1.find(o => o.edge === 'E'), Nm = moved.find(o => o.edge === 'N');
      check(o1.length === 3 && W1.kind === 'in' && Math.abs(W1.a - 25) < 1e-6 && Math.abs(W1.b - 200) < 1e-6 && W1.q === 60 && N1.q === 30 && Math.abs(N1.a - 150) < 1e-6 && E1.kind === 'out'
            && Math.abs(st.discharge - 90) < 1e-6 && Math.abs(st.openings[0] - 60) < 0.6 && Math.abs(st.openings[1] - 30) < 0.3,
        "surface: a model's inflow and outflow layers set the openings, a missing way out is the right edge, and the river runs with their discharges",
        `${o1.map(o => `${o.kind} ${o.edge} ${o.a == null ? "whole" : o.a.toFixed(0) + ".." + o.b.toFixed(0)}${o.q ? " " + o.q + " m3/s" : ""}`).join("; ")}; running: ${st.openings.map(x => x.toFixed(1)).join(", ")} m3/s`);
      check(Nm && Math.abs(Nm.a - 140) < 1e-6 && Math.abs(Nm.b - 190) < 1e-6 && moved.find(o => o.edge === 'W') && hand.by === true && hand.o[1].q === 45 && Math.abs(hand.o[1].a - 140) < 1e-6
            && back.by === true && back.o.length === 3 && back.o[0].q === 60,
        "surface: the marked openings follow the window until one is edited by hand, and are saved with the scene",
        `window moved 10 m: tributary ${Nm ? Nm.a.toFixed(0) + ".." + Nm.b.toFixed(0) : "lost"} m along the top; by hand ${hand.o[1].q} m3/s kept after another move; restored ${back.o.length} openings`);
    }

    // 14. erosion on the page: switched on in the surface panel, the cut and built ground saved with the scene and put back, reset
    {
      const S2 = require('../surface.js'); globalThis.SURFACE = S2;
      const L = ['o terrain'], hm = (x) => -3 + Math.exp(-Math.pow((x - 150) / 20, 2));
      for (let a = 0; a <= 40; a++) { L.push(`v ${a * 10} 0 ${hm(a * 10)}`); L.push(`v ${a * 10} 225 ${hm(a * 10)}`); }
      for (let a = 0; a < 40; a++) L.push(`f ${2 * a + 1} ${2 * a + 3} ${2 * a + 4} ${2 * a + 2}`);
      globalThis.__mesh = S2.parseOBJ(L.join('\n'));
      app.run("surfUse(globalThis.__mesh, 'hump.obj'); surfUI.level = 0; surfUI.discharge = 500; surfUI.erosion = true; surfUI.grain = 0.5; surfUI.morfac = 200; surfApply()");
      for (let q = 0; q < 300; q++) app.run("simTime += DT; model.step()");
      const run = app.run("({ on: terrain.erosion, grain: terrain.grain, has: !!terrain.dz, min: Math.min(...terrain.dz), max: Math.max(...terrain.dz), shown: zShown(shownBedZ(61.5 * cellW, 46.5 * cellH)), z0: terrain.z[60 + NX * 45], dz: terrain.dz[60 + NX * 45], time: bedStats.time })");
      const saved = JSON.stringify(app.run("captureScene()")), hasExp = app.run("typeof exportCaseState === 'function'");
      // the export is the river page's own (site.js); a site without it (the bridge) skips that part
      const exp = hasExp ? app.run("exportCaseState()") : null;
      const expZ = exp ? exp.terrain.z[60 + NX * 45] / 1000 : NaN, expHasDz = exp ? exp.terrain.dz : null;
      app.run("surfRemove()"); globalThis.__sc = JSON.parse(saved); app.run("applySavedScene(globalThis.__sc)");
      const back = app.run("({ on: terrain.erosion, dz: terrain.dz ? terrain.dz[60 + NX * 45] : null, morfac: terrain.morfac, ui: surfUI.erosion })");
      app.run("terrainBedReset()"); const reset = app.run("terrain.dz === null");
      app.run("surfRemove()");
      check(run.on && Math.abs(run.grain - 0.0005) < 1e-12 && run.has && run.min < -0.05 && run.max > 0.02 && Math.abs(run.shown - (run.z0 + run.dz)) < 0.02
            && (!hasExp || Math.abs(expZ - (run.z0 + run.dz)) < 0.002) && expHasDz === null
            && back.on && back.ui && Math.abs(back.dz - run.dz) < 0.02 && back.morfac === 200 && reset,      // restoring runs one step, which moves the bed on by up to a centimetre
        "surface: erosion switched on in the panel moves the bed; the 3D view, the export and the saved scene carry the ground as it has become, and reset puts it back",
        `after ${(run.time / 3600).toFixed(1)} h of the bed's time: cut ${(-run.min).toFixed(2)} m, built ${run.max.toFixed(2)} m; on the hump's face the ground went from ${run.z0.toFixed(2)} to ${(run.z0 + run.dz).toFixed(2)} m, shown ${run.shown.toFixed(2)}, exported ${expZ.toFixed(2)}, restored change ${back.dz.toFixed(3)} m`);
    }

    // 15. what stands on the ground (stage 5): a level bed 3 m under the water with a pier (10 m by 20 m, standing 1.5 m
    //     above the water) and a sill right across the channel downstream of it (its crest 1 m under the water)
    {
      const S2 = require('../surface.js'); globalThis.SURFACE = S2;
      const box = (name, x0, x1, y0, y1, z0, z1) => `o ${name}\n` + [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]].map(p => 'v ' + p.join(' ')).join('\n') + '\nf -8 -7 -6 -5\nf -4 -3 -2 -1\nf -8 -7 -3 -4\nf -6 -5 -1 -2';
      globalThis.__mesh = S2.parseOBJ(['o riverbed', 'v 0 0 -3', 'v 400 0 -3', 'v 400 225 -3', 'v 0 225 -3', 'f 1 2 3 4', box('pier', 100, 110, 100, 120, -3, 1.5), box('sill', 250, 260, 0, 225, -3, -1)].join('\n'));
      app.run("obstacles = [{ type: 'circle', x: 300, y: 300, w: 40, h: 40, size: 40, rotation: 0, clips: [{ start: 0, dur: Infinity }] }]; surfUse(globalThis.__mesh, 'pier.obj'); surfUI.level = 0; surfUI.discharge = 400; surfApply()");
      for (let q = 0; q < 300; q++) app.run("simTime += DT; model.step()");
      const obs = app.run("obstacles.map(o => ({ type: o.type, name: o.name, top: o.top, x: o.x / cellW, y: o.y / cellH, w: (Math.max(...o.points.map(p => p.x)) - Math.min(...o.points.map(p => p.x))) / cellW, h: (Math.max(...o.points.map(p => p.y)) - Math.min(...o.points.map(p => p.y))) / cellH, from: !!o.fromModel }))");
      const pier = obs.find(o => o.name === 'pier') || {}, sill = obs.find(o => o.name === 'sill') || {};
      // the pier's centre is 105 m from the west edge and 115 m from the north (225 - 110): cells 43 and 47 (one cell of ring, 2.5 m cells)
      const flow = app.run("({ inPier: solid[IX(43, 47)], bed: terrain.z[42 + NX * 46], beside: Math.abs(u[IX(43, 38)]), up: u[IX(20, 45)], overSill: u[IX(103, 20)], deepSill: depthGrid[IX(103, 20)] * terrain.dref, sillSolid: solid[IX(103, 20)] })");
      check(obs.length === 2 && pier.type === 'poly' && pier.from && Math.abs(pier.top - 1.5) < 1e-9 && Math.abs(pier.x - 43) < 0.01 && Math.abs(pier.y - 47) < 0.01 && Math.abs(pier.w - 4) < 0.01 && Math.abs(pier.h - 8) < 0.01
            && Math.abs(sill.top + 1) < 1e-9 && Math.abs(sill.h - 90) < 0.01,
        "structures: what stands on the model's ground comes in as objects, each at its place, with its outline and its top above or below the water",
        obs.map(o => `${o.name}: at cell ${o.x.toFixed(1)}, ${o.y.toFixed(1)}, ${(o.w * 2.5).toFixed(0)} by ${(o.h * 2.5).toFixed(0)} m, top ${o.top} m from the water`).join("; ") + " (the scene's earlier object cleared)");
      check(flow.inPier === 1 && Math.abs(flow.bed + 3) < 1e-6 && flow.beside > flow.up * 1.02 && flow.sillSolid === 0 && Math.abs(flow.deepSill - 1) < 0.05 && flow.overSill > 2.5 * flow.up,
        "structures: the river goes round the one that stands out of the water and over the one under it, and the ground beneath them is the ground's own",
        `the pier's cell is solid, the bed under it ${flow.bed.toFixed(2)} m; speed ${flow.up.toFixed(2)} upstream, ${flow.beside.toFixed(2)} beside the pier, ${flow.overSill.toFixed(2)} over the sill in ${flow.deepSill.toFixed(2)} m of water`);
      // moved by hand, it stays where it was put while the river runs; running on the window again puts the model's back
      app.run("(() => { const o = obstacles.find(q => q.name === 'pier'); o.x += 20 * cellW; solidMaskDirty = true; buildSolidMask(); obstacles.push({ type: 'circle', x: 60 * cellW, y: 20 * cellH, w: 30, h: 30, size: 30, rotation: 0, top: 0.5, clips: [{ start: 0, dur: Infinity }] }); })()");
      for (let q = 0; q < 20; q++) app.run("simTime += DT; model.step()");
      const movedTo = app.run("[solid[IX(63, 47)], solid[IX(43, 47)], obstacles.length]");
      app.run("surfApply()");
      const again = app.run("[obstacles.find(q => q.name === 'pier').x / cellW, obstacles.length, obstacles.filter(q => !q.fromModel).length]");
      app.run("surfRemove(); obstacles = []; solidMaskDirty = true; buildSolidMask()");
      check(movedTo[0] === 1 && movedTo[1] === 0 && movedTo[2] === 3 && Math.abs(again[0] - 43) < 0.01 && again[1] === 3 && again[2] === 1,
        "structures: an imported structure moves like any object; running on the window again puts the model's back and keeps what was drawn by hand",
        `moved 50 m downstream: solid there ${movedTo[0]}, where it was ${movedTo[1]}; after running again the pier is at cell ${again[0].toFixed(1)}, ${again[1]} objects, ${again[2]} drawn by hand`);
    }

    // 16. the flow grid is a setting (roadmap step 1a, 2026-12-11): twice the cells each way is the same river.
    //     Speeds are in cells of the first grid on every grid, so a speed, a discharge and a grain's pace on the
    //     screen do not depend on the grid.
    {
      const run = (n) => { for (let q = 0; q < n; q++) app.run("simTime += DT; model.step()"); };
      const read = () => app.run(`(() => { let s = 0, n = 0, bad = 0;
        for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) { const c = IX(i, j); if (!isFinite(u[c]) || !isFinite(v[c])) bad++; if (!solid[c]) { s += Math.hypot(u[c], v[c]); n++; } }
        const col = Math.round(NX / 2); let q = 0; for (let j = 1; j <= NY; j++) { const c = IX(col, j); if (!solid[c]) q += u[c] * (depthGrid ? depthGrid[c] : 1); }
        const g = getVelocityAt(width / 2, height / 2);
        return { nx: NX, ny: NY, size: u.length, k: GRID_K, mean: s / n, q: q / GRID_K, bad, px: g.vx, cw: cellW }; })()`);
      app.run("obstacles = []; friction = 0; fricDirty = true; inflowVel = 2.5; depoGrid.fill(0); solidMaskDirty = true; buildSolidMask(); restartFlow(false)");
      run(300); const g1 = read();
      const set2 = app.run("setFlowGrid(2)"); run(300); const g2 = read();
      check(set2 === true && g2.nx === 322 && g2.ny === 182 && g2.size === 324 * 184 && g2.k === 2 && g2.bad === 0 && Math.abs(g2.cw * 2 - g1.cw) < 1e-9
            && Math.abs(g2.mean / g1.mean - 1) < 0.02 && Math.abs(g2.q / g1.q - 1) < 0.02 && Math.abs(g2.px / g1.px - 1) < 0.05,
        "grid: twice the cells each way carries the same river: the same speeds, the same discharge, the grains at the same pace on the screen",
        `${g1.nx} by ${g1.ny}: mean speed ${g1.mean.toFixed(3)}, discharge ${g1.q.toFixed(1)}, ${g1.px.toFixed(2)} px a unit of time mid-channel; ${g2.nx} by ${g2.ny}: ${g2.mean.toFixed(3)}, ${g2.q.toFixed(1)}, ${g2.px.toFixed(2)}`);

      // the change itself keeps the river: the flow is there in the first frame on the new grid, and the grains and the
      // settled sand stay (it started again from rest, with new grains, which a person saw as an abrupt restart)
      app.run("setFlowGrid(1)"); run(300); const k1 = read();
      const kept0 = JSON.parse(app.run("JSON.stringify({ grains: particles.length, first: [particles[0].x, particles[0].y], sand: (() => { addDeposit(width / 2, height / 2, 20); let s = 0; for (const z of depoGrid) s += z; return s; })() })"));
      app.run("setFlowGrid(2)"); const k2 = read();
      const kept1 = JSON.parse(app.run("JSON.stringify({ grains: particles.length, first: [particles[0].x, particles[0].y], sand: (() => { let s = 0; for (const z of depoGrid) s += z; return s; })() })"));
      run(60); const k3 = read(); app.run("depoGrid.fill(0)");
      check(k2.k === 2 && k2.bad === 0 && Math.abs(k2.mean / k1.mean - 1) < 0.02 && k3.bad === 0 && Math.abs(k3.mean / k1.mean - 1) < 0.03 && Math.abs(k3.q / k1.q - 1) < 0.03
            && kept1.grains === kept0.grains && kept1.first[0] === kept0.first[0] && kept1.first[1] === kept0.first[1] && kept0.sand > 0 && kept1.sand === kept0.sand,
        "grid: a change of grid keeps the flow, the grains and the settled sand",
        `mean speed ${k1.mean.toFixed(3)} before, ${k2.mean.toFixed(3)} in the first frame after, ${k3.mean.toFixed(3)} sixty frames on; ${kept1.grains} grains and the sand as they were`);

      // a site goes with the grid: a channel 3 m deep between banks, 100 m3/s
      app.run("setFlowGrid(1)");
      globalThis.__gz = new Float32Array(160 * 90); for (let j = 0; j < 90; j++) for (let i = 0; i < 160; i++) globalThis.__gz[i + 160 * j] = (j < 20 || j >= 70) ? 2 : -3;
      app.run("surfUI.mesh = null; surfUI.level = 0; surfUI.levelUp = null; surfUI.discharge = 100; surfUI.inflow = null; surfUI.openings = null; surfUI.erosion = false; surfStart(globalThis.__gz, 2.5)");
      run(200); const s1 = app.run("(() => { const t = terrainStats(); return { cell: terrain.cell, n: terrain.z.length, wet: t.wetShare, q: t.discharge, mean: t.meanSpeed }; })()");
      app.run("setFlowGrid(2)"); run(200);
      const s2 = app.run("(() => { const t = terrainStats(); return { cell: terrain.cell, n: terrain.z.length, wet: t.wetShare, q: t.discharge, mean: t.meanSpeed, bank: terrain.z[5 + NX * 10], bed: terrain.z[5 + NX * 91] }; })()");
      const saved = JSON.stringify(app.run("captureScene()"));
      app.run("surfRemove(); setFlowGrid(1)"); const off = app.run("[GRID_K, NX, !!terrain]");
      globalThis.__sc = JSON.parse(saved); app.run("applySavedScene(globalThis.__sc)");
      const back = app.run("[GRID_K, NX, !!terrain, terrain ? terrain.z.length : 0]");
      app.run("surfRemove(); setFlowGrid(1)"); const end = app.run("[GRID_K, NX, NY, u.length, !!terrain]");
      check(s2.n === 322 * 182 && Math.abs(s2.cell - 2.5 * 160 / 322) < 1e-6 && s2.bank === 2 && s2.bed === -3 && Math.abs(s2.wet - s1.wet) < 0.01 && Math.abs(s2.q - 100) < 0.5 && Math.abs(s2.mean / s1.mean - 1) < 0.03
            && off[0] === 1 && off[1] === 160 && !off[2] && back[0] === 2 && back[1] === 322 && back[2] && back[3] === 322 * 182 && end[0] === 1 && end[1] === 160 && end[2] === 90 && end[3] === 162 * 92 && !end[4],
        "grid: a site goes with the grid, at the same size and discharge, and a scene saved on a finer grid opens on it",
        `site cells ${s1.cell} m then ${s2.cell.toFixed(3)} m; under water ${(100 * s1.wet).toFixed(1)}% then ${(100 * s2.wet).toFixed(1)}%; ${s1.q.toFixed(1)} then ${s2.q.toFixed(1)} m3/s; mean ${s1.mean.toFixed(3)} then ${s2.mean.toFixed(3)} m/s; restored on grid ${back[0]} (${back[1]} cells wide); back to ${end[1]} by ${end[2]}`);
      // the page's own choice: with time to spare it goes one grid finer, a grid found too slow is left and not
      // tried again until the scene is another one. The step times here are given, not measured.
      const feed = (ms, n) => app.run(`(() => { const p0 = paused; paused = false; for (let q = 0; q < ${n}; q++) riverGridWatch(${ms}); paused = p0; return [GRID_K, gridCeiling]; })()`);
      app.run("riverGridAuto(true)");
      const up = feed(1.0, 200), slow = feed(30, 200), stay = feed(1.0, 400);
      const saw = app.run("model.viewState().gridAuto");
      app.run("riverGridAuto(false); setFlowGrid(1)");
      check(up[0] === 2 && slow[0] === 1 && slow[1] === 1 && stay[0] === 1 && saw === true && app.run("gridAuto") === false && app.run("GRID_K") === 1,
        "grid: left to choose, the page goes finer while its steps are quick, comes back from a grid that is too slow and does not try it again",
        `1 ms steps: grid ${up[0]}; 30 ms steps: grid ${slow[0]}, no finer than ${slow[1]} from then on; quick again: still ${stay[0]}`);
      app.run("obstacles = []; solidMaskDirty = true; buildSolidMask(); restartFlow(false)");
    }

    // ── a free water surface (roadmap stage 2): the lid's solve finds the surface too ──
    if (app.run("typeof terrainFreeOn") === 'function') {
      let SWE = null; try { SWE = require(require('path').join(__dirname, '..', 'flow_swe.js')); } catch (e) {}
      const nx = app.run("NX"), ny = app.run("NY"), cell = 2.5, Q = 400;
      // a channel 2 m deep between banks, squeezed to a third of its width half way down, with a shelf 8 cm
      // above the given water level beside the upper reach
      const ground = (narrows) => { const z = new Float32Array(nx * ny); for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const half = narrows && Math.abs(i - nx / 2) < 6 ? 12 : 35, off = Math.abs(j - ny / 2 + 0.5);
        z[i + nx * j] = off < half ? -2 : (narrows && i < nx / 2 - 6 && off < 40 ? 0.08 : 1.5); } return z; };
      const run = (z, free, steps) => { globalThis.__tt = { z, cell, level: 0, discharge: Q, manning: 0.03, free };
        app.run("obstacles = []; friction = 0; fricDirty = true; inflowVel = 2.5; depoGrid.fill(0); setTerrain(globalThis.__tt); buildSolidMask(); restartFlow(false)");
        for (let q = 0; q < steps; q++) app.run("simTime += DT; model.step()");
        return JSON.parse(app.run(`JSON.stringify((() => { const T = terrain, M = mac, k = terrainSpeedScale(), mid = Math.round(NY / 2);
          const eta = (i) => T.eta ? T.eta[(i - 1) + NX * (mid - 1)] : terrainLevel(i);
          const sec = (i) => { let s = 0; for (let j = 1; j <= NY; j++) s += M.uF[IX(i, j)] * M.hU[IX(i, j)]; return s * k * T.dref * T.cell; };
          let wet = 0, shelf = 0, bad = 0; for (let j = 1; j <= NY; j++) for (let i = 1; i <= NX; i++) { const c = IX(i, j); if (M.active[c]) { wet++; if (T.z[(i - 1) + NX * (j - 1)] > 0) shelf++; } if (!isFinite(u[c]) || !isFinite(v[c])) bad++; }
          return { up: eta(4), above: eta(Math.round(NX / 2) - 12), below: eta(Math.round(NX / 2) + 14), out: eta(NX - 1), q: [0.1, 0.3, 0.7, 0.9].map(f => sec(Math.round(NX * f))), wet, shelf, bad, hasEta: !!T.eta, sigma: M.sigma, iters: macStats.iters }; })())`)); };
      const ref = (z) => { const S = SWE.create({ nx, ny, cell, z, manning: 0.03 }); S.setOpenings([{ edge: 'W', kind: 'in', q: Q }, { edge: 'E', kind: 'out', level: 0 }]); S.fill(0); S.advance(900);
        const mid = Math.round(ny / 2) - 1, eta = (i) => S.h[i - 1 + nx * mid] + z[i - 1 + nx * mid]; let shelf = 0; for (let c = 0; c < nx * ny; c++) if (z[c] > 0 && z[c] < 1 && S.h[c] > 0.05) shelf++;
        return { up: eta(4), above: eta(Math.round(nx / 2) - 12), below: eta(Math.round(nx / 2) + 14), shelf }; };
      const zc = ground(false), lid = run(zc, false, 300), ch = run(zc, true, 1200), chRef = SWE ? ref(zc) : null;
      const qOk = (r) => r.q.every(v => Math.abs(v / Q - 1) < 0.015);
      check(!lid.hasEta && lid.sigma === 0 && ch.hasEta && ch.sigma > 0 && ch.bad === 0 && qOk(ch) && ch.up > 0.03 && ch.up > ch.above && ch.above > ch.below && ch.below > ch.out - 1e-3 && Math.abs(ch.out) < 0.02
            && (!chRef || Math.abs(ch.up / chRef.up - 1) < 0.3),
        "free surface: down a straight channel the water surface slopes to the outflow level, by what bed friction takes, and the discharge is the same at every section",
        `surface ${(ch.up * 100).toFixed(1)} cm above the outflow level at the inflow, ${(ch.above * 100).toFixed(1)} and ${(ch.below * 100).toFixed(1)} cm along the way, ${(ch.out * 100).toFixed(1)} at the end`
        + (chRef ? `; the explicit solver has ${(chRef.up * 100).toFixed(1)} cm at the inflow` : '') + `; sections ${ch.q.map(v => v.toFixed(1)).join(', ')} of ${Q} m3/s; under the lid the surface is given`);
      const zn = ground(true), lidN = run(zn, false, 300), nar = run(zn, true, 2000), narRef = SWE ? ref(zn) : null;
      check(nar.bad === 0 && qOk(nar) && nar.above - nar.below > 0.1 && nar.up > nar.above - 0.02 && (!narRef || Math.abs((nar.above - nar.below) / (narRef.above - narRef.below) - 1) < 0.35),
        "free surface: a narrows backs the water up above it",
        `surface ${(nar.above * 100).toFixed(1)} cm above the narrows and ${(nar.below * 100).toFixed(1)} cm below it, a fall of ${((nar.above - nar.below) * 100).toFixed(1)} cm` + (narRef ? ` (the explicit solver: ${((narRef.above - narRef.below) * 100).toFixed(1)} cm)` : '') + `; sections ${nar.q.map(v => v.toFixed(1)).join(', ')}`);
      check(lidN.shelf === 0 && nar.shelf > 200 && nar.wet > lidN.wet + 200 && (!narRef || Math.abs(nar.shelf / narRef.shelf - 1) < 0.35),
        "free surface: the water backed up floods ground that stood above the given level",
        `a shelf 8 cm above the level: no cell of it under water with the lid, ${nar.shelf} cells with the free surface` + (narRef ? ` (the explicit solver: ${narRef.shelf})` : ''));
      // the surface is drawn as lines of equal height: on a plane that falls 1 cm a cell they are straight, one every five cells
      if (app.run("typeof surfContourLines") === 'function') {
        const cl = JSON.parse(app.run(`JSON.stringify((() => { const nx = 40, ny = 12, v = new Float32Array(nx * ny), has = new Uint8Array(nx * ny).fill(1);
          for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) v[i + nx * j] = 0.01 * i + 0.003;
          for (let j = 0; j < ny; j++) has[20 + nx * j] = j < 6 ? 0 : 1;          // dry cells: no line through them
          const L = surfContourLines(v, has, nx, ny, 0.05); let off = 0, dry = 0;
          for (const ln of L) for (let k = 0; k < ln.seg.length; k += 2) { off = Math.max(off, Math.abs(ln.seg[k] - (ln.level - 0.003) / 0.01)); if (Math.abs(ln.seg[k] - 20) < 1 && ln.seg[k + 1] < 6) dry++; }
          return { n: L.length, levels: L.map(l => +l.level.toFixed(3)), off, dry, step: [surfContourStep(0.18, 0), surfContourStep(0.2, 0.02), surfContourStep(1.2, 0.02)] }; })())`));
        check(cl.n === 7 && Math.abs(cl.levels[0] - 0.05) < 1e-6 && cl.off < 1e-3 && cl.dry === 0 && Math.abs(cl.step[0] - 0.02) < 1e-9 && cl.step[1] === 0.02 && Math.abs(cl.step[2] - 0.1) < 1e-9,
          "free surface: its lines of equal height lie where the surface has those heights, and not over dry cells",
          `${cl.n} lines at ${cl.levels.join(', ')} m, each within ${cl.off.toExponential(1)} cells of its place; an 18 cm range is drawn every ${(cl.step[0] * 100).toFixed(0)} cm, kept at 20 cm, ${(cl.step[2] * 100).toFixed(0)} cm at 1.2 m`);
      }
      // walls as weirs (step 2c): a wall across the channel, its top 30 cm above the level set
      if (app.run("typeof terrainWeirStep") === 'function') {
        const zw = new Float32Array(nx * ny); for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) zw[i + nx * j] = Math.abs(j - ny / 2 + 0.5) < 35 ? -2 : 4;
        const weir = (free, rot, thick, top, steps) => { globalThis.__tt = { z: zw, cell, level: 0, discharge: Q, manning: 0.03, free };
          app.run(`friction = 0; fricDirty = true; inflowVel = 2.5; depoGrid.fill(0); obstacles = [{ type: 'rect', x: width * 0.5, y: height * 0.5, w: ${thick} * cellW, h: height * 3, rotation: ${rot}, top: ${top}, clips: [{ start: 0, dur: Infinity }] }];
                   setTerrain(globalThis.__tt); buildSolidMask(); restartFlow(false)`);
          for (let q = 0; q < steps; q++) app.run("simTime += DT; model.step()");
          return JSON.parse(app.run(`JSON.stringify((() => { const T = terrain, M = mac, k = terrainSpeedScale(), mid = Math.round(NY / 2);
            const sec = (i) => { let s = 0; for (let j = 1; j <= NY; j++) s += M.uF[IX(i, j)] * M.hU[IX(i, j)]; return s * k * T.dref * T.cell; };
            const ws = T.weirs || []; let crest = 0, bad = 0, pass = 0; for (const L of ws) crest += L.w * T.cell; for (let c = 0; c < SIZE; c++) { if (!isFinite(u[c]) || !isFinite(v[c])) bad++; }
            if (model.passable) for (let c = 0; c < SIZE; c++) if (model.passable[c]) pass++;
            // the wall's own length across the channel, from its direction in cells
            const th = ${rot} * Math.PI / 180, tx = Math.sin(th) / cellW, ty = Math.cos(th) / cellH, len = 70 * T.cell * Math.hypot(tx, ty) / Math.abs(ty);
            return { up: T.eta ? T.eta[Math.round(NX * 0.2) + NX * (mid - 1)] : 0, q: [0.1, 0.3, 0.7, 0.9].map(f => sec(Math.round(NX * f))), links: ws.length, crest, len, over: T.weirQ || 0, bad, pass, solidWall: solid[IX(Math.round(NX / 2), mid)] }; })())`)); };
        const head = (len) => Math.pow(Q / len / 1.705, 2 / 3);
        const lidW = weir(false, 0, 3, 0.3, 200), w0 = weir(true, 0, 3, 0.3, 600), w1 = weir(true, 30, 3, 0.3, 600);
        check(lidW.links === 0 && lidW.q.every(v => Math.abs(v) < 1) && w0.bad === 0 && w0.solidWall === 1 && w0.links === 70 && Math.abs(w0.crest / 175 - 1) < 0.01
              && w0.q.every(v => Math.abs(v / Q - 1) < 0.015) && Math.abs(w0.over / Q - 1) < 0.015 && Math.abs((w0.up - 0.3) / head(175) - 1) < 0.04 && w0.pass > 100,
          "free surface: the water rises behind a wall across the channel and spills over it as a weir, by the weir formula",
          `under the given surface nothing passes the wall (${lidW.q.map(v => v.toFixed(1)).join(', ')} m3/s); worked out: the water stands ${((w0.up - 0.3) * 100).toFixed(1)} cm over the wall's top (the formula: ${(head(175) * 100).toFixed(1)} cm), ${w0.over.toFixed(1)} m3/s over a crest of ${w0.crest.toFixed(1)} m, sections ${w0.q.map(v => v.toFixed(1)).join(', ')}`);
        check(w1.bad === 0 && Math.abs(w1.crest / w1.len - 1) < 0.04 && w1.q.every(v => Math.abs(v / Q - 1) < 0.02) && Math.abs((w1.up - 0.3) / head(w1.len) - 1) < 0.05,
          "free surface: a wall askew to the grid spills over its own length, not its staircase's",
          `crest ${w1.crest.toFixed(1)} m by the links, ${w1.len.toFixed(1)} m by the wall's direction (${w1.links} links); the water ${((w1.up - 0.3) * 100).toFixed(1)} cm over the top, the formula ${(head(w1.len) * 100).toFixed(1)} cm; sections ${w1.q.map(v => v.toFixed(1)).join(', ')}`);
        // an object with its top under the level set is raised ground, at the height it was given
        const sub = weir(true, 0, 6, -1.2, 500);
        const subDepth = app.run("(() => { const T = terrain, mid = Math.round(NY / 2), i = Math.round(NX / 2); return depthGrid[IX(i, mid)] * T.dref - (T.eta[(i - 1) + NX * (mid - 1)] + 1.2); })()");
        check(sub.bad === 0 && sub.links === 0 && sub.solidWall === 0 && sub.q.every(v => Math.abs(v / Q - 1) < 0.015) && Math.abs(subDepth) < 0.02,
          "free surface: an object under the water stays at the height it was given as the surface moves",
          `the water over it is the surface less its top to ${(Math.abs(subDepth) * 100).toFixed(1)} cm; sections ${sub.q.map(v => v.toFixed(1)).join(', ')}`);
        app.run("obstacles = []; solidMaskDirty = true");
      }
      // the choice is kept with the scene
      app.run("surfUI.free = true"); const keptFree = app.run("(() => { const st = surfState(); return st ? st.free : null; })()");
      app.run("surfUI.free = false; setTerrain(null); buildSolidMask(); rebuildDepthGrid(); restartFlow(false)");
      check(keptFree === true || keptFree === null, "free surface: the choice is saved with the site", `saved: ${keptFree}`);
    }

    // ── Sculpting (stage 3, step 3a) ──
    {
      const nx = app.run("NX"), ny = app.run("NY"), cell = 2.5, Q = 400;
      const z = new Float32Array(nx * ny); for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) z[i + nx * j] = Math.abs(j - ny / 2 + 0.5) < 30 ? -2 : 1.5;
      for (let i = 0; i < 6; i++) z[i + nx * 2] = NaN;          // a corner the model does not cover
      const start = (free) => { globalThis.__tt = { z: Float32Array.from(z), cell, level: 0, discharge: Q, manning: 0.03, free };
        app.run("obstacles = []; friction = 0; fricDirty = true; inflowVel = 2.5; depoGrid.fill(0); setTerrain(globalThis.__tt); buildSolidMask(); restartFlow(false)"); };
      const steps = (n) => { for (let q = 0; q < n; q++) app.run("simTime += DT; model.step()"); };
      const read = () => JSON.parse(app.run(`JSON.stringify((() => { const T = terrain, M = mac, k = terrainSpeedScale(), mid = Math.round(NY / 2), ci = Math.round(NX / 2);
        const sec = (i) => { let s = 0; for (let j = 1; j <= NY; j++) s += M.uF[IX(i, j)] * M.hU[IX(i, j)]; return s * k * T.dref * T.cell; };
        let sum = 0, same = 0, nan = 0, bad = 0, z0same = 0; const z0 = T.z0 || T.z;
        for (let q = 0; q < T.z.length; q++) { const s = T.sculpt ? T.sculpt[q] : 0; sum += s; if (z0[q] === z0[q]) { if (Math.abs(T.z[q] - z0[q] - s) < 1e-5) same++; } else if (!(T.z[q] === T.z[q]) && s === 0) nan++; if (Math.abs(z0[q] - globalThis.__tt.z[q]) < 1e-6) z0same++; }
        for (let c = 0; c < SIZE; c++) if (!isFinite(u[c]) || !isFinite(v[c])) bad++;
        const q0 = (ci - 1) + NX * (mid - 1);
        return { vol: sum * T.cell * T.cell, fill: T.sculptFill || 0, cut: T.sculptCut || 0, same, nan, z0same, n: T.z.length, bad, mid: T.z[q0], dz: T.dz ? T.dz[q0] : null, has: !!T.sculpt,
                 solidMid: solid[IX(ci, mid)], bank: T.z[(ci - 1) + NX * 4], solidBank: solid[IX(ci, 5)], q: [0.1, 0.3, 0.7, 0.9].map(f => sec(Math.round(NX * f))), speedMid: Math.hypot(u[IX(ci, mid)], v[IX(ci, mid)]) * k }; })())`));
      const brush = (i, j, r, mode, amt, times) => app.run(`(() => { let n = 0; for (let q = 0; q < ${times || 1}; q++) n += terrainSculpt((${i} + 0.5) * cellW, (${j} + 0.5) * cellH, ${r} * cellW, ${mode}, ${amt}); terrainSculptChanged(); buildSolidMask(); return n; })()`);
      const qOk = (r) => r.q.every(v => Math.abs(v / Q - 1) < 0.015);
      const ci = Math.round(nx / 2), mid = Math.round(ny / 2);
      start(false); steps(200); const before = read();
      // a mound raised in the channel, 1 m under the middle of the brush: the water is shallower and faster over it
      brush(ci, mid, 8, 1, 0.1, 10); steps(200); const mound = read();
      check(!before.has && mound.has && Math.abs(mound.mid - -1) < 0.02 && mound.same + mound.nan === mound.n && mound.nan === 6 && mound.z0same === mound.n - 6 && Math.abs(mound.vol - mound.fill) < 1e-3 && mound.fill > 100 && mound.cut === 0
            && mound.bad === 0 && qOk(mound) && mound.speedMid > before.speedMid * 1.2,
        "sculpting: the brush raises the ground as a layer of its own over the imported heights, and the river answers",
        `mid-channel ground ${before.mid.toFixed(2)} to ${mound.mid.toFixed(2)} m, ${mound.fill.toFixed(0)} m3 filled, speed over it ${before.speedMid.toFixed(2)} to ${mound.speedMid.toFixed(2)} m/s, sections ${mound.q.map(v => v.toFixed(1)).join(', ')}`);
      // raised through the water it is land; a bank lowered under the water is river
      brush(ci, mid, 5, 1, 0.5, 6); brush(ci, 5, 4, 2, 0.5, 8); steps(200); const isl = read();
      check(isl.mid > 0 && isl.solidMid === 1 && isl.bank < -0.05 && isl.solidBank === 0 && isl.cut > 0 && isl.bad === 0 && qOk(isl),
        "sculpting: ground raised through the water is land, a bank cut under it is water",
        `the mound at ${isl.mid.toFixed(2)} m is dry, the bank at ${isl.bank.toFixed(2)} m is wet; ${isl.cut.toFixed(0)} m3 cut, ${isl.fill.toFixed(0)} m3 filled; sections ${isl.q.map(v => v.toFixed(1)).join(', ')}`);
      // smoothing takes the steepness out and leaves the ground about where it was
      const rough = app.run(`(() => { const T = terrain, a = (i) => T.z[i + NX * ${mid + 12}]; let s = 0; for (let i = 20; i < 40; i++) s += Math.abs(a(i + 1) - a(i)); return s; })()`);
      app.run(`(() => { for (let i = 20; i <= 40; i += 2) terrainSculpt((i + 1.5) * cellW, (${mid + 12} + 1.5) * cellH, 0.8 * cellW, 1, 0.6); terrainSculptChanged(); })()`);
      const jag = app.run(`(() => { const T = terrain, a = (i) => T.z[i + NX * ${mid + 12}]; let s = 0; for (let i = 20; i < 40; i++) s += Math.abs(a(i + 1) - a(i)); return [s, T.sculptFill - T.sculptCut]; })()`);
      app.run(`(() => { for (let q = 0; q < 12; q++) for (let i = 18; i <= 42; i += 3) terrainSculpt((i + 1.5) * cellW, (${mid + 12} + 1.5) * cellH, 5 * cellW, 3, 0.5); terrainSculptChanged(); })()`);
      const smo = app.run(`(() => { const T = terrain, a = (i) => T.z[i + NX * ${mid + 12}]; let s = 0; for (let i = 20; i < 40; i++) s += Math.abs(a(i + 1) - a(i)); return [s, T.sculptFill - T.sculptCut]; })()`);
      check(rough < 1e-6 && jag[0] > 8 && smo[0] < jag[0] * 0.15 && Math.abs(smo[1] / jag[1] - 1) < 0.1,
        "sculpting: smoothing takes the steps out of the ground and keeps about the volume it had",
        `step to step ${jag[0].toFixed(2)} m along a row before, ${smo[0].toFixed(2)} m after; the sculpting holds ${jag[1].toFixed(0)} m3 before and ${smo[1].toFixed(0)} m3 after`);
      // saved with the site and put back; a case gets one ground; reset bed leaves it and clearing it leaves the bed
      const kept = JSON.parse(app.run(`JSON.stringify((() => { const T = terrain, was = Float32Array.from(T.z), sc = Float32Array.from(T.sculpt);
        T.dz = new Float32Array(NX * NY); T.dz[5 + NX * 40] = -0.3;
        const st = JSON.parse(JSON.stringify(surfState())), ex = surfExportState();
        let exOk = !('sculpt' in ex) || ex.sculpt == null, exBad = 0; for (let q = 0; q < was.length; q++) if (was[q] === was[q] && Math.abs(ex.z[q] / 1000 - was[q]) > 6e-4) exBad++;
        terrainBedReset(); const afterBed = !!T.sculpt && T.dz === null;
        const bb = document.getElementById('toggle-bed'), had = [model.canvasAspect, model.renderBed, model.shownBedZ, model.bedTotal, bb && bb.style ? bb.style.display : null];
        surfRestore(st); [model.canvasAspect, model.renderBed, model.shownBedZ, model.bedTotal] = had; for (const k of ['canvasAspect', 'renderBed', 'shownBedZ', 'bedTotal']) if (model[k] === undefined) delete model[k]; if (bb && bb.style) bb.style.display = had[4]; if (typeof windowResized === 'function') windowResized(); const R = terrain; let bad = 0, z0bad = 0; for (let q = 0; q < was.length; q++) { if (was[q] === was[q] && Math.abs(R.z[q] - was[q]) > 1.1e-3) bad++; if (was[q] === was[q] && Math.abs(R.z0[q] - globalThis.__tt.z[q]) > 6e-4) z0bad++; }
        const dzBack = R.dz ? R.dz[5 + NX * 40] : null;
        terrainSculptReset(); let cleared = 0; for (let q = 0; q < was.length; q++) if (was[q] === was[q] && Math.abs(terrain.z[q] - globalThis.__tt.z[q]) > 6e-4) cleared++;
        return { hasSc: Array.isArray(st.sculpt), exOk, exBad, afterBed, bad, z0bad, dzBack, cleared, dzKept: terrain.dz ? terrain.dz[5 + NX * 40] : null, sculptGone: !terrain.sculpt }; })())`));
      check(kept.hasSc && kept.exOk && kept.exBad === 0 && kept.afterBed && kept.bad === 0 && kept.z0bad === 0 && Math.abs(kept.dzBack + 0.3) < 1e-3 && kept.cleared === 0 && kept.sculptGone && Math.abs(kept.dzKept + 0.3) < 1e-3,
        "sculpting: it is saved with the site apart from the water's work, a case is given the sculpted ground, 'reset bed' leaves it and clearing it leaves the bed",
        `restored ground off in ${kept.bad} cells, case ground off in ${kept.exBad}; after clearing, ${kept.cleared} cells differ from the import and the water's cut is ${kept.dzKept} m`);
      // on another grid the sculpting comes along
      if (app.run("typeof setFlowGrid === 'function' && FLOW_GRIDS.includes(2)")) {
        start(false); brush(ci, mid, 8, 1, 0.1, 10); const v1 = read();
        app.run("setFlowGrid(2)"); const v2 = JSON.parse(app.run("JSON.stringify({ fill: terrain.sculptFill, mid: terrain.z[(Math.round(NX / 2) - 1) + NX * (Math.round(NY / 2) - 1)], nx: NX })"));
        app.run("setFlowGrid(1)"); const v3 = JSON.parse(app.run("JSON.stringify({ fill: terrain.sculptFill, nx: NX })"));
        check(v2.nx > nx && Math.abs(v2.fill / v1.fill - 1) < 0.05 && Math.abs(v2.mid - v1.mid) < 0.1 && v3.nx === nx && Math.abs(v3.fill / v1.fill - 1) < 0.05,
          "sculpting: it is carried to a finer grid and back", `${v1.fill.toFixed(0)} m3 filled at ${nx} cells, ${v2.fill.toFixed(0)} at ${v2.nx}, ${v3.fill.toFixed(0)} back at ${v3.nx}`);
      }
      // hard ground marked with the brush is kept with the site, and a model's layer named for it is hard ground
      {
        start(false);
        const hd = JSON.parse(app.run(`JSON.stringify((() => { const n = terrainHardPaint((${ci} + 0.5) * cellW, (${mid} + 0.5) * cellH, 6 * cellW, true); terrainHardChanged(); const area = terrain.hardArea;
          const off = terrainHardPaint((${ci} + 0.5) * cellW, (${mid} + 0.5) * cellH, 2 * cellW, false); terrainHardChanged(); const area2 = terrain.hardArea, nan = terrainHardPaint(3 * cellW, 3.5 * cellH, 2 * cellW, true);
          terrainHardChanged(); const st = JSON.parse(JSON.stringify(surfState())), ex = surfExportState(), was = Uint8Array.from(terrain.hard);
          surfRestore(st); let bad = 0; for (let q = 0; q < was.length; q++) if ((terrain.hard ? terrain.hard[q] : 0) !== was[q]) bad++;
          const a1 = terrain.hardArea; setFlowGrid(2); const a2 = terrain.hardArea; setFlowGrid(1); const a3 = terrain.hardArea;
          return { n, area, off, area2, typ: typeof st.hard, len: st.hard.length, ex: 'hard' in ex, bad, a1, a2, a3, nanHard: [0, 1, 2, 3, 4, 5].some(i => was[i + NX * 2]) }; })())`));
        check(hd.n > 80 && Math.abs(hd.area - Math.PI * 36 * 6.25) < 0.1 * hd.area && hd.off > 5 && hd.area2 < hd.area && hd.typ === 'string' && hd.len === nx * ny && !hd.ex && hd.bad === 0 && !hd.nanHard
              && Math.abs(hd.a2 / hd.a1 - 1) < 0.08 && Math.abs(hd.a3 / hd.a1 - 1) < 0.08,
          "hard ground: the brush marks it and rubs it off, it is saved with the site, carried to a finer grid and back, and left out of a case",
          `${hd.n} cells marked (${hd.area.toFixed(0)} m2), ${hd.off} rubbed off; restored with ${hd.bad} cells different; ${hd.a1.toFixed(0)} m2 at ${nx} cells, ${hd.a2.toFixed(0)} on the finer grid, ${hd.a3.toFixed(0)} back`);
        if (app.run("typeof SURFACE !== 'undefined' && !!SURFACE.parseOBJ")) {
          const quad = (name, x0, y0, x1, y1, zz, k) => `g ${name}\nv ${x0} ${y0} ${zz}\nv ${x1} ${y0} ${zz}\nv ${x1} ${y1} ${zz}\nv ${x0} ${y1} ${zz}\nf ${k + 1} ${k + 2} ${k + 3}\nf ${k + 1} ${k + 3} ${k + 4}\n`;
          globalThis.__obj = quad('terrain', 0, 0, 400, 225, -2, 0) + quad('rock_shelf', 100, 50, 200, 150, -1.5, 4) + quad('pier', 300, 100, 310, 110, 1, 8);
          const ml = JSON.parse(app.run(`JSON.stringify((() => { const U = surfUI, m = SURFACE.parseOBJ(globalThis.__obj); U.mesh = m; U.name = 't'; U.win = { cx: 200, cy: 112.5, length: 400, width: 400 * NY / NX, rotation: 0 }; U.fresh = true; U.level = 0; U.levelUp = null; U.discharge = 0; U.openings = null; U.byHand = false;
            surfApply(); const T = terrain; let zin = 0, n = 0; for (let q = 0; q < T.z.length; q++) if (T.hard && T.hard[q]) { n++; zin += T.z[q]; }
            const r = { area: T.hardArea || 0, z: n ? zin / n : null, objs: obstacles.filter(o => o.fromModel).map(o => o.name), names: ['rock_shelf', 'Paving 2', 'terrain', 'bedrock', 'riprap'].map(surfHardName) };
            obstacles = []; return r; })())`));
          check(Math.abs(ml.area / 10000 - 1) < 0.06 && Math.abs(ml.z + 1.5) < 0.01 && ml.objs.length === 1 && ml.objs[0] === 'pier' && ml.names.join() === 'true,true,false,false,true',
            "hard ground: a layer of the model named for it (rock, paving, riprap ...) is part of the ground and marks it hard, and is not an object",
            `${ml.area.toFixed(0)} m2 marked for a 100 m by 100 m layer, the ground there at ${ml.z == null ? '-' : ml.z.toFixed(2)} m; objects from the model: ${ml.objs.join(', ')}`);
          app.run("surfUI.mesh = null; surfUI.win = null; surfUI.shownWin = null; surfUI.fine = null; surfUI.hardModel = null; surfUI.wires = null");
        }
      }
      // under a worked-out surface: a bar raised across half the channel backs the water up
      start(true); steps(900); const f0 = JSON.parse(app.run("JSON.stringify({ up: terrain.eta[3 + NX * (Math.round(NY / 2) - 1)] })"));
      app.run(`(() => { for (let j = ${mid - 30}; j <= ${mid + 5}; j += 2) for (let q = 0; q < 5; q++) terrainSculpt((${ci} + 0.5) * cellW, (j + 0.5) * cellH, 3 * cellW, 1, 0.5); terrainSculptChanged(); buildSolidMask(); })()`);
      steps(1200); const f1 = Object.assign(read(), JSON.parse(app.run("JSON.stringify({ up: terrain.eta[3 + NX * (Math.round(NY / 2) - 1)] })")));
      check(f1.bad === 0 && qOk(f1) && f1.up > f0.up + 0.03,
        "sculpting: under a worked-out surface a bar raised across half the channel backs the water up", `surface at the inflow ${(f0.up * 100).toFixed(1)} cm before, ${(f1.up * 100).toFixed(1)} cm after; sections ${f1.q.map(v => v.toFixed(1)).join(', ')}`);
      app.run("surfUI.free = false; sculptMode = 0; surfRemove(); rebuildDepthGrid(); restartFlow(false)");          // (the grid change and the restore started the site as the page does: taken off the same way)
    }

    // the canvas back to the size it had (the mock's window is the canvas, one sidebar wider than the canvas it gives)
    app.run(`resizeCanvas(${W0} + SIDEBAR_W, ${H0}); windowResized()`);
    const sizeBack = app.run("[width, height]");
    check(sizeBack[0] === W0 && sizeBack[1] === H0, "surface: with the terrain removed the canvas fills the window again", `canvas ${sizeBack[0]} x ${sizeBack[1]} (was ${W0} x ${H0})`);
    const k = JSON.parse(keep);
    globalThis.__obs = k.obs;
    app.run(`obstacles = globalThis.__obs; friction = ${k.fric}; fricDirty = true; inflowVel = ${k.inflow}; solidMaskDirty = true; buildSolidMask(); restartFlow(false)`);
    for (let q = 0; q < 80; q++) app.run("simTime += DT; model.step()");
  }
};
