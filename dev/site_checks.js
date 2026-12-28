// Checks for this site's backend (site.js: the OpenFOAM case export).
// Called by dev/headless_harness.js, which is shared with every repo that uses the interface.
const path = require("path");

module.exports = function ({ app, S, check, ROOT }) {
  const ids = app.run("backends.map(b => b.id)");
  const slot = app.run("document.getElementById('site-slot')");
  check(ids.includes("export") && /id="export-btn"/.test(slot.innerHTML),
        "the export backend is registered and mounts its button", `backends: ${ids.join(", ")}`);

  // The real case generator must accept what sceneState() hands it, obstacles and bed alike.
  const gen = require(path.join(ROOT, "bridge", "case_generator.js"));
  app.setObstacles([{ type: "circle", x: 300, y: 200, w: 50, h: 50, size: 50, rotation: 0, clips: [{ start: 0, dur: Infinity }] },
                    { type: "rect", x: 600, y: 300, w: 80, h: 30, size: 80, rotation: 20, clips: [{ start: 0, dur: Infinity }] }]);
  let out = null, threw = null;
  // As the export button does it: the scene travels in the case as scene.json.
  try { out = gen.generateCase(app.run("exportCaseState()")); } catch (e) { threw = e; }
  const paths = out ? out.files.map(f => f.path) : [];
  check(!threw && out.meta.nObstacles === 2 && out.meta.hasBed === (S().bedPoints.length >= 2) &&
        paths.some(p => /blockMeshDict$/.test(p)) && paths.some(p => /snappyHexMeshDict$/.test(p)),
        "the case generator builds a case from sceneState()",
        threw ? threw.message : `${out.meta.nObstacles} obstacles, bed ${out.meta.hasBed}, ${paths.length} files`);
  // The steps shown after an export must not name a file the case does not contain. They
  // once told the user to run apply_bed.py, which was never in the case.
  if (out) {
    const named = (hint) => (hint.match(/[\w.\/-]+\.(?:py|sh|stl|json)\b|\bAllrun\b/g) || []);
    const missing = [];
    for (const hasBed of [false, true]) {
      const hint = app.run(`exportRunHint({ hasBed: ${hasBed} })`);
      for (const f of named(hint)) {
        // a bed file can only be expected of a case that has a bed
        if (hasBed && !out.meta.hasBed && /bed/.test(f)) continue;
        if (!paths.some(p => p === f || p.endsWith("/" + f))) missing.push(f);
      }
    }
    const hintBed = app.run("exportRunHint({ hasBed: true })");
    check(missing.length === 0 && /snappyHexMesh/.test(hintBed) && /foamRun/.test(hintBed),
          "the steps shown after an export name only files the case contains",
          missing.length ? `not in the case: ${missing.join(", ")}` : hintBed);
  }
  // What the export button packs: the case, one script that runs it, and the scene itself.
  // The scene in the ZIP must be one the interface opens again.
  {
    const packed = gen.generateCase(app.run("exportCaseState()"));
    const zipBytes = gen.buildZip(packed.files);
    const found = app.run("findSceneInZip")(new Uint8Array(zipBytes));
    const text = found && found.method === 0 ? Buffer.from(found.data).toString() : "";
    const opens = text ? app.run("checkSceneText")(text) : { ok: false, why: "no scene.json in the ZIP" };
    const allrun = (packed.files.find(f => f.path === "Allrun") || {}).content || "";
    const readme = (packed.files.find(f => f.path === "README.md") || {}).content || "";
    const steps = ["blockMesh", "snappyHexMesh -overwrite", "foamRun -solver incompressibleFluid"];
    check(opens.ok && opens.scene.obstacles.length === 2 && steps.every(x => allrun.includes("step " + x) && readme.includes(x)) &&
          /sh Allrun/.test(readme) && /scene\.json/.test(readme) &&
          /case "\$WM_PROJECT_VERSION" in v\[0-9\]\*\)[\s\S]*foamRun\(\) \{ simpleFoam; \}[\s\S]*foamPostProcess\(\)[\s\S]*;; esac/.test(allrun) &&
          packed.files.some(f => /transportProperties$/.test(f.path) && /transportModel\s+Newtonian;/.test(f.content)),
          "the exported ZIP holds a run script with the README's steps and a scene the interface opens again",
          opens.ok ? `scene.json ${text.length} bytes, ${opens.scene.obstacles.length} obstacles; Allrun ${allrun.split("\n").length - 1} lines` : opens.why);
  }
  // ---------------------------------------------------------------- the case has the scene's geometry
  // Built straight from a scene on a canvas that is not the reference 1280 x 577. Each of these
  // was wrong until the 2026-11-17 stress test: obstacles placed at the reference scale, the
  // bed mirrored top to bottom, rotated rectangles mirrored, the mesh seed point fixed at the
  // centre, the deposit read from the corner of an image, one cross-section held to both ends.
  {
    const W = 1650, H = 950, inf = [{ start: 0, dur: Infinity }];
    const verts = (stl) => (stl.match(/vertex\s+\S+\s+\S+\s+\S+/g) || []).map(v => v.split(/\s+/).slice(1).map(Number));
    const file = (c, p) => (c.files.find(f => f.path === p) || {}).content || "";
    const near = (a, b, tol) => Math.abs(a - b) <= tol;
    const base = { width: W, height: H, bed_profile: [], bed_xsections: [], inflow: 2.5 };
    const s = 12.8 / W, dh = H * s;

    // a circle at the canvas centre and a rectangle rotated 30 deg low on the canvas
    const c1 = gen.generateCase(Object.assign({}, base, { obstacles: [
      { type: "circle", x: W / 2, y: H / 2, w: 100, h: 100, rotation: 0, clips: inf },
      { type: "rect", x: 400, y: 800, w: 200, h: 40, rotation: 30, clips: inf }] }));
    const circ = verts(file(c1, "constant/triSurface/obstacle0.stl"));
    // the bounding box: the caps are fans from one rim vertex, so a vertex mean leans that way
    const bx = circ.map(v => v[0]), by = circ.map(v => v[1]);
    const cx = (Math.min(...bx) + Math.max(...bx)) / 2, cy = (Math.min(...by) + Math.max(...by)) / 2;
    const rmax = (Math.max(...bx) - Math.min(...bx)) / 2;
    check(near(cx, 6.4, 0.01) && near(cy, dh / 2, 0.01) && near(rmax, 50 * s, 0.005) && near(c1.meta.domainH, dh, 1e-9),
          "obstacles land where they are drawn at any canvas size",
          `centre (${cx.toFixed(3)}, ${cy.toFixed(3)}) m, want (6.400, ${(dh / 2).toFixed(3)}); radius ${rmax.toFixed(3)}, want ${(50 * s).toFixed(3)}; domain ${c1.meta.domainW} x ${c1.meta.domainH.toFixed(3)} m`);
    // the rectangle's corners, worked out from the app's own rotation (buildSolidMask)
    const a = 30 * Math.PI / 180, want = [[-100, -20], [100, -20], [100, 20], [-100, 20]].map(([lx, ly]) =>
      [(400 + lx * Math.cos(a) - ly * Math.sin(a)) * s, (H - (800 + lx * Math.sin(a) + ly * Math.cos(a))) * s]);
    const rv = verts(file(c1, "constant/triSurface/obstacle1.stl"));
    const worst = Math.max(...want.map(w => Math.min(...rv.map(v => Math.hypot(v[0] - w[0], v[1] - w[1])))));
    check(worst < 1e-3, "a rotated rectangle is exported turned the way it is drawn", `furthest corner ${worst.toFixed(4)} m from where the page has it`);

    // the mesh seed point is never inside an obstacle; a closed channel fails the export
    const loc = c1.meta.locationInMesh;
    const lx = loc[0] / s, ly = H - loc[1] / s;
    const inCircle = Math.hypot(lx - W / 2, ly - H / 2) < 50;
    const snappy = file(c1, "system/snappyHexMeshDict");
    let closedThrew = false;
    try { gen.generateCase(Object.assign({}, base, { obstacles: [{ type: "rect", x: W / 2, y: H / 2, w: W * 1.2, h: H * 1.2, rotation: 0, clips: inf }] })); }
    catch (e) { closedThrew = /clear/.test(e.message); }
    const allrun = file(c1, "Allrun");
    check(!inCircle && snappy.includes("locationInMesh (" + loc[0].toFixed(4)) && closedThrew && /constant\/polyMesh\/boundary/.test(allrun),
          "the mesh starts from a point clear of the obstacles, and Allrun stops without an inlet",
          `seed at canvas (${lx.toFixed(0)}, ${ly.toFixed(0)}) px; a channel-filling block ${closedThrew ? "fails the export" : "does not fail"}`);

    // the bed: a bank along the top of the canvas, drawn at one of two stations
    const st = { bed_profile: [{ x: 400, z: 20 }, { x: 1200, z: 20 }],
                 bed_xsections: [{ x: 400, points: [{ y: 0, z: 100 }, { y: 300, z: 0 }, { y: H, z: 0 }] }] };
    const bed = gen.sceneBedHeights(Object.assign({}, base, st), gen.domainFor(W, H));
    const ny = bed.length, nx = bed[0].length, m = 0.5 / 160;
    const at = (xPx, yPx) => bed[Math.round((H - yPx) / H * (ny - 1))][Math.round(xPx / W * (nx - 1))] / m;  // back in bed units
    const topAt400 = at(400, 0), botAt400 = at(400, H), at1200 = at(1200, 0), mid = at(800, 0);
    check(near(topAt400, 120, 3) && near(botAt400, 20, 1) && near(at1200, 20, 1) && near(mid, 70, 4),
          "the bed comes out the right way up, and a single cross-section fades to the next station",
          `station 400: top ${topAt400.toFixed(0)}, bottom ${botAt400.toFixed(0)} (want 120, 20); top at 800 ${mid.toFixed(0)} (want 70); at 1200 ${at1200.toFixed(0)} (want 20)`);

    // the deposit: a mound in the middle of the river, no bed drawn
    const gw = Math.ceil(W / 4), gh = Math.ceil(H / 4), grid = new Array(gw * gh).fill(0);
    for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
      const d = Math.hypot((i + 0.5) * 4 - W / 2, (j + 0.5) * 4 - H / 2); if (d < 60) grid[j * gw + i] = 40;
    }
    const c2 = gen.generateCase(Object.assign({}, base, { obstacles: [], deposit: { grid, gw, gh, cell: 4 } }));
    const bed2 = gen.sceneBedHeights(Object.assign({}, base, { deposit: { grid, gw, gh, cell: 4 } }), gen.domainFor(W, H));
    const peak = bed2[Math.round((ny - 1) / 2)][Math.round((nx - 1) / 2)], corner = bed2[ny - 1][0];
    // every field names the bed patch (without it foamRun stopped at its first read)
    const fieldsNameBed = ["0/U", "0/p", "0/k", "0/epsilon", "0/nut"].every(f => /\n\s*bed\s*\n\s*\{/.test(file(c2, f)));
    check(fieldsNameBed, "every field has an entry for the bed patch", fieldsNameBed ? "U, p, k, epsilon, nut" : "missing in some field");
    check(c2.meta.hasBed && file(c2, "constant/triSurface/bed.stl").length > 0 && near(peak, 40 * m, 0.002) && corner === 0,
          "a deposit is exported where it lies, with no bed drawn",
          `hasBed ${c2.meta.hasBed}; centre ${peak.toFixed(4)} m (want ${(40 * m).toFixed(4)}), corner ${corner}`);

    // the reference canvas still gives the reference case
    const ref = gen.generateCase(Object.assign({}, base, { width: 1280, height: 577, obstacles: [] }));
    check(ref.meta.ny === 110 && near(ref.meta.domainH, 5.77, 1e-9) && /\(12\.8000 5\.7700 0\)/.test(file(ref, "system/blockMeshDict")),
          "the reference canvas still gives the 12.8 x 5.77 m, 200 x 110 cell case", `${ref.meta.domainW} x ${ref.meta.domainH} m, ${ref.meta.nx} x ${ref.meta.ny}`);

    // Each object is carved to its own top (Brad, 2026-11-18): one under the water stops there,
    // so OpenFOAM's water flows over it; one above it still goes through the lid. An object
    // with no top (an older scene) goes through, as before.
    const tops = gen.generateCase(Object.assign({}, base, { obstacles: [
      { type: "circle", x: 300, y: 200, w: 50, h: 50, size: 50, rotation: 0, top: -1.2 },
      { type: "rect", x: 600, y: 300, w: 80, h: 30, size: 80, rotation: 0, top: 0.5 },
      { type: "rect", x: 900, y: 300, w: 80, h: 30, size: 80, rotation: 0 }] }));
    const zTop = (i) => Math.max(...[...file(tops, `constant/triSurface/obstacle${i}.stl`).matchAll(/vertex\s+\S+\s+\S+\s+(\S+)/g)].map(m => +m[1]));
    const z = [0, 1, 2].map(zTop);
    check(near(z[0], 0.8, 1e-6) && near(z[1], 2.005, 1e-6) && near(z[2], 2.005, 1e-6),
          "the export carves each object to its top", `tops -1.2 m, +0.5 m and none: highest point ${z.map(v => v.toFixed(3)).join(", ")} m in a 2 m channel`);

    // On an imported surface the case is the site at its real size (2026-12-10). A terrain 400 m long with
    // 2.5 m cells: a channel 100 m wide whose bed is at -3 m, banks at +1 m, the water at 0 m, 120 m3/s.
    {
      const nx = 160, ny = 90, cw = 1620, ch = 920;       // 162 x 92 cells of 10 px
      const inChan = (j) => Math.abs((j + 0.5) * 2.5 - 112.5) < 50;
      const grid = (bedAt) => { const tz = []; for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) tz.push(inChan(j) ? Math.round(1000 * bedAt(i)) : 1000); return tz; };
      const make = (tz, t) => gen.generateCase({ width: cw, height: ch, obstacles: [{ type: "circle", x: 800, y: 460, w: 40, h: 40, size: 40, rotation: 0, top: -1 }], bed_profile: [], bed_xsections: [], inflow: 2.5,
        terrain: Object.assign({ z: tz, nx, ny, cell: 2.5, level: 0, levelUp: null, discharge: 120, inflow: null }, t) });
      const verts = (c, f) => [...file(c, f).matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)].map(q => [+q[1], +q[2], +q[3]]);
      const lowest = (a) => a.reduce((p, q) => Math.min(p, q), Infinity), highest = (a) => a.reduce((p, q) => Math.max(p, q), -Infinity);   // too many vertices to spread

      // a level surface, the whole edge
      const tc = make(grid(() => -3), {});
      const m = tc.meta, t = m.terrain, bm = file(tc, "system/blockMeshDict"), U = file(tc, "0/U"), rd = file(tc, "README.md");
      const bedV = verts(tc, "constant/triSurface/bed.stl"), zs = bedV.map(q => q[2]), chan = bedV.filter(q => Math.abs(q[1] - 115) < 30).map(q => q[2]), bank = bedV.filter(q => q[1] < 30).map(q => q[2]);
      const obTop = highest(verts(tc, "constant/triSurface/obstacle0.stl").map(q => q[2]));
      // the mesh is made stretched upward (zx: 405 m / 200 cells = 2.03 m wide, 3.3 m / 32 = 0.10 m tall, so 20 times)
      // and Allrun squashes it back; everything in the mesh is in stretched z
      const zx = t.zx, al = file(tc, "Allrun");
      check(zx === 20 && near(m.domainW, 405, 1e-9) && near(m.domainH, 230, 1e-9) && near(m.domainD, 3.3, 1e-9) && /\(405\.0000 230\.0000 66\.0000\)/.test(bm)
            && /step transformPoints "scale=\(1 1 0\.05\)"\nstep foamRun/.test(al)
            && near(t.uIn, 120 / 300, 1e-9) && /\(0\.4 0 0\)/.test(U)
            && chan.every(z => near(z, 0.3 * zx, 1e-6)) && bank.every(z => z > (3.3 + 0.29) * zx) && near(lowest(zs), 0.3 * zx, 1e-6)
            && near(obTop, 2.3 * zx, 1e-6) && m.locationInMesh[2] > 0.3 * zx && m.locationInMesh[2] < 3.3 * zx && Math.abs(m.locationInMesh[1] - 115) < 50
            && m.nObstacles === 1 && t.closers === 0 && /120 m3\/s/.test(rd),
        "on an imported surface the case is the site at its real size: the box, the terrain as the bed, the land above the lid, the inlet from the discharge",
        `${m.domainW} x ${m.domainH} x ${m.domainD.toFixed(2)} m, meshed ${zx} times taller and squashed back; channel bed ${(chan[0] / zx).toFixed(2)} m above the floor, banks ${(lowest(bank) / zx).toFixed(2)} m (lid ${m.domainD.toFixed(2)}); inlet ${t.uIn.toFixed(3)} m/s; object top ${(obTop / zx).toFixed(2)} m; seed ${m.locationInMesh.map(v => v.toFixed(1)).join(", ")}`);

      // a sloping surface: the bed falls 0.4 m along the reach and so does the water, 3 m deep all along. The case
      // is drawn in depth under the surface, so its bed is level, 3 m under the lid, and its box as deep as before.
      const sl = make(grid((i) => -3 + 0.4 * (1 - (i + 0.5) / nx)), { levelUp: 0.4 });
      const slChan = verts(sl, "constant/triSurface/bed.stl").filter(q => Math.abs(q[1] - 115) < 30 && q[0] > 10 && q[0] < 395).map(q => q[2] / sl.meta.terrain.zx);
      check(sl.meta.terrain.sloped && near(sl.meta.domainD, 3.3, 1e-3) && near(lowest(slChan), 0.3, 2e-3) && near(highest(slChan), 0.3, 2e-3) && near(sl.meta.terrain.uIn, 0.4, 1e-3) && /drawn in depth under that surface/.test(file(sl, "README.md")),
        "a sloping water surface is carried as depth: the case's bed lies as far under its lid as the site's bed under its water",
        `bed falling 0.4 m under a surface falling 0.4 m: ${sl.meta.domainD.toFixed(3)} m deep box, channel bed ${lowest(slChan).toFixed(3)} to ${highest(slChan).toFixed(3)} m above the floor, inlet ${sl.meta.terrain.uIn.toFixed(3)} m/s`);

      // a surface the river worked out (terrain.surface, a height at every cell): the upper half of the reach stands
      // 0.5 m higher, over a bed 0.5 m higher there, and three rows of the channel's edge are dry. The case is drawn
      // in depth under that surface: the bed 3 m under the lid all along, the dry rows land.
      {
        const tz = grid((i) => (i < nx / 2 ? -2.5 : -3)), sf = [];
        for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) sf.push(!inChan(j) || (inChan(j) && !inChan(j - 3)) ? null : (i < nx / 2 ? 500 : 0));
        const wo = make(tz, { surface: sf }), wz = wo.meta.terrain.zx, wv = verts(wo, "constant/triSurface/bed.stl");
        const mid = wv.filter(q => Math.abs(q[1] - 112.5) < 20 && q[0] > 10 && q[0] < 395 && Math.abs(q[0] - 202.5) > 6).map(q => q[2] / wz);
        const dryRows = wv.filter(q => Math.abs(q[1] - 161.25) < 2 && q[0] > 10 && q[0] < 395).map(q => q[2] / wz);
        check(wo.meta.terrain.workedOut && !wo.meta.terrain.sloped && near(wo.meta.domainD, 3.3, 1e-3) && near(lowest(mid), 0.3, 2e-3) && near(highest(mid), 0.3, 2e-3)
              && dryRows.length > 50 && lowest(dryRows) > 3.3 && /worked out by the river/.test(file(wo, "README.md")),
          "a water surface the river worked out is carried as depth too, and what it leaves dry is land",
          `a reach standing 0.5 m higher over a bed 0.5 m higher: ${wo.meta.domainD.toFixed(3)} m deep box, channel bed ${lowest(mid).toFixed(3)} to ${highest(mid).toFixed(3)} m above the floor; the dry rows ${lowest(dryRows).toFixed(2)} m, above the lid`);
      }

      // the river let in between 60 m and 160 m along the inflow edge: 39 of the channel's 40 rows, the rest of
      // the edge closed by two wall slabs across the inlet plane, the discharge through the open part
      const pt = make(grid(() => -3), { inflow: [60, 160] }), pm = pt.meta.terrain;
      const slabs = [1, 2].map(k => verts(pt, `constant/triSurface/obstacle${k}.stl`));
      const yr = slabs.map(v => [lowest(v.map(q => q[1])), highest(v.map(q => q[1]))]), xr = [lowest(slabs[0].map(q => q[0])), highest(slabs[0].map(q => q[0]))];
      // canvas y runs down from the north edge: 60 m along is domain y = 230 - 2.5 - 60 = 167.5, 160 m along is 67.5
      check(pm.partInflow && pm.closers === 2 && pt.meta.nObstacles === 1 && near(pm.inflowWidth, 97.5, 1e-9) && near(pm.uIn, 120 / 292.5, 1e-9)
            && near(yr[0][0], 167.5, 1e-6) && near(yr[0][1], 230, 1e-6) && near(yr[1][0], 0, 1e-6) && near(yr[1][1], 67.5, 1e-6) && xr[0] < 0 && xr[1] > 1.5 && xr[1] < 3
            && highest(slabs[0].map(q => q[2])) > 66 && /closed by wall/.test(file(pt, "README.md")),
        "an inflow through part of the edge is carried: the rest of the inlet plane is walled off and the discharge goes through the open part",
        `open ${pm.inflowWidth} m of the edge at ${pm.uIn.toFixed(3)} m/s; walls over y ${yr[0].map(v => v.toFixed(1)).join("..")} and ${yr[1].map(v => v.toFixed(1)).join("..")} m, x ${xr.map(v => v.toFixed(2)).join("..")} m`);

      // openings on other edges (stage 3): open water 3 m deep all over; 90 m3/s in across the west edge, a tributary
      // of 30 m3/s in through 150 to 200 m of the north edge, out across the east. The north side of the box becomes an
      // inlet with its own speed, pointing south, and the rest of that side is walled.
      const flat = []; for (let k = 0; k < nx * ny; k++) flat.push(-3000);
      const tb = make(flat, { openings: [{ edge: 'W', kind: 'in', q: 90 }, { edge: 'N', kind: 'in', a: 150, b: 200, q: 30 }, { edge: 'E', kind: 'out' }] }), tm = tb.meta.terrain;
      const Ut = file(tb, "0/U"), bmt = file(tb, "system/blockMeshDict"), blk = (txt, name) => (new RegExp("    " + name + "\\n    \\{\\n([\\s\\S]*?)    \\}\\n").exec(txt) || [])[1] || "";
      const nSl = [1, 2].map(k => verts(tb, `constant/triSurface/obstacle${k}.stl`)).map(v => [lowest(v.map(q => q[0])), highest(v.map(q => q[0])), lowest(v.map(q => q[1])), highest(v.map(q => q[1]))]);
      check(tm.edges.W === 1 && tm.edges.N === 1 && tm.edges.E === 2 && tm.edges.S === 0 && near(tm.speeds.W, 90 / 675, 1e-9) && near(tm.speeds.N, 30 / 150, 1e-9)
            && /fixedValue/.test(blk(Ut, "top")) && /uniform \(0 -0\.2 0\)/.test(blk(Ut, "top")) && /uniform \(0\.1333 0 0\)/.test(blk(Ut, "inlet")) && /zeroGradient/.test(blk(Ut, "outlet")) && /slip/.test(blk(Ut, "bottom"))
            && /type patch;/.test(blk(bmt, "top")) && /type wall;/.test(blk(bmt, "bottom")) && /zeroGradient/.test(blk(file(tb, "0/p"), "top"))
            && /top\s+\{ type fixedValue; value uniform 0\.001; \}/.test(file(tb, "0/k")) && /top\s+\{ type calculated/.test(file(tb, "0/nut"))
            && /for patch in inlet outlet top; do/.test(file(tb, "Allrun")) && tm.closers === 2
            && near(nSl[0][0], 0, 1e-6) && near(nSl[0][1], 152.5, 1e-6) && nSl[0][3] > 230 && near(nSl[1][0], 202.5, 1e-6) && near(nSl[1][1], 405, 1e-6) && /north edge, patch top: inflow at 0\.200 m\/s/.test(file(tb, "README.md")),
        "a tributary through another edge is carried: that side of the box is an inlet with its own speed, walled where it is not open",
        `west ${tm.speeds.W.toFixed(3)} m/s, north ${tm.speeds.N.toFixed(3)} m/s pointing south; north side walled over x ${nSl[0].slice(0, 2).map(v => v.toFixed(1)).join("..")} and ${nSl[1].slice(0, 2).map(v => v.toFixed(1)).join("..")} m; Allrun checks inlet, outlet and top`);

      // the river turned round, and an edge asked to be both
      const rv = make(flat, { openings: [{ edge: 'E', kind: 'in', q: 90 }, { edge: 'W', kind: 'out' }] }), Ur = file(rv, "0/U"), pr = file(rv, "0/p");
      let both = null; try { make(flat, { openings: [{ edge: 'W', kind: 'in', a: 0, b: 100 }, { edge: 'W', kind: 'out', a: 150, b: 200 }, { edge: 'E', kind: 'out' }] }); } catch (e) { both = e; }
      let noOut = null; try { make(flat, { openings: [{ edge: 'W', kind: 'in' }] }); } catch (e) { noOut = e; }
      check(/uniform \(-0\.1333 0 0\)/.test(blk(Ur, "outlet")) && /zeroGradient/.test(blk(Ur, "inlet")) && /fixedValue/.test(blk(pr, "inlet")) && /zeroGradient/.test(blk(pr, "outlet"))
            && both && /both an inflow and an outflow/.test(both.message) && noOut && /a way in and a way out/.test(noOut.message),
        "the river turned round is carried, and an edge that is both a way in and a way out, or a site with no way out, is refused with the reason",
        `east in at ${rv.meta.terrain.speeds.E.toFixed(3)} m/s; refusals: "${both ? both.message : "none"}"; "${noOut ? noOut.message : "none"}"`);

      let threw = null; try { make(grid(() => -3), { level: -4, discharge: 0 }); } catch (e) { threw = e; }
      check(threw && /under the lowest ground/.test(threw.message), "a terrain with its water under the ground is refused", threw ? threw.message : "no error");
    }
  }

  // The result of a run comes back (make_result.py in the case, the comparison in site.js).
  {
    const fs = require("fs"), os = require("os"), cp = require("child_process");
    const c = gen.generateCase(app.run("exportCaseState()"));
    const f = (p) => (c.files.find(x => x.path === p) || {}).content || "";
    const py = f("make_result.py"), allrun = f("Allrun");
    // make_result.py on a hand-made solved case of four cells, two of them in one plan cell
    let made = null, err = null;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "of-result-"));
    try {
      const W = c.meta.domainW, H = c.meta.domainH, cw = W / 162, ch = H / 92;
      const list = (kind, rows) => "FoamFile {}\ninternalField   nonuniform List<" + kind + "> \n" + rows.length + "\n(\n" + rows.join("\n") + "\n)\n;\nboundaryField {}\n";
      const at = (i, j, z) => "(" + ((i + 0.5) * cw) + " " + (H - (j + 0.5) * ch) + " " + z + ")";
      fs.mkdirSync(path.join(dir, "0")); fs.mkdirSync(path.join(dir, "500"));
      fs.writeFileSync(path.join(dir, "0", "U"), "inlet { type fixedValue; value uniform (1.5 0 0); }\n");
      fs.writeFileSync(path.join(dir, "500", "C"), list("vector", [at(10, 20, 0.1), at(10, 20, 0.3), at(11, 20, 0.2), at(40, 50, 0.2)]));
      fs.writeFileSync(path.join(dir, "500", "Vc"), list("scalar", ["1", "3", "2", "2"]));
      fs.writeFileSync(path.join(dir, "500", "U"), list("vector", ["(1 0.4 0)", "(2 0 0)", "(0.5 -1 0)", "(0 0 0)"]));
      fs.writeFileSync(path.join(dir, "scene.json"), app.run("sceneFileText()"));
      fs.writeFileSync(path.join(dir, "make_result.py"), py);
      cp.execFileSync("python3", [path.join(dir, "make_result.py")], { stdio: "pipe" });
      made = JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8"));
    } catch (e) { err = String(e.stderr || e.message).slice(0, 200); }
    fs.rmSync(dir, { recursive: true, force: true });
    const k = 20 * 162 + 10;
    check(/writeCellCentres/.test(allrun) && /writeCellVolumes/.test(allrun) && made && made.kind === "openfoam-result" && made.tab === "river" && made.inflow === 1.5
          && Math.abs(made.ux[k] - 1.75) < 1e-9 && Math.abs(made.uy[k] + 0.1) < 1e-9 && made.uy[k + 1] === 1 && made.wet.reduce((a, b) => a + b, 0) === 3 && made.scene && made.scene.tab === "river",
          "an exported case writes result.json after its run: the flow averaged by volume onto the river's grid, y as on the page",
          err || (made && `cell (10, 20): ${made.ux[k]}, ${made.uy[k]}; inflow ${made.inflow}; ${made.wet.reduce((a, b) => a + b, 0)} wet cells`));

    // the comparison, fed the live flow itself as OpenFOAM's: no difference, correlation 1
    const same = app.run(`(() => { const keepU = Float32Array.from(u), keepV = Float32Array.from(v);
      for (let q = 0; q < u.length; q++) { u[q] = 1 + 0.3 * Math.sin(q * 0.37); v[q] = 0.2 * Math.cos(q * 0.11); }   // a flow with some shape
      const gx = 162, gy = 92, n = gx * gy, r = { kind: 'openfoam-result', v: 1, tab: 'river', time: 1, cells: n, inflow: inflowVel, grid: { nx: gx, ny: gy }, ux: [], uy: [], wet: [] };
      const probe = { gx, gy };
      for (let j = 0; j < gy; j++) for (let i = 0; i < gx; i++) { const q = ofLiveCell(probe, i, j); r.ux.push(q < 0 ? 0 : u[q]); r.uy.push(q < 0 ? 0 : v[q]); r.wet.push(q < 0 ? 0 : 1); }
      const was = paused; ofOpenResult(r); ofUpdate(); const s = ofStats(); ofResult = null; paused = was; u.set(keepU); v.set(keepV); return s; })()`);
    check(same && same.n > 1000 && same.rms < 1e-9 && same.vec < 1e-9 && same.r > 0.999999,
          "the OpenFOAM comparison of the live flow against itself finds no difference",
          same && `${same.n} cells, rms ${same.rms}, correlation ${same.r}`);
  }

  app.setObstacles([]);
  app.run("solidMaskDirty = true");
};
