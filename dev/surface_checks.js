// Checks for surface.js, the imported-surface reader: node dev/surface_checks.js
// Shapes with known heights, written as OBJ text the way Rhino and Blender write them.
'use strict';
const SURFACE = require('../surface.js');
let failures = 0, passes = 0;
const check = (ok, label, detail) => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  — ' + detail : ''}`); ok ? passes++ : failures++; };

// a surface z = f(x, y) over [x0, x1] x [y0, y1], n by m quads, as OBJ (Z-up); quads or triangles
function gridOBJ(f, x0, x1, y0, y1, n, m, { tri = false, name = null, yUp = false } = {}) {
  const L = []; if (name) L.push('o ' + name);
  for (let b = 0; b <= m; b++) for (let a = 0; a <= n; a++) {
    const x = x0 + (x1 - x0) * a / n, y = y0 + (y1 - y0) * b / m, z = f(x, y);
    L.push(yUp ? `v ${x} ${z} ${-y}` : `v ${x} ${y} ${z}`);
  }
  const id = (a, b) => 1 + a + (n + 1) * b;
  for (let b = 0; b < m; b++) for (let a = 0; a < n; a++) {
    if (tri) { L.push(`f ${id(a, b)} ${id(a + 1, b)} ${id(a + 1, b + 1)}`); L.push(`f ${id(a, b)} ${id(a + 1, b + 1)} ${id(a, b + 1)}`); }
    else L.push(`f ${id(a, b)} ${id(a + 1, b)} ${id(a + 1, b + 1)} ${id(a, b + 1)}`);
  }
  return L.join('\n');
}
// the centre of cell (i, j) in the world, for a window
const centre = (w, nx, ny, i, j) => { const u = (i + 0.5) / nx * w.length - w.length / 2, v = w.width / 2 - (j + 0.5) / ny * w.width, c = Math.cos(w.rotation || 0), s = Math.sin(w.rotation || 0); return [w.cx + u * c - v * s, w.cy + u * s + v * c]; };
const worst = (g, w, f) => { let e = 0; for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) { const [x, y] = centre(w, g.nx, g.ny, i, j), z = g.z[i + g.nx * j]; if (z === z) e = Math.max(e, Math.abs(z - f(x, y))); else e = Infinity; } return e; };

const NX = 160, NY = 90;
console.log('=== imported surfaces ===');

// 1. a tilted plane, 400 m by 225 m: exact at every cell centre, real size
{
  const f = (x, y) => 2 + 0.01 * x - 0.02 * y;
  const m = SURFACE.parseOBJ(gridOBJ(f, 0, 400, 0, 225, 8, 5));
  const w = SURFACE.fitWindow(m), g = SURFACE.heightGrid(m, w, NX, NY);
  const e = worst(g, w, f);
  check(m.up === 'z' && Math.abs(w.length - 400) < 1e-9 && Math.abs(g.cellL - 2.5) < 1e-9 && g.covered === 1 && e < 1e-4,
    'a tilted plane keeps its size and its heights', `window ${w.length} x ${w.width} m, cells ${g.cellL} x ${g.cellW} m, covered ${g.covered}, worst ${e.toExponential(1)} m`);
  // the same file as triangles gives the same grid
  const g2 = SURFACE.heightGrid(SURFACE.parseOBJ(gridOBJ(f, 0, 400, 0, 225, 8, 5, { tri: true })), w, NX, NY);
  let d = 0; for (let k = 0; k < g.z.length; k++) d = Math.max(d, Math.abs(g.z[k] - g2.z[k]));
  check(d < 1e-5, 'quads and triangles give the same surface', `largest difference ${d.toExponential(1)} m`);
}

// 2. a curved surface (a channel in a valley): within what flat facets allow
{
  const f = (x, y) => 5 + 0.002 * x + 3 * Math.pow((y - 60) / 60, 2) - 1.5 * Math.exp(-Math.pow((y - 60 - 15 * Math.sin(x / 40)) / 8, 2));
  const m = SURFACE.parseOBJ(gridOBJ(f, 0, 213.3333333, 0, 120, 137, 83, { tri: true }));   // facets that do not line up with the cells
  const w = SURFACE.fitWindow(m), g = SURFACE.heightGrid(m, w, NX, NY), e = worst(g, w, f);
  check(g.covered === 1 && e > 1e-4 && e < 0.03, 'a curved channel comes through within its facets', `worst ${e.toFixed(4)} m over ${g.zMin.toFixed(2)}..${g.zMax.toFixed(2)} m, ${m.counts.triangles} triangles`);
}

// 3. small and large sites: the grid stays, the cells change
{
  const f = (x, y) => 0.001 * x;
  for (const [L, cell] of [[80, 0.5], [400, 2.5], [2000, 12.5]]) {
    const m = SURFACE.parseOBJ(gridOBJ(f, 0, L, 0, L * 9 / 16, 4, 4)), w = SURFACE.fitWindow(m), g = SURFACE.heightGrid(m, w, NX, NY);
    check(Math.abs(g.cellL - cell) < 1e-9 && Math.abs(g.cellW - cell) < 1e-9 && g.covered === 1 && worst(g, w, f) < 1e-4, `a ${L} m site has ${cell} m cells`, `${g.cellL} x ${g.cellW} m`);
  }
}

// 4. Y-up (Blender's export): turned so the heights are the same as the Z-up file's
{
  const f = (x, y) => 1 + 0.01 * x + 0.03 * y;
  const a = SURFACE.parseOBJ(gridOBJ(f, 0, 160, 0, 90, 4, 4)), b = SURFACE.parseOBJ(gridOBJ(f, 0, 160, 0, 90, 4, 4, { yUp: true }));
  const w = SURFACE.fitWindow(a), ga = SURFACE.heightGrid(a, w, NX, NY), gb = SURFACE.heightGrid(b, SURFACE.fitWindow(b), NX, NY);
  let d = 0; for (let k = 0; k < ga.z.length; k++) d = Math.max(d, Math.abs(ga.z[k] - gb.z[k]));
  check(a.up === 'z' && b.up === 'y' && d < 1e-4, 'a Y-up file is read as Y-up and gives the same surface', `read as ${a.up} and ${b.up}, largest difference ${d.toExponential(1)} m`);
  const forced = SURFACE.parseOBJ(gridOBJ(f, 0, 160, 0, 90, 4, 4, { yUp: true }), { up: 'z' });
  check(forced.up === 'z' && Math.abs((forced.bounds.max[2] - forced.bounds.min[2]) - 90) < 1e-9, 'the up axis can be set by hand', `read as ${forced.up}`);
}

// 5. units: a file in millimetres with scale 0.001
{
  const f = (x, y) => 500 + 0.01 * x;
  const m = SURFACE.parseOBJ(gridOBJ(f, 0, 400000, 0, 225000, 4, 4), { scale: 0.001 }), w = SURFACE.fitWindow(m);
  check(Math.abs(w.length - 400) < 1e-9 && Math.abs(m.bounds.min[2] - 0.5) < 1e-9, 'a file in millimetres comes in at real size with scale 0.001', `${w.length} m long, lowest ${m.bounds.min[2]} m`);
}

// 6. the window: moved, turned, and partly off the model
{
  const f = (x, y) => 0.01 * x + 0.02 * y;
  const m = SURFACE.parseOBJ(gridOBJ(f, -500, 500, -500, 500, 10, 10));
  const w = { cx: 40, cy: -25, length: 320, width: 180, rotation: 0.6 }, g = SURFACE.heightGrid(m, w, NX, NY), e = worst(g, w, f);
  check(g.covered === 1 && e < 1e-4, 'a moved and turned window reads the right ground', `worst ${e.toExponential(1)} m`);
  // column 0 is upstream (west when not turned), row 0 the north edge
  const w0 = { cx: 0, cy: 0, length: 320, width: 180, rotation: 0 }, g0 = SURFACE.heightGrid(m, w0, NX, NY);
  check(g0.z[0] < g0.z[NX - 1] && g0.z[0] > g0.z[NX * (NY - 1)], 'column 0 is the west edge and row 0 the north edge', `NW ${g0.z[0].toFixed(2)}, NE ${g0.z[NX - 1].toFixed(2)}, SW ${g0.z[NX * (NY - 1)].toFixed(2)}`);
  const off = { cx: 500, cy: 0, length: 320, width: 180, rotation: 0 }, go = SURFACE.heightGrid(m, off, NX, NY);
  let wrong = 0; for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) { const has = go.z[i + NX * j] === go.z[i + NX * j]; if (has !== (i < NX / 2)) wrong++; }
  check(Math.abs(go.covered - 0.5) < 1e-9 && wrong === 0, 'ground the model does not cover has no height', `covered ${go.covered}, ${wrong} cells wrong`);
}

// 7. overlapping surfaces: the highest wins; a vertical wall adds nothing; a hole stays empty
{
  const ground = gridOBJ(() => 1, 0, 160, 0, 90, 2, 2, { name: 'terrain' });
  const deckV = 'o deck\nv 40 20 3\nv 80 20 3\nv 80 60 3\nv 40 60 3\nf -4 -3 -2 -1';                       // counted back from the last vertex
  const wall = 'o wall\nv 100 10 0\nv 100 80 0\nv 100 80 5\nv 100 10 5\nf -4 -3 -2 -1';
  const m = SURFACE.parseOBJ([ground, deckV, wall].join('\n')), w = SURFACE.fitWindow(m), g = SURFACE.heightGrid(m, w, NX, NY, { groups: ['terrain', 'deck', 'wall'] });
  let bad = 0; for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) { const [x, y] = centre(w, NX, NY, i, j), want = (x > 40 && x < 80 && y > 20 && y < 60) ? 3 : 1; if (Math.abs(g.z[i + NX * j] - want) > 1e-6) bad++; }
  check(bad === 0 && g.zMax === 3, 'where surfaces overlap the highest is kept, and a vertical wall adds nothing', `${bad} cells wrong, top ${g.zMax} m`);
  check(m.groups.map(q => q.name).join() === 'terrain,deck,wall', 'named objects stay apart', m.groups.map(q => `${q.name} ${q.tris.length / 9}`).join(', '));
  const only = SURFACE.heightGrid(m, w, NX, NY);
  check(only.zMax === 1 && only.covered === 1 && SURFACE.terrainGroups(m).join() === 'terrain', 'left to itself the grid is the ground alone: what stands on it is not ground', `ground: ${SURFACE.terrainGroups(m).join()}; top ${only.zMax} m`);
  // what stands on it: the deck (a slab 40 m by 40 m, its top at 3 m) and the wall, as outlines seen from above
  const st = SURFACE.structures(m), deck = st.find(q => q.name === 'deck') || { outline: [] }, xs = deck.outline.map(p => p[0]), ys = deck.outline.map(p => p[1]);
  check(st.length === 1 && deck.outline.length === 4 && Math.min(...xs) === 40 && Math.max(...xs) === 80 && Math.min(...ys) === 20 && Math.max(...ys) === 60 && deck.top === 3 && Math.abs(deck.centre[0] - 60) < 1e-9,
    'a structure comes through as its outline from above and its top; a wall seen edge-on has no outline and is left out', st.map(q => `${q.name}: ${q.outline.length} corners, top ${q.top} m`).join('; '));
  // with no group named for the ground, the one that covers the most is the ground
  const un = SURFACE.parseOBJ(gridOBJ(() => 0, 0, 100, 0, 60, 2, 2, { name: 'Layer 01' }) + '\no Box\nv 10 10 0\nv 20 10 0\nv 20 30 0\nv 10 30 0\nv 10 10 4\nv 20 10 4\nv 20 30 4\nv 10 30 4\nf -8 -7 -6 -5\nf -4 -3 -2 -1\nf -8 -7 -3 -4');
  const us = SURFACE.structures(un);
  check(SURFACE.terrainGroups(un).join() === 'Layer 01' && us.length === 1 && us[0].name === 'Box' && us[0].top === 4 && us[0].base === 0 && us[0].outline.length === 4,
    'with nothing named for the ground, the widest group is the ground and the rest stand on it', `ground: ${SURFACE.terrainGroups(un).join()}; ${us.map(q => `${q.name} ${q.base} to ${q.top} m`).join('; ')}`);
}

// 8. what real exports contain: normals and texture coordinates, groups, comments, blank lines, an unknown line
{
  const text = ['# Rhino', 'mtllib site.mtl', '', 'g Layer_terrain', 'v 0 0 1', 'v 160 0 1', 'v 160 90 2', 'v 0 90 2', 'vt 0 0', 'vn 0 0 1', 'usemtl ground', 's off',
    'f 1/1/1 2/1/1 3/1/1 4/1/1', 'f 1//1 2//1', 'f 1 2 99'].join('\r\n');
  const m = SURFACE.parseOBJ(text), w = SURFACE.fitWindow(m), g = SURFACE.heightGrid(m, w, NX, NY);
  check(m.groups.length === 1 && m.groups[0].name === 'Layer_terrain' && m.counts.triangles === 2 && m.counts.skipped === 2 && g.covered === 1 && worst(g, w, (x, y) => 1 + y / 90) < 1e-4,
    'a file with normals, materials, a layer group and two bad faces reads cleanly', `${m.counts.triangles} triangles, ${m.counts.skipped} faces skipped, group ${m.groups[0].name}`);
  const empty = SURFACE.parseOBJ('# nothing here\n');
  check(empty.groups.length === 0 && empty.counts.triangles === 0, 'an empty file gives no surface and no error', `${empty.groups.length} groups`);
}

// 8b. curves, and the openings a model marks (stage 3): a site 400 m by 225 m with an inflow curve along its
//     west edge from y = 150 to y = 60 (so 75 to 165 m from the north end), a tributary of 30 m3/s marked on
//     the north edge from x = 150 to x = 200, and an outflow surface standing along the east edge.
{
  const ground = gridOBJ(() => 1, 0, 400, 0, 225, 4, 4, { name: 'terrain' });
  const nv = 25;      // the ground's vertices
  const curve = (name, pts) => `o ${name}\n` + pts.map(p => `v ${p.join(' ')}`).join('\n') + '\nl ' + pts.map((_, k) => -(pts.length - k)).join(' ');
  const text = [ground, curve('inflow', [[0.5, 150, 0], [1, 100, 0], [0.5, 60, 0]]), curve('Inflow_trib 30', [[150, 224, 0], [200, 224.5, 0]]),
    'o outflow_wall\nv 399 40 0\nv 399 190 0\nv 399 190 3\nv 399 40 3\nf -4 -3 -2 -1', curve('notes', [[200, 100, 0], [210, 110, 0]])].join('\n');
  const m = SURFACE.parseOBJ(text), w = SURFACE.fitWindow(m), g = SURFACE.heightGrid(m, w, NX, NY);
  const op = SURFACE.openings(m, w), by = (n) => op.find(o => o.name === n) || {};
  const a = by('inflow'), t = by('Inflow_trib 30'), e = by('outflow_wall');
  check(m.groups.length === 5 && m.groups.find(q => q.name === 'inflow').pts.length === 9 && Math.abs(w.length - 400) < 1e-9 && g.covered === 1 && g.zMax === 1,
    'curves are read, and markers for openings are neither ground nor part of the model\'s size', `${m.groups.map(q => `${q.name} ${q.tris.length / 9} faces ${q.pts.length / 3} curve points`).join('; ')}; top of the ground ${g.zMax} m`);
  check(op.length === 3 && a.edge === 'W' && a.kind === 'in' && Math.abs(a.a - 75) < 1e-6 && Math.abs(a.b - 165) < 1e-6 && a.q === 0
        && t.edge === 'N' && t.kind === 'in' && Math.abs(t.a - 150) < 1e-6 && Math.abs(t.b - 200) < 1e-6 && t.q === 30
        && e.edge === 'E' && e.kind === 'out' && Math.abs(e.a - 35) < 1e-6 && Math.abs(e.b - 185) < 1e-6,
    'a model marks its openings: an inflow curve on the west edge, a tributary with its discharge on the north, an outflow on the east',
    op.map(o => `${o.name}: ${o.edge} ${o.kind} ${o.a.toFixed(0)} to ${o.b.toFixed(0)} m${o.q ? ', ' + o.q + ' m3/s' : ''}`).join('; '));
  // the window turned a quarter: the model's west side is now the window's north (rotation -90 degrees points the flow south)
  const wr = { cx: 200, cy: 112.5, length: 225, width: 400, rotation: -Math.PI / 2 }, opr = SURFACE.openings(m, wr);
  const ar = opr.find(o => o.name === 'inflow') || {};
  check(ar.edge === 'S' && Math.abs(ar.a - 75) < 1e-6 && Math.abs(ar.b - 165) < 1e-6 && SURFACE.openings(m, { cx: 200, cy: 112.5, length: 100, width: 56.25, rotation: 0 }).length === 0,
    'the openings follow the window: turned, the same marker lies on another edge; a window away from the markers has none', `turned a quarter the inflow is on ${ar.edge}, ${ar.a && ar.a.toFixed(0)} to ${ar.b && ar.b.toFixed(0)} m`);
}

// 8c. a section cut (for the flume): across a valley z = 2 + 0.01 x - 3 exp(-((y - 100) / 20)^2), from (50, 0) to (50, 200)
//     and along a diagonal; off the model's edge the section has no ground
{
  const f = (x, y) => 2 + 0.01 * x - 3 * Math.exp(-Math.pow((y - 100) / 20, 2));
  const m = SURFACE.parseOBJ(gridOBJ(f, 0, 300, 0, 200, 150, 100, { tri: true }) + '\no pier\nv 40 90 0\nv 60 90 0\nv 60 110 0\nv 40 110 0\nv 40 90 9\nv 60 90 9\nv 60 110 9\nv 40 110 9\nf -4 -3 -2 -1');
  const sec = SURFACE.section(m, [50, 0], [50, 200], 200); let e = 0, lowAt = 0;
  for (let k = 0; k < 200; k++) { e = Math.max(e, Math.abs(sec.z[k] - f(50, sec.s[k]))); if (sec.z[k] < sec.z[lowAt]) lowAt = k; }
  const dg = SURFACE.section(m, [0, 0], [300, 200], 100); let e2 = 0;
  for (let k = 0; k < 100; k++) e2 = Math.max(e2, Math.abs(dg.z[k] - f(dg.s[k] * 300 / dg.length, dg.s[k] * 200 / dg.length)));
  const off = SURFACE.section(m, [250, 100], [350, 100], 10);
  check(Math.abs(sec.length - 200) < 1e-9 && e < 0.01 && Math.abs(sec.s[lowAt] - 100) < 1 && Math.abs(dg.length - Math.hypot(300, 200)) < 1e-9 && e2 < 0.01
        && off.z[0] === off.z[0] && !(off.z[9] === off.z[9]),
    'a section cut follows the ground along its line, at its real length, the structures left out, and has no ground past the model\'s edge',
    `across the valley: 200 m, worst ${e.toFixed(4)} m, lowest at ${sec.s[lowAt].toFixed(1)} m (${sec.z[lowAt].toFixed(2)} m, the pier's 9 m not in it); diagonal ${dg.length.toFixed(1)} m, worst ${e2.toFixed(4)} m; past the edge: ${Array.from(off.z).filter(v => v === v).length} of 10 points have ground`);
}

// 9. a large mesh: half a million triangles in a few seconds
{
  const f = (x, y) => Math.sin(x / 30) + Math.cos(y / 20);
  const text = gridOBJ(f, 0, 400, 0, 225, 600, 420, { tri: true });
  const t0 = Date.now(), m = SURFACE.parseOBJ(text), t1 = Date.now(), w = SURFACE.fitWindow(m), g = SURFACE.heightGrid(m, w, NX, NY), t2 = Date.now();
  check(m.counts.triangles === 504000 && g.covered === 1 && worst(g, w, f) < 0.01 && t2 - t0 < 15000, 'half a million triangles read and gridded', `${(text.length / 1e6).toFixed(0)} MB, parse ${t1 - t0} ms, grid ${t2 - t1} ms`);
}

// 10. the wireframe: the faces as modelled. A 2 by 1 grid of 10 m quads has 7 edges; each quad is two triangles
//     whose shared diagonal is not an edge of the model, and the edge the two quads share comes twice.
{
  const text = ['o ground', 'v 0 0 0', 'v 10 0 0', 'v 20 0 0', 'v 0 10 0', 'v 10 10 0', 'v 20 10 0', 'f 1 2 5 4', 'f 2 3 6 5'].join('\n');
  const m = SURFACE.parseOBJ(text), win = { cx: 10, cy: 5, length: 20, width: 10, rotation: 0 }, w = SURFACE.wireframe(m, win);
  const diag = Array.from({ length: w.n }, (_, k) => Math.abs(w.segs[k * 4] - w.segs[k * 4 + 2]) > 1e-6 && Math.abs(w.segs[k * 4 + 1] - w.segs[k * 4 + 3]) > 1e-6).filter(Boolean).length;
  const half = SURFACE.wireframe(m, { cx: 5, cy: 5, length: 9, width: 10, rotation: 0 });      // the east quad lies off this window
  const tri = SURFACE.wireframe(SURFACE.parseOBJ('o ground\nv 0 0 0\nv 10 0 0\nv 0 10 0\nf 1 2 3'), win);
  check(m.groups[0].edges.length === 4 && w.n === 8 && diag === 0 && Math.abs(w.meanLength - 10) < 1e-6 && half.n === 4 && tri.n === 3 && !w.tooMany
        && SURFACE.wireframe(m, win, { max: 5 }).tooMany,
        'the wireframe is the faces as modelled: a quad\'s diagonal is left out, faces off the window are left out, a triangle keeps its three edges',
        `${w.n} segments for two quads (7 edges, the shared one twice), ${diag} diagonals, mean ${w.meanLength} m; ${half.n} in a window over one quad; ${tri.n} for a triangle`);
}

console.log(failures ? `\nSURFACE FAIL — ${failures} check(s)` : `\nSURFACE PASS — ${passes} checks`);
process.exit(failures ? 1 : 0);
