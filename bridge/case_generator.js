/*
 * Sediment Sim → OpenFOAM case generator (JS port of bridge/case_generator.py)
 * Generates a complete OpenFOAM case directory client-side, so the app can
 * "export case" (download a ZIP) instead of "bake" (call a Python server).
 *
 * UMD: works in Node (module.exports) and the browser (window.SedimentCaseGenerator).
 */
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.SedimentCaseGenerator = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ── Domain mapping ──
  // The channel is always DOMAIN_W long. Its width follows the canvas: one scale factor maps
  // canvas pixels to metres in both directions (see domainFor), so the case has the shape of
  // the drawn scene at any window size. On the reference canvas (1280 x 577) 1 px = 0.01 m and
  // the domain is 12.8 x 5.77 m. (This once used the reference scale for the obstacles whatever
  // the canvas, and rescaled only the bed.)
  const CANVAS_W = 1280;
  const CANVAS_H = 577;
  const SCALE = 0.01;            // 1 px = 0.01 m on the reference canvas
  const DOMAIN_W = CANVAS_W * SCALE; // 12.8 m
  const DOMAIN_H = CANVAS_H * SCALE; // 5.77 m on the reference canvas
  const DOMAIN_D = 2.0;          // channel depth (m) — deep enough for bed relief
  const NX_BG = 200;
  const NY_BG = 110;
  const NZ_BG = 32;
  const MAX_BED_RELIEF = 0.5;    // full design-strip elevation (px) -> physical bed relief (m)
  const DESIGN_STRIP_PX = 160;   // bed design strip height in canvas px
  const NX_STL = 100;            // bed STL grid (coarser than CFD mesh -> smaller export)
  const NY_STL = 55;

  // The case's geometry for a canvas of width x height px: the scale, the domain, the mesh
  // counts across it (cells keep their reference size), and the one mapping from canvas
  // pixels (y down) to domain metres (y up).
  function domainFor(width, height) {
    const cw = width > 0 ? width : CANVAS_W, ch = height > 0 ? height : CANVAS_H;
    const s = DOMAIN_W / cw;
    const h = ch * s;
    return {
      canvasW: cw, canvasH: ch, s: s, w: DOMAIN_W, h: h, d: DOMAIN_D,
      nx: NX_BG, ny: Math.max(4, Math.round(NY_BG * h / DOMAIN_H)), nz: NZ_BG,
      nxStl: NX_STL, nyStl: Math.max(2, Math.round(NY_STL * h / DOMAIN_H)),
      toDomain: function (x, y) { return [x * s, (ch - y) * s]; },
    };
  }

  // ── Number formatting (Python-compatible) ──
  // Python "%.6e"  →  mantissa d.dddddd, exponent e±XX (sign always, 2+ digits)
  function fmtE(x) {
    if (x === 0) return '0.000000e+00';
    if (!isFinite(x)) return String(x);
    const s = x.toExponential(6);       // "1.234568e-7" | "1.000000e+0"
    const e = s.indexOf('e');
    const mant = s.slice(0, e);
    const exp = s.slice(e + 1);         // "-7" | "+0" | "+3"
    const sign = exp[0] === '-' ? '-' : '+';
    const mag = exp[0] === '-' ? exp.slice(1) : exp.slice(1);
    const magPadded = mag.padStart(2, '0');
    return mant + 'e' + sign + magPadded;
  }

  function fmtF(x, d) { return x.toFixed(d); }   // Python "%.4f" etc.

  function fmt2(x) { return x.toFixed(2); }

  // ── OpenFOAM file headers ──
  const HDR_V1912 = '/*--------------------------------*- C++ -*----------------------------------*\\\n' +
    '| =========                 |                                                 |\n' +
    '| \\\\      /  F ield         | OpenFOAM: The Open Source CFD Toolbox           |\n' +
    '|  \\\\    /   O peration     | Version:  v1912                                 |\n' +
    '|   \\\\  /    A nd           | Website:  www.openfoam.com                      |\n' +
    '|    \\\\/     M anipulation  |                                                 |\n' +
    '\\*---------------------------------------------------------------------------*/\n';

  const HDR_V14 = '/*--------------------------------*- C++ -*----------------------------------*\\\n' +
    '| =========                 |                                                 |\n' +
    '| \\\\      /  F ield         | OpenFOAM: The Open Source CFD Toolbox           |\n' +
    '|  \\\\    /   O peration     | Version:  v14                                   |\n' +
    '|   \\\\  /    A nd           | Website:  www.openfoam.org                      |\n' +
    '|    \\\\/     M anipulation  |                                                 |\n' +
    '\\*---------------------------------------------------------------------------*/\n';

  const FOAM_SEP = '// * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * //\n';

  function foamFile(header, className, objectName) {
    return header +
      'FoamFile\n' +
      '{\n' +
      '    version     2.0;\n' +
      '    format      ascii;\n' +
      '    class       ' + className + ';\n' +
      '    object      ' + objectName + ';\n' +
      '}\n' +
      FOAM_SEP;
  }

  // ── STL generation ──
  function addTri(triangles, v1, v2, v3, nx, ny, nz) {
    triangles.push(
      '  facet normal ' + fmtE(nx) + ' ' + fmtE(ny) + ' ' + fmtE(nz) + '\n' +
      '    outer loop\n' +
      '      vertex ' + fmtE(v1[0]) + ' ' + fmtE(v1[1]) + ' ' + fmtE(v1[2]) + '\n' +
      '      vertex ' + fmtE(v2[0]) + ' ' + fmtE(v2[1]) + ' ' + fmtE(v2[2]) + '\n' +
      '      vertex ' + fmtE(v3[0]) + ' ' + fmtE(v3[1]) + ' ' + fmtE(v3[2]) + '\n' +
      '    endloop\n' +
      '  endfacet\n'
    );
  }

  function stlCircle(cx, cy, r, zMin, zMax, nSegments) {
    nSegments = nSegments || 32;
    const tris = [];
    const angles = [];
    for (let i = 0; i < nSegments; i++) angles.push(2 * Math.PI * i / nSegments);

    // side faces
    for (let i = 0; i < nSegments; i++) {
      const a0 = angles[i], a1 = angles[(i + 1) % nSegments];
      const x0 = cx + r * Math.cos(a0), y0 = cy + r * Math.sin(a0);
      const x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1);
      const nx = Math.cos((a0 + a1) / 2), ny = Math.sin((a0 + a1) / 2);
      addTri(tris, [x0, y0, zMin], [x1, y1, zMin], [x1, y1, zMax], nx, ny, 0);
      addTri(tris, [x0, y0, zMin], [x1, y1, zMax], [x0, y0, zMax], nx, ny, 0);
    }

    // caps
    for (const [z, nz] of [[zMin, -1.0], [zMax, 1.0]]) {
      for (let i = 1; i < nSegments - 1; i++) {
        const x0 = cx + r * Math.cos(angles[0]), y0 = cy + r * Math.sin(angles[0]);
        const xi = cx + r * Math.cos(angles[i]), yi = cy + r * Math.sin(angles[i]);
        const xj = cx + r * Math.cos(angles[i + 1]), yj = cy + r * Math.sin(angles[i + 1]);
        if (nz > 0) addTri(tris, [x0, y0, z], [xj, yj, z], [xi, yi, z], 0, 0, nz);
        else addTri(tris, [x0, y0, z], [xi, yi, z], [xj, yj, z], 0, 0, nz);
      }
    }

    const name = 'circle_' + fmt2(cx) + '_' + fmt2(cy);
    return 'solid ' + name + '\n' + tris.join('') + 'endsolid ' + name + '\n';
  }

  function stlRect(cx, cy, halfW, halfH, rotDeg, zMin, zMax) {
    const corners = [[-halfW, -halfH], [halfW, -halfH], [halfW, halfH], [-halfW, halfH]];
    const rad = rotDeg * Math.PI / 180;
    const cosA = Math.cos(rad), sinA = Math.sin(rad);
    const rotated = corners.map(function (c) {
      return [cx + c[0] * cosA - c[1] * sinA, cy + c[0] * sinA + c[1] * cosA];
    });
    const tris = [];

    // side faces
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      const x0 = rotated[i][0], y0 = rotated[i][1];
      const x1 = rotated[j][0], y1 = rotated[j][1];
      const dx = x1 - x0, dy = y1 - y0;
      const len = Math.sqrt(dx * dx + dy * dy);
      const nx = -dy / len, ny = dx / len;
      addTri(tris, [x0, y0, zMin], [x1, y1, zMin], [x1, y1, zMax], nx, ny, 0);
      addTri(tris, [x0, y0, zMin], [x1, y1, zMax], [x0, y0, zMax], nx, ny, 0);
    }

    // caps
    for (const [z, nz] of [[zMin, -1.0], [zMax, 1.0]]) {
      if (nz > 0) {
        addTri(tris, [rotated[0][0], rotated[0][1], z], [rotated[2][0], rotated[2][1], z], [rotated[1][0], rotated[1][1], z], 0, 0, nz);
        addTri(tris, [rotated[0][0], rotated[0][1], z], [rotated[3][0], rotated[3][1], z], [rotated[2][0], rotated[2][1], z], 0, 0, nz);
      } else {
        addTri(tris, [rotated[0][0], rotated[0][1], z], [rotated[1][0], rotated[1][1], z], [rotated[2][0], rotated[2][1], z], 0, 0, nz);
        addTri(tris, [rotated[0][0], rotated[0][1], z], [rotated[2][0], rotated[2][1], z], [rotated[3][0], rotated[3][1], z], 0, 0, nz);
      }
    }

    const name = 'rect_' + fmt2(cx) + '_' + fmt2(cy);
    return 'solid ' + name + '\n' + tris.join('') + 'endsolid ' + name + '\n';
  }

  function stlPolygon(ptsM, zMin, zMax) {
    const n = ptsM.length;
    const tris = [];
    let cx = 0, cy = 0;
    for (const p of ptsM) { cx += p[0]; cy += p[1]; }
    cx /= n; cy /= n;

    // side faces
    for (let i = 0; i < n; i++) {
      const x0 = ptsM[i][0], y0 = ptsM[i][1];
      const x1 = ptsM[(i + 1) % n][0], y1 = ptsM[(i + 1) % n][1];
      const dx = x1 - x0, dy = y1 - y0;
      const len = Math.sqrt(dx * dx + dy * dy);
      if (len === 0) continue;
      let nx = -dy / len, ny = dx / len;
      const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
      if (nx * (mx - cx) + ny * (my - cy) < 0) { nx = -nx; ny = -ny; }
      addTri(tris, [x0, y0, zMin], [x1, y1, zMin], [x1, y1, zMax], nx, ny, 0);
      addTri(tris, [x0, y0, zMin], [x1, y1, zMax], [x0, y0, zMax], nx, ny, 0);
    }

    // caps
    for (const [z, nz] of [[zMin, -1.0], [zMax, 1.0]]) {
      for (let i = 0; i < n; i++) {
        const x0 = ptsM[i][0], y0 = ptsM[i][1];
        const x1 = ptsM[(i + 1) % n][0], y1 = ptsM[(i + 1) % n][1];
        if (nz > 0) addTri(tris, [cx, cy, z], [x0, y0, z], [x1, y1, z], 0, 0, nz);
        else addTri(tris, [cx, cy, z], [x1, y1, z], [x0, y0, z], 0, 0, nz);
      }
    }

    const name = 'poly_' + n;
    return 'solid ' + name + '\n' + tris.join('') + 'endsolid ' + name + '\n';
  }

  // ── Dictionary generators ──
  function blockMeshDict(dom) {
    const w = dom.w, h = dom.h, d = dom.d;
    const nx = dom.nx, ny = dom.ny, nz = dom.nz;
    return foamFile(HDR_V1912, 'dictionary', 'blockMeshDict') +
      '\n' +
      'scale 1;\n' +
      '\n' +
      'vertices\n' +
      '(\n' +
      '    (0 0 0)              // 0\n' +
      '    (' + fmtF(w, 4) + ' 0 0)        // 1\n' +
      '    (' + fmtF(w, 4) + ' ' + fmtF(h, 4) + ' 0)  // 2\n' +
      '    (0 ' + fmtF(h, 4) + ' 0)        // 3\n' +
      '    (0 0 ' + fmtF(d, 4) + ')        // 4\n' +
      '    (' + fmtF(w, 4) + ' 0 ' + fmtF(d, 4) + ')  // 5\n' +
      '    (' + fmtF(w, 4) + ' ' + fmtF(h, 4) + ' ' + fmtF(d, 4) + ') // 6\n' +
      '    (0 ' + fmtF(h, 4) + ' ' + fmtF(d, 4) + ')  // 7\n' +
      ');\n' +
      '\n' +
      'blocks\n' +
      '(\n' +
      '    hex (0 1 2 3 4 5 6 7) (' + nx + ' ' + ny + ' ' + nz + ') simpleGrading (1 1 1)\n' +
      ');\n' +
      '\n' +
      'edges\n' +
      '(\n' +
      ');\n' +
      '\n' +
      'boundary\n' +
      '(\n' +
      '    inlet\n' +
      '    {\n' +
      '        type patch;\n' +
      '        faces\n' +
      '        (\n' +
      '            (0 4 7 3)\n' +
      '        );\n' +
      '    }\n' +
      '    outlet\n' +
      '    {\n' +
      '        type patch;\n' +
      '        faces\n' +
      '        (\n' +
      '            (1 2 6 5)\n' +
      '        );\n' +
      '    }\n' +
      '    top\n' +
      '    {\n' +
      '        type wall;\n' +
      '        faces\n' +
      '        (\n' +
      '            (3 7 6 2)\n' +
      '        );\n' +
      '    }\n' +
      '    bottom\n' +
      '    {\n' +
      '        type wall;\n' +
      '        faces\n' +
      '        (\n' +
      '            (0 1 5 4)\n' +
      '        );\n' +
      '    }\n' +
      '    frontAndBack\n' +
      '    {\n' +
      '        type symmetry;\n' +
      '        faces\n' +
      '        (\n' +
      '            (0 3 2 1)\n' +
      '            (4 5 6 7)\n' +
      '        );\n' +
      '    }\n' +
      ');\n' +
      '\n' +
      'mergePatchPairs\n' +
      '(\n' +
      ');\n';
  }

  function controlDict(endTime, writeInterval) {
    return foamFile(HDR_V1912, 'dictionary', 'controlDict') +
      '\n' +
      'application     foamRun;\n' +
      '\n' +
      'startFrom       startTime;\n' +
      'startTime       0;\n' +
      'stopAt          endTime;\n' +
      'endTime         ' + endTime + ';\n' +
      'deltaT          1;\n' +
      '\n' +
      'writeControl    runTime;\n' +
      'writeInterval   ' + writeInterval + ';\n' +
      'purgeWrite      2;\n' +
      'writeFormat     ascii;\n' +
      'writePrecision  8;\n' +
      'writeCompression off;\n' +
      'timeFormat      general;\n' +
      'timePrecision   6;\n' +
      'runTimeModifiable false;\n';
  }

  function fvSchemes() {
    return foamFile(HDR_V1912, 'dictionary', 'fvSchemes') +
      '\n' +
      'ddtSchemes { default steadyState; }\n' +
      'gradSchemes { default Gauss linear; }\n' +
      'divSchemes\n' +
      '{\n' +
      '    default         none;\n' +
      '    div(phi,U)      bounded Gauss linearUpwind grad(U);\n' +
      '    div(phi,k)      bounded Gauss upwind;\n' +
      '    div(phi,epsilon) bounded Gauss upwind;\n' +
      '    div((nuEff*dev2(T(grad(U))))) Gauss linear;\n' +
      '}\n' +
      'laplacianSchemes { default Gauss linear corrected; }\n' +
      'interpolationSchemes { default linear; }\n' +
      'snGradSchemes { default corrected; }\n';
  }

  function fvSolution() {
    return foamFile(HDR_V1912, 'dictionary', 'fvSolution') +
      '\n' +
      'solvers\n' +
      '{\n' +
      '    p\n' +
      '    {\n' +
      '        solver          GAMG;\n' +
      '        tolerance       1e-6;\n' +
      '        relTol          0.01;\n' +
      '        smoother        GaussSeidel;\n' +
      '    }\n' +
      '    U\n' +
      '    {\n' +
      '        solver          smoothSolver;\n' +
      '        smoother        GaussSeidel;\n' +
      '        tolerance       1e-6;\n' +
      '        relTol          0.1;\n' +
      '    }\n' +
      '    k\n' +
      '    {\n' +
      '        solver          smoothSolver;\n' +
      '        smoother        GaussSeidel;\n' +
      '        tolerance       1e-7;\n' +
      '        relTol          0.1;\n' +
      '    }\n' +
      '    epsilon\n' +
      '    {\n' +
      '        solver          smoothSolver;\n' +
      '        smoother        GaussSeidel;\n' +
      '        tolerance       1e-7;\n' +
      '        relTol          0.1;\n' +
      '    }\n' +
      '}\n' +
      '\n' +
      'SIMPLE\n' +
      '{\n' +
      '    nNonOrthogonalCorrectors 0;\n' +
      '    pRefCell        0;\n' +
      '    pRefValue       0;\n' +
      '    residualControl\n' +
      '    {\n' +
      '        p               1e-4;\n' +
      '        U               1e-4;\n' +
      '        k               1e-4;\n' +
      '        epsilon         1e-4;\n' +
      '    }\n' +
      '}\n' +
      '\n' +
      'relaxationFactors\n' +
      '{\n' +
      '    fields { p 0.3; }\n' +
      '    equations { U 0.7; k 0.7; epsilon 0.7; }\n' +
      '}\n';
  }

  function turbulenceProperties() {
    return foamFile(HDR_V1912, 'dictionary', 'turbulenceProperties') +
      '\n' +
      'simulationType  RAS;\n' +
      '\n' +
      'RAS\n' +
      '{\n' +
      '    RASModel        kEpsilon;\n' +
      '    turbulence      on;\n' +
      '    printCoeffs     on;\n' +
      '}\n';
  }

  function momentumTransport() {
    return foamFile(HDR_V14, 'dictionary', 'momentumTransport') +
      '\n' +
      'simulationType  RAS;\n' +
      '\n' +
      'RAS\n' +
      '{\n' +
      '    model           kEpsilon;\n' +
      '    turbulence      on;\n' +
      '    printCoeffs     on;\n' +
      '}\n';
  }

  function transportProperties() {
    return foamFile(HDR_V1912, 'dictionary', 'transportProperties') +
      '\n' +
      'viscosityModel  constant;\ntransportModel  Newtonian;\n' +
      'nu              [0 2 -1 0 0 0 0] 1e-06;  // water\n';
  }

  function surfaceFeatureExtractDict() {
    return 'FoamFile { version 2.0; format ascii; class dictionary; object surfaceFeatureExtractDict; }\n\n' +
      '// No feature edges extracted\n';
  }

  // ── Boundary entries for the wall patches snappyHexMesh adds ──
  // walls: the patch names, obstacle0.. and bed. Every patch in the mesh needs an entry in
  // every field. (bed had none, so a case with a bed stopped at foamRun's first read.)
  function obstacleEntries(walls, bcType, bcValue) {
    const lines = [];
    for (let i = 0; i < walls.length; i++) {
      lines.push('    ' + walls[i]);
      lines.push('    {');
      if (bcValue) {
        lines.push('        type            ' + bcType + ';');
        lines.push('        value           ' + bcValue + ';');
      } else {
        lines.push('        type            ' + bcType + ';');
      }
      lines.push('    }');
    }
    return lines.join('\n');
  }

  function snappyHexMeshDict(obstacles, hasBed, loc) {
    const stlNames = [];
    for (let i = 0; i < obstacles.length; i++) {
      stlNames.push('    obstacle' + i + ' { type triSurfaceMesh; file "obstacle' + i + '.stl"; }');
    }
    if (hasBed) stlNames.push('    bed { type triSurfaceMesh; file "bed.stl"; }');
    const stlBlock = stlNames.length ? stlNames.join('\n') : '    // no obstacles';

    const refinementLines = [];
    for (let i = 0; i < obstacles.length; i++) {
      refinementLines.push('        obstacle' + i);
      refinementLines.push('        {');
      refinementLines.push('            level (2 2);');
      refinementLines.push('        }');
    }
    if (hasBed) {
      refinementLines.push('        bed');
      refinementLines.push('        {');
      refinementLines.push('            level (1 1);');
      refinementLines.push('        }');
    }
    const refinementBlock = refinementLines.length ? refinementLines.join('\n') : '        // none';

    return foamFile(HDR_V1912, 'dictionary', 'snappyHexMeshDict') +
      '\n' +
      'castellatedMesh true;\n' +
      'snap            true;\n' +
      'addLayers       false;\n' +
      '\n' +
      'geometry\n' +
      '{\n' +
      stlBlock + '\n' +
      '};\n' +
      '\n' +
      'castellatedMeshControls\n' +
      '{\n' +
      '    maxLocalCells 500000;\n' +
      '    maxGlobalCells 2000000;\n' +
      '    minRefinementCells 10;\n' +
      '    maxLoadUnbalance 0.10;\n' +
      '    nCellsBetweenLevels 3;\n' +
      '\n' +
      '    resolveFeatureAngle 30;\n' +
      '    planarAngle 30;\n' +
      '    allowFreeStandingZoneFaces true;\n' +
      '\n' +
      '    features ();\n' +
      '\n' +
      '    refinementRegions\n' +
      '    {\n' +
      '    }\n' +
      '\n' +
      '    refinementSurfaces\n' +
      '    {\n' +
      refinementBlock + '\n' +
      '    }\n' +
      '\n' +
      '    locationInMesh (' + fmtF(loc[0], 4) + ' ' + fmtF(loc[1], 4) + ' ' + fmtF(loc[2], 4) + ');\n' +
      '}\n' +
      '\n' +
      'snapControls\n' +
      '{\n' +
      '    nSmoothPatch 3;\n' +
      '    tolerance 2.0;\n' +
      '    nSolveIter 30;\n' +
      '    nRelaxIter 5;\n' +
      '    nFeatureSnapIter 10;\n' +
      '}\n' +
      '\n' +
      'addLayersControls\n' +
      '{\n' +
      '    layers\n' +
      '    {\n' +
      '    }\n' +
      '    relativeSizes true;\n' +
      '    expansionRatio 1.0;\n' +
      '    finalLayerThickness 0.3;\n' +
      '    minThickness 0.1;\n' +
      '    nGrow 0;\n' +
      '    featureAngle 60;\n' +
      '    nRelaxIter 5;\n' +
      '    nSmoothSurfaceNormals 1;\n' +
      '    nSmoothNormals 3;\n' +
      '    nSmoothThickness 10;\n' +
      '    maxFaceThicknessRatio 0.5;\n' +
      '    maxThicknessToMedialRatio 0.3;\n' +
      '    minMedianAxisAngle 90;\n' +
      '    nBufferCellsNoExtrude 0;\n' +
      '    nLayerIter 50;\n' +
      '}\n' +
      '\n' +
      'meshQualityControls\n' +
      '{\n' +
      '    maxNonOrtho 65;\n' +
      '    maxBoundarySkewness 20;\n' +
      '    maxInternalSkewness 4;\n' +
      '    maxConcave 80;\n' +
      '    minFlatness 0.5;\n' +
      '    minVol 1e-13;\n' +
      '    minTetQuality 1e-9;\n' +
      '    minArea -1;\n' +
      '    minTwist 0.02;\n' +
      '    minDeterminant 0.001;\n' +
      '    minFaceWeight 0.02;\n' +
      '    minVolRatio 0.01;\n' +
      '    minTriangleTwist -1;\n' +
      '    nSmoothScale 4;\n' +
      '    errorReduction 0.75;\n' +
      '}\n' +
      '\n' +
      'writeFlags (scalarLevels layerSets layerFields);\n' +
      'mergeTolerance 1e-6;\n';
  }

  // ── 0/ field generators ──
  function initialU(obstacles, uIn) {
    const obsU = obstacleEntries(obstacles, 'fixedValue', 'uniform (0 0 0)');
    const obsBlock = obsU ? '\n' + obsU + '\n' : '';
    return foamFile(HDR_V1912, 'volVectorField', 'U') +
      '\n' +
      'dimensions      [0 1 -1 0 0 0 0];\n' +
      '\n' +
      'internalField   uniform (' + uIn + ' 0 0);\n' +
      '\n' +
      'boundaryField\n' +
      '{\n' +
      '    inlet\n' +
      '    {\n' +
      '        type            fixedValue;\n' +
      '        value           uniform (' + uIn + ' 0 0);\n' +
      '    }\n' +
      '    outlet\n' +
      '    {\n' +
      '        type            zeroGradient;\n' +
      '    }\n' +
      '    top\n' +
      '    {\n' +
      '        type            slip;\n' +
      '    }\n' +
      '    bottom\n' +
      '    {\n' +
      '        type            slip;\n' +
      '    }\n' +
      '    frontAndBack\n' +
      '    {\n' +
      '        type symmetry;\n' +
      '    }' + obsBlock +
      '\n}\n';
  }

  function initialP(obstacles) {
    const obsP = obstacleEntries(obstacles, 'zeroGradient');
    const obsBlock = obsP ? '\n' + obsP + '\n' : '';
    return foamFile(HDR_V1912, 'volScalarField', 'p') +
      '\n' +
      'dimensions      [0 2 -2 0 0 0 0];\n' +
      '\n' +
      'internalField   uniform 0;\n' +
      '\n' +
      'boundaryField\n' +
      '{\n' +
      '    inlet\n' +
      '    {\n' +
      '        type            zeroGradient;\n' +
      '    }\n' +
      '    outlet\n' +
      '    {\n' +
      '        type            fixedValue;\n' +
      '        value           uniform 0;\n' +
      '    }\n' +
      '    top\n' +
      '    {\n' +
      '        type            slip;\n' +
      '    }\n' +
      '    bottom\n' +
      '    {\n' +
      '        type            slip;\n' +
      '    }\n' +
      '    frontAndBack\n' +
      '    {\n' +
      '        type symmetry;\n' +
      '    }' + obsBlock +
      '\n}\n';
  }

  function initialK(obstacles) {
    const obsK = obstacleEntries(obstacles, 'kqRWallFunction', 'uniform 0.001');
    const obsBlock = obsK ? '\n' + obsK : '';
    return foamFile(HDR_V1912, 'volScalarField', 'k') +
      '\n' +
      'dimensions      [0 2 -2 0 0 0 0];\n' +
      '\n' +
      'internalField   uniform 0.001;\n' +
      '\n' +
      'boundaryField\n' +
      '{\n' +
      '    inlet   { type fixedValue; value uniform 0.001; }\n' +
      '    outlet  { type zeroGradient; }\n' +
      '    top     { type kqRWallFunction; value uniform 0.001; }\n' +
      '    bottom  { type kqRWallFunction; value uniform 0.001; }\n' +
      '    frontAndBack { type symmetry; }' + obsBlock +
      '\n}\n';
  }

  function initialEpsilon(obstacles) {
    const obsE = obstacleEntries(obstacles, 'epsilonWallFunction', 'uniform 0.0001');
    const obsBlock = obsE ? '\n' + obsE : '';
    return foamFile(HDR_V1912, 'volScalarField', 'epsilon') +
      '\n' +
      'dimensions      [0 2 -3 0 0 0 0];\n' +
      '\n' +
      'internalField   uniform 0.0001;\n' +
      '\n' +
      'boundaryField\n' +
      '{\n' +
      '    inlet   { type fixedValue; value uniform 0.0001; }\n' +
      '    outlet  { type zeroGradient; }\n' +
      '    top     { type epsilonWallFunction; value uniform 0.0001; }\n' +
      '    bottom  { type epsilonWallFunction; value uniform 0.0001; }\n' +
      '    frontAndBack { type symmetry; }' + obsBlock +
      '\n}\n';
  }

  function initialNut(obstacles) {
    const obsN = obstacleEntries(obstacles, 'nutkWallFunction', 'uniform 0');
    const obsBlock = obsN ? '\n' + obsN : '';
    return foamFile(HDR_V1912, 'volScalarField', 'nut') +
      '\n' +
      'dimensions      [0 2 -1 0 0 0 0];\n' +
      '\n' +
      'internalField   uniform 0;\n' +
      '\n' +
      'boundaryField\n' +
      '{\n' +
      '    inlet   { type calculated; value uniform 0; }\n' +
      '    outlet  { type calculated; value uniform 0; }\n' +
      '    top     { type nutkWallFunction; value uniform 0; }\n' +
      '    bottom  { type nutkWallFunction; value uniform 0; }\n' +
      '    frontAndBack { type symmetry; }' + obsBlock +
      '\n}\n';
  }

  // ── Case assembly ──
  // state: { obstacles: [{type,x,y,w,h,rotation,points:[{x,y}]}], inflow, width, height }
  // Returns { files: [{path, content}], meta: {...} }
  function generateCase(state) {
    const obstacles = (state.obstacles || []).map(function (o) {
      return {
        type: o.type,
        x: o.x || 0, y: o.y || 0,
        w: o.w || 0, h: o.h || 0,
        size: o.size || 0,
        rotation: o.rotation || 0,
        top: Number.isFinite(o.top) ? o.top : null,
        points: (o.points && o.type === 'poly') ? o.points.map(function (p) { return { x: p.x, y: p.y }; }) : []
      };
    });

    // On a terrain (an imported surface, state.terrain) the case is the site at its real size: see terrainCase().
    const ter = state.terrain ? terrainCase(state, obstacles) : null;
    const nDrawn = obstacles.length;
    if (ter) for (const c of ter.closers) obstacles.push(c);      // the closed part of an inflow edge, as walls
    const dom = ter ? ter.dom : domainFor(state.width, state.height);

    // Bed (a drawn bed, a deposit, or both; or the terrain), carved by snappyHexMesh from bed.stl
    const bed = ter ? ter.bed : sceneBedHeights(state, dom);
    const hasBed = !!bed;
    let bedTop = 0;
    if (bed) for (const row of bed) for (const z of row) if (z > bedTop) bedTop = z;
    const loc = ter ? ter.loc : meshSeedPoint(obstacles, dom, bedTop);

    const files = [];
    const add = function (path, content) { files.push({ path: path, content: content }); };

    // system/
    add('system/controlDict', controlDict(1000, 100));
    add('system/fvSchemes', fvSchemes());
    add('system/fvSolution', fvSolution());
    add('system/blockMeshDict', blockMeshDict(dom));
    add('system/snappyHexMeshDict', snappyHexMeshDict(obstacles, hasBed, loc));
    add('system/surfaceFeatureExtractDict', surfaceFeatureExtractDict());

    // constant/
    add('constant/transportProperties', transportProperties());
    add('constant/turbulenceProperties', turbulenceProperties());
    add('constant/momentumTransport', momentumTransport());

    // constant/triSurface/ STL obstacles. An object's top is metres above the water surface
    // (the river's slider). One that stands above it goes through the lid, as every object
    // used to; one under it is carved to its height, so the water flows over it. (The lid is
    // rigid here too, so a wall across the channel cannot spill as the live model's dam does.)
    const zMin = -0.005;
    for (let i = 0; i < obstacles.length; i++) {
      const ob = obstacles[i];
      const zx = dom.zx || 1;                            // a terrain's mesh is made stretched upward (terrainCase)
      const zMax = (ob.top != null && ob.top < 0) ? Math.max(0.05, dom.d + ob.top * zx) : dom.d + 0.005 * Math.max(1, dom.d / DOMAIN_D);
      const c = dom.toDomain(ob.x, ob.y);
      let stl;
      if (ob.type === 'circle') {
        stl = stlCircle(c[0], c[1], (ob.w || ob.size) / 2 * dom.s, zMin, zMax);
      } else if (ob.type === 'poly') {
        stl = stlPolygon(polyWorldPoints(ob).map(function (p) { return dom.toDomain(p[0], p[1]); }), zMin, zMax);
      } else {
        // The canvas's y runs down, the domain's up: a rotation on the canvas is the same
        // angle the other way in the domain.
        stl = stlRect(c[0], c[1], (ob.w || ob.size) / 2 * dom.s, (ob.h || ob.size) / 2 * dom.s, -ob.rotation, zMin, zMax);
      }
      add('constant/triSurface/obstacle' + i + '.stl', stl);
    }

    // 0/ fields
    const uIn = ter ? String(+ter.uIn.toFixed(4)) : String(state.inflow != null ? state.inflow : 2.5);
    const walls = obstacles.map(function (o, i) { return 'obstacle' + i; }).concat(hasBed ? ['bed'] : []);
    add('0/U', initialU(walls, uIn));
    add('0/p', initialP(walls));
    add('0/k', initialK(walls));
    add('0/epsilon', initialEpsilon(walls));
    add('0/nut', initialNut(walls));

    // Bed files
    if (hasBed) {
      add('constant/triSurface/bed.stl', bedToSTL(bed, dom.w, dom.h));
      add('README.md', readmeMd(true) + (ter ? ter.readme : ''));
    } else {
      add('README.md', readmeMd(false));
    }

    // One command that runs the case, and the scene itself so the interface can open it again.
    add('Allrun', allrunSh(dom.zx || 1));
    if (ter && ter.roles) applyRoles(files, ter.roles);          // openings on other edges than west in, east out
    if (typeof state.sceneText === 'string' && state.sceneText) add('scene.json', state.sceneText);
    add('make_result.py', makeResultPy(dom));

    return {
      files: files,
      meta: {
        nx: dom.nx, ny: dom.ny, nz: dom.nz,
        domainW: dom.w, domainH: dom.h, domainD: dom.d / (dom.zx || 1), scale: dom.s,
        locationInMesh: loc,
        nObstacles: nDrawn,
        hasBed: hasBed,
        terrain: ter ? ter.meta : null
      }
    };
  }

  // ── Minimal ZIP writer (STORE, no compression) ──
  const CRC_TABLE = (function () {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
    // fallback (Node < 11 / old browsers)
    const bytes = [];
    for (let i = 0; i < str.length; i++) {
      let code = str.codePointAt(i);
      if (code < 0x80) bytes.push(code);
      else if (code < 0x800) { bytes.push(0xC0 | (code >> 6), 0x80 | (code & 63)); }
      else if (code < 0x10000) { bytes.push(0xE0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63)); }
      else { bytes.push(0xF0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63)); i++; }
    }
    return new Uint8Array(bytes);
  }

  // files: [{path, content}] → Uint8Array (valid ZIP)
  function buildZip(files) {
    const enc = utf8Bytes;
    const chunks = [];
    const central = [];
    let offset = 0;

    for (const f of files) {
      const nameBytes = enc(f.path);
      const dataBytes = enc(f.content);
      const crc = crc32(dataBytes);
      const size = dataBytes.length;

      // Local file header
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true);
      lh.setUint16(4, 20, true);         // version needed
      lh.setUint16(6, 0x0800, true);     // UTF-8 flag
      lh.setUint16(8, 0, true);          // method = store
      lh.setUint16(10, 0, true);         // mod time
      lh.setUint16(12, 0x0021, true);    // mod date (1980-01-01)
      lh.setUint32(14, crc, true);
      lh.setUint32(18, size, true);      // compressed size
      lh.setUint32(22, size, true);      // uncompressed size
      lh.setUint16(26, nameBytes.length, true);
      lh.setUint16(28, 0, true);         // extra length

      chunks.push(new Uint8Array(lh.buffer), nameBytes, dataBytes);

      // Central directory entry
      const cd = new DataView(new ArrayBuffer(46));
      cd.setUint32(0, 0x02014b50, true);
      cd.setUint16(4, 20, true);         // version made by
      cd.setUint16(6, 20, true);         // version needed
      cd.setUint16(8, 0x0800, true);     // flags
      cd.setUint16(10, 0, true);         // method
      cd.setUint16(12, 0, true);         // mod time
      cd.setUint16(14, 0x0021, true);    // mod date
      cd.setUint32(16, crc, true);
      cd.setUint32(20, size, true);
      cd.setUint32(24, size, true);
      cd.setUint16(28, nameBytes.length, true);
      cd.setUint16(30, 0, true);         // extra len
      cd.setUint16(32, 0, true);         // comment len
      cd.setUint16(34, 0, true);         // disk number
      cd.setUint16(36, 0, true);         // internal attrs
      cd.setUint32(38, 0, true);         // external attrs
      cd.setUint32(42, offset, true);    // local header offset

      central.push(new Uint8Array(cd.buffer), nameBytes);

      offset += 30 + nameBytes.length + size;
    }

    const centralStart = offset;
    let centralSize = 0;
    for (const c of central) centralSize += c.length;

    // End of central directory
    const eocd = new DataView(new ArrayBuffer(22));
    eocd.setUint32(0, 0x06054b50, true);
    eocd.setUint16(4, 0, true);
    eocd.setUint16(6, 0, true);
    eocd.setUint16(8, files.length, true);
    eocd.setUint16(10, files.length, true);
    eocd.setUint32(12, centralSize, true);
    eocd.setUint32(16, centralStart, true);
    eocd.setUint16(20, 0, true);

    const all = [].concat(chunks, central, [new Uint8Array(eocd.buffer)]);
    const total = all.reduce(function (s, a) { return s + a.length; }, 0);
    const out = new Uint8Array(total);
    let p = 0;
    for (const a of all) { out.set(a, p); p += a.length; }
    return out;
  }

  // ── Bed heightfield (port of displace_bed.profile_to_heights) ──
  // bed_profile: [{x,z}] px; bed_xsections: [{x, points:[{y,z}]}]
  // heightsPng: 2D [ny][nx] in [0..1] (optional, decoded from depo PNG)
  // Returns [ny][nx] heights in meters.
  // ── The bed, as the interface has it ──
  // The same bed the page's flow sees: the drawn long profile with each station's cross-section
  // (computeUserBedZ / getStationZ in index.html, ported here), held to the river's 0..160 px
  // relief, plus the deposit grid (depoZ). A station with no cross-section is flat across, and
  // the bed fades between neighbouring stations, as on the page. Returns [ny][nx] heights in
  // metres at the STL nodes (row 0 is the domain's y = 0, the canvas's bottom edge), or null
  // when there is neither a drawn bed nor any deposit.
  // (This once interpolated only between stations that had a cross-section, holding a single
  // section along the whole channel; did not flip y; and read the deposit from the brightness
  // of the top-left 100 x 55 pixels of the deposit image.)
  const BED_RELIEF_MAX_PX = 160;   // the river's clamp on the drawn bed (model.js)
  function stationZ(station, sections, y) {
    const xs = sections.find(function (q) { return q.x === station.x; });
    if (!xs || !xs.points || xs.points.length < 2) return station.z;
    const pts = xs.points.slice().sort(function (a, b) { return a.y - b.y; });
    if (y <= pts[0].y) return station.z + pts[0].z;
    if (y >= pts[pts.length - 1].y) return station.z + pts[pts.length - 1].z;
    for (let k = 0; k < pts.length - 1; k++) {
      if (pts[k].y <= y && y <= pts[k + 1].y) {
        const t = (y - pts[k].y) / (pts[k + 1].y - pts[k].y);
        return station.z + pts[k].z + t * (pts[k + 1].z - pts[k].z);
      }
    }
    return station.z;
  }
  function userBedZ(stations, sections, x, y) {
    if (stations.length < 2) return 0;
    if (x <= stations[0].x) return stationZ(stations[0], sections, y);
    const last = stations[stations.length - 1];
    if (x >= last.x) return stationZ(last, sections, y);
    for (let k = 0; k < stations.length - 1; k++) {
      const a = stations[k], b = stations[k + 1];
      if (a.x <= x && x <= b.x) {
        const t = b.x > a.x ? (x - a.x) / (b.x - a.x) : 0;
        const za = stationZ(a, sections, y);
        return za + t * (stationZ(b, sections, y) - za);
      }
    }
    return 0;
  }
  function depositZ(dep, x, y) {
    if (!dep || !dep.grid || !(dep.gw > 1) || !(dep.gh > 1)) return 0;
    const cell = dep.cell || 4;
    // Clamped to the grid, so the domain's edges carry the deposit next to them.
    const fx = Math.min(dep.gw - 1, Math.max(0, x / cell - 0.5));
    const fy = Math.min(dep.gh - 1, Math.max(0, y / cell - 0.5));
    const i = Math.min(dep.gw - 2, Math.floor(fx)), j = Math.min(dep.gh - 2, Math.floor(fy));
    const tx = fx - i, ty = fy - j, g = dep.grid, W = dep.gw;
    const a = g[j * W + i], b = g[j * W + i + 1], c = g[(j + 1) * W + i], d = g[(j + 1) * W + i + 1];
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  }
  function sceneBedHeights(state, dom) {
    const stations = (state.bed_profile || []).slice().sort(function (a, b) { return a.x - b.x; });
    const sections = state.bed_xsections || [];
    const dep = state.deposit || null;
    let anyDeposit = false;
    if (dep && dep.grid) for (let k = 0; k < dep.grid.length; k++) if (dep.grid[k] > 0) { anyDeposit = true; break; }
    if (stations.length < 2 && !anyDeposit) return null;
    const mPerPx = MAX_BED_RELIEF / DESIGN_STRIP_PX;   // bed units -> metres of relief
    const nx = dom.nxStl, ny = dom.nyStl, bed = [];
    for (let j = 0; j < ny; j++) {
      const y = dom.canvasH - j * dom.canvasH / (ny - 1);  // node j sits at domain y = j * h / (ny - 1)
      const row = [];
      for (let i = 0; i < nx; i++) {
        const x = i * dom.canvasW / (nx - 1);
        const z = Math.min(BED_RELIEF_MAX_PX, Math.max(0, userBedZ(stations, sections, x, y))) + depositZ(dep, x, y);
        row.push(z * mPerPx);
      }
      bed.push(row);
    }
    return bed;
  }

  // ── The point snappyHexMesh keeps the mesh around ──
  // snappyHexMesh keeps the region that holds locationInMesh. Fixed at the domain centre, an
  // obstacle drawn there made it keep only the inside of the obstacle: no inlet, no outlet,
  // and checkMesh still said OK. The point is now looked for from the inlet end, clear of every
  // obstacle by two background cells and above the bed; if there is none the export fails.
  function polyWorldPoints(ob) {
    const a = (ob.rotation || 0) * Math.PI / 180, cosA = Math.cos(a), sinA = Math.sin(a);
    return (ob.points || []).map(function (p) { return [ob.x + p.x * cosA - p.y * sinA, ob.y + p.x * sinA + p.y * cosA]; });
  }
  function nearObstacle(ob, x, y, m) {
    const dx = x - ob.x, dy = y - ob.y;
    if (ob.type === 'circle') return Math.hypot(dx, dy) < (ob.w || ob.size) / 2 + m;
    if (ob.type === 'poly') {
      const pts = polyWorldPoints(ob);
      let inside = false;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];
        if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
        const ex = xj - xi, ey = yj - yi, L2 = ex * ex + ey * ey;
        const t = L2 > 0 ? Math.max(0, Math.min(1, ((x - xi) * ex + (y - yi) * ey) / L2)) : 0;
        if (Math.hypot(x - (xi + t * ex), y - (yi + t * ey)) < m) return true;
      }
      return inside;
    }
    const a = (ob.rotation || 0) * Math.PI / 180;
    const lx = dx * Math.cos(a) + dy * Math.sin(a), ly = -dx * Math.sin(a) + dy * Math.cos(a);
    return Math.abs(lx) < (ob.w || ob.size) / 2 + m && Math.abs(ly) < (ob.h || ob.size) / 2 + m;
  }
  function meshSeedPoint(obstacles, dom, bedTop) {
    if (bedTop > dom.d - 0.1) throw new Error('the bed fills the channel (' + bedTop.toFixed(2) + ' m of ' + dom.d + ' m)');
    const z = (bedTop + dom.d) / 2;
    const m = 2 * (dom.w / dom.nx) / dom.s;            // two background cells, in canvas px
    const xs = [0.03, 0.06, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.97];
    const ys = [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8, 0.1, 0.9, 0.05, 0.95];
    for (const fx of xs) for (const fy of ys) {
      const x = fx * dom.canvasW, y = fy * dom.canvasH;
      if (!obstacles.some(function (ob) { return nearObstacle(ob, x, y, m); })) {
        const p = dom.toDomain(x, y);
        return [p[0], p[1], z];
      }
    }
    throw new Error('no point in the channel is clear of the obstacles, so the mesh has nowhere to start');
  }

  // ── The sides of the box doing other work than usual ──
  // The files are written for the river: patch inlet (the west side) an inlet, outlet (the east) an outlet, top
  // and bottom (north and south) slip walls. roles gives each of the four its work on a terrain with other
  // openings: { kind: 0 closed, 1 inflow, 2 outflow, vec: the inflow's velocity (x, y) }. Their entries in
  // blockMeshDict, 0/U, p, k, epsilon and nut are rewritten, and Allrun's check for an empty patch looks at
  // the open ones.
  function applyRoles(files, roles) {
    const names = ['inlet', 'outlet', 'top', 'bottom'];
    const entry = {
      U: function (r) { return r.kind === 1 ? '        type            fixedValue;\n        value           uniform (' + (+r.vec[0].toFixed(4)) + ' ' + (+r.vec[1].toFixed(4)) + ' 0);\n' : (r.kind === 2 ? '        type            zeroGradient;\n' : '        type            slip;\n'); },
      p: function (r) { return r.kind === 1 ? '        type            zeroGradient;\n' : (r.kind === 2 ? '        type            fixedValue;\n        value           uniform 0;\n' : '        type            slip;\n'); },
      k: function (r) { return r.kind === 1 ? '{ type fixedValue; value uniform 0.001; }' : (r.kind === 2 ? '{ type zeroGradient; }' : '{ type kqRWallFunction; value uniform 0.001; }'); },
      epsilon: function (r) { return r.kind === 1 ? '{ type fixedValue; value uniform 0.0001; }' : (r.kind === 2 ? '{ type zeroGradient; }' : '{ type epsilonWallFunction; value uniform 0.0001; }'); },
      nut: function (r) { return r.kind ? '{ type calculated; value uniform 0; }' : '{ type nutkWallFunction; value uniform 0; }'; },
    };
    for (const f of files) {
      const field = f.path.indexOf('0/') === 0 ? f.path.slice(2) : null;
      for (const n of names) {
        const r = roles[n];
        if (field === 'U' || field === 'p') f.content = f.content.replace(new RegExp('(    ' + n + '\\n    \\{\\n)[\\s\\S]*?(    \\}\\n)'), function (m, a, b) { return a + entry[field](r) + b; });
        else if (field && entry[field]) f.content = f.content.replace(new RegExp('(    ' + n + '\\s+)\\{[^\\n]*\\}'), function (m, a) { return a + entry[field](r); });
        else if (f.path === 'system/blockMeshDict') f.content = f.content.replace(new RegExp('(    ' + n + '\\n    \\{\\n        type )\\w+;'), function (m, a) { return a + (r.kind ? 'patch' : 'wall') + ';'; });
      }
      if (f.path === 'Allrun') f.content = f.content.replace('for patch in inlet outlet; do', 'for patch in ' + names.filter(function (n) { return roles[n].kind; }).join(' ') + '; do')
        .replace('the mesh has no $patch: an obstacle closes the channel off', 'the mesh has no $patch (one of the open sides): land or an obstacle closes it off');
    }
  }

  // ── A terrain: the site at its real size ──
  // state.terrain is what the river saves with the scene: { z (millimetres at the nx x ny flow cells, row 0
  // the window's north edge, null where the model has no ground), nx, ny, cell (m), level, levelUp,
  // discharge, inflow }. The canvas is those cells and a ring of one more cell round them.
  //   - The box is the canvas at the terrain's scale, its top (the rigid lid) at the water level, its floor
  //     0.3 m under the lowest ground: z in the case = elevation - floor.
  //   - bed.stl is the terrain with the deposit on it. Ground above the water, and ground the model lacks,
  //     stands 15% of the depth (at least 0.3 m) above the lid, so the surface cuts the lid at the shore and
  //     snappyHexMesh leaves the land out.
  //   - The mesh starts in the deepest water that is clear of the objects, half-way down.
  //   - The inlet runs at discharge / wetted inflow section (m/s), or at the page's inflow speed with no
  //     discharge set.
  //   - A sloping water surface (levelUp): the lid of a box is level, so the case is drawn in depth under
  //     the surface. Every height is taken down by what the surface stands above the outflow's level at
  //     that point, which leaves the depth right everywhere and tilts the ground by the surface's slope
  //     (a few millimetres in a metre on a river).
  //   - An inflow through part of the edge (inflow): the rest of the inflow edge is closed with wall
  //     slabs across the inlet plane, and the inlet's speed is the discharge over the open part.
  function terrainCase(state, obstacles) {
    const T = state.terrain, nx = T.nx, ny = T.ny;
    const cw = state.width > 0 ? state.width : CANVAS_W, ch = state.height > 0 ? state.height : CANVAS_H;
    const s = T.cell * (nx + 2) / cw;                     // metres to a canvas px
    let lo = Infinity, hi = -Infinity;
    for (let k = 0; k < T.z.length; k++) { const v = T.z[k]; if (v == null) continue; if (v < lo) lo = v; if (v > hi) hi = v; }
    if (!isFinite(lo)) throw new Error('the terrain has no ground');
    lo /= 1000; hi /= 1000;
    const level = +T.level, up = T.levelUp == null ? level : +T.levelUp, sloped = Math.abs(up - level) > 1e-6;
    // what the water surface stands above the outflow's level over cell column i (0 .. nx - 1), as the river has it
    // (or, where the river worked the surface out, T.surface: its height at every cell in millimetres, null
    // where the cell is dry, which is then land whatever its ground)
    const surf = Array.isArray(T.surface) && T.surface.length === nx * ny ? T.surface : null;
    const rise = function (i, j) {
      if (surf) { const v = surf[Math.min(nx - 1, Math.max(0, i)) + nx * Math.min(ny - 1, Math.max(0, j))]; return v == null ? NaN : v / 1000 - level; }
      return (up - level) * (1 - (Math.min(nx - 1, Math.max(0, i)) + 0.5) / nx);
    };
    // the lowest ground in depth space (ground less the rise of the surface over it)
    let loD = Infinity;
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const v = T.z[i + nx * j], r = rise(i, j); if (v != null && r === r && v / 1000 - r < loD) loD = v / 1000 - r; }
    const floor = loD - 0.3, d = level - floor;
    if (!(level - loD > 0.05)) throw new Error('the water level (' + level + ' m) is under the lowest ground (' + lo.toFixed(2) + ' m)');
    // A site is hundreds of metres across and a few deep. Meshed as it is, the cells are flat plates (2 m by
    // 0.2 m on a 400 m lagoon site) that snappyHexMesh cannot fit to a sloping bed: 29,000 illegal faces,
    // 2026-12-10. So the case is meshed stretched upward by zx, enough for cells as tall as they are wide,
    // and Allrun squashes the finished mesh back (transformPoints) before the run. Everything below that
    // goes into the mesh (the box, bed.stl, the objects, the seed) is in stretched z. On that site, after
    // the squash, checkMesh counts 139 skew faces at half that stretch, 92 at this one, 57 at twice it
    // (where a second check, non-orthogonality, also fails).
    const zx = Math.max(1, Math.round((cw * s / NX_BG) / (d / NZ_BG)));
    const land = d + Math.max(0.3, 0.15 * d);            // dry ground and missing ground, above the lid
    // Water thinner than two layers of the mesh cannot be meshed well (the bed runs along just under the lid:
    // 29,000 bad faces on a lagoon site, 2026-12-10) and carries next to none of the flow: it is left out as land.
    const thin = Math.max(0.05, 2 * d / NZ_BG);
    const dom = {
      canvasW: cw, canvasH: ch, s: s, w: cw * s, h: ch * s, d: d * zx, zx: zx,
      nx: NX_BG, ny: Math.max(4, Math.round(NX_BG * ch / cw)), nz: NZ_BG,
      nxStl: 2 * nx + 1, nyStl: 2 * ny + 1,
      toDomain: function (x, y) { return [x * s, (ch - y) * s]; },
    };
    // the ground at a canvas point, m above the floor: bilinear between cell centres (cell (i, j), counted
    // from 1, has its centre at (i + 0.5) cells), the ring taking its neighbour's
    const cellPx = cw / (nx + 2), cellPy = ch / (ny + 2), mPerPx = MAX_BED_RELIEF / DESIGN_STRIP_PX;
    const at = function (a, b) { const v = T.z[a + nx * b], r = rise(a, b); return v == null || !(r === r) ? null : v / 1000 - r; };   // in depth space
    const ground = function (x, y) {
      const fx = Math.min(nx - 1, Math.max(0, x / cellPx - 1.5)), fy = Math.min(ny - 1, Math.max(0, y / cellPy - 1.5));
      const i = Math.min(nx - 2, Math.floor(fx)), j = Math.min(ny - 2, Math.floor(fy)), tx = fx - i, ty = fy - j;
      const q = [at(i, j), at(i + 1, j), at(i, j + 1), at(i + 1, j + 1)];
      if (q.some(function (v) { return v == null || level - v < thin; })) {
        // at the shore the nearest cell decides, so a dry cell is dry to its edge
        const v = at(Math.round(fx), Math.round(fy));
        if (v == null || level - v < thin) return land;
        return v - floor;
      }
      return (q[0] * (1 - tx) + q[1] * tx) * (1 - ty) + (q[2] * (1 - tx) + q[3] * tx) * ty - floor;
    };
    const dep = state.deposit || null, bed = [];
    for (let j = 0; j < dom.nyStl; j++) {
      const y = ch - j * ch / (dom.nyStl - 1), row = [];
      for (let i = 0; i < dom.nxStl; i++) {
        const x = i * cw / (dom.nxStl - 1), g = ground(x, y);
        row.push(zx * (g >= land ? land : Math.min(land, g + depositZ(dep, x, y) * mPerPx)));
      }
      bed.push(row);
    }
    // The openings (the river's terrain.openings: { edge, a, b, kind, q }, metres along an edge from its north end
    // on W and E and from its west end on N and S; with none, in across the west edge, through T.inflow if that is
    // set, and out across the east). In the case each edge of the box is one patch (inlet the west, outlet the
    // east, top the north, bottom the south), so an edge is an inlet, an outlet or a wall as a whole, and the
    // parts of an open edge that are not open are closed with wall slabs across its plane, two background cells
    // thick. An edge cannot be both an inlet and an outlet.
    const ops = Array.isArray(T.openings) && T.openings.length ? T.openings
      : [{ edge: 'W', kind: 'in', a: Array.isArray(T.inflow) ? +T.inflow[0] : null, b: Array.isArray(T.inflow) ? +T.inflow[1] : null, q: 0 }, { edge: 'E', kind: 'out', a: null, b: null, q: 0 }];
    const EDGE = { W: { patch: 'inlet', n: ny, vec: [1, 0] }, E: { patch: 'outlet', n: ny, vec: [-1, 0] }, N: { patch: 'top', n: nx, vec: [0, -1] }, S: { patch: 'bottom', n: nx, vec: [0, 1] } };
    const closers = [], edges = {}, thickPx = 2 * (cw * s / NX_BG) / s;
    const depthAt = function (e, k) { const v = e === 'W' ? at(0, k) : e === 'E' ? at(nx - 1, k) : e === 'N' ? at(k, 0) : at(k, ny - 1); return v == null ? 0 : level - v; };
    for (const e of ['W', 'E', 'N', 'S']) {
      const mine = ops.filter(function (o) { return o.edge === e; }), len = EDGE[e].n * T.cell;
      const role = { kind: 0, area: 0, width: 0, q: 0, hasQ: mine.length > 0, carry: 0, spans: [] };
      if (mine.some(function (o) { return o.kind === 'out'; }) && mine.some(function (o) { return o.kind !== 'out'; }))
        throw new Error('one edge of the site has both an inflow and an outflow: the OpenFOAM case can make an edge one or the other');
      if (mine.length) {
        role.kind = mine[0].kind === 'out' ? 2 : 1;
        for (const o of mine) {
          const a0 = o.a == null ? 0 : Math.max(0, Math.min(+o.a, o.b == null ? len : +o.b)), b0 = o.b == null ? len : Math.min(len, Math.max(o.a == null ? 0 : +o.a, +o.b));
          role.spans.push([a0, b0]); role.q += +o.q > 0 ? +o.q : 0; if (!(+o.q > 0)) role.hasQ = false;
        }
        role.spans.sort(function (p, q) { return p[0] - q[0]; });
        for (let k = 0; k < EDGE[e].n; k++) {
          const m = (k + 0.5) * T.cell; if (!role.spans.some(function (sp) { return m >= sp[0] && m <= sp[1]; })) continue;
          const h = depthAt(e, k); if (h >= thin) { role.area += h * T.cell; role.width += T.cell; role.carry += Math.pow(h, 5 / 3) * T.cell; }
        }
        // the closed parts of this edge, as slabs
        const pxOf = function (m) { return (1 + m / T.cell) * (e === 'W' || e === 'E' ? cellPy : cellPx); }, end = (e === 'W' || e === 'E') ? ch : cw;
        let from = 0;
        const slab = function (p0, p1) {
          if (p1 - p0 <= 0.5) return;
          if (e === 'W' || e === 'E') closers.push({ type: 'rect', x: e === 'W' ? 0 : cw, y: (p0 + p1) / 2, w: thickPx, h: p1 - p0, size: 0, rotation: 0, top: null, points: [], closer: true });
          else closers.push({ type: 'rect', x: (p0 + p1) / 2, y: e === 'N' ? 0 : ch, w: p1 - p0, h: thickPx, size: 0, rotation: 0, top: null, points: [], closer: true });
        };
        for (const sp of role.spans) { if (sp[0] > 0) slab(from, pxOf(sp[0])); from = Math.max(from, sp[1] >= len ? end : pxOf(sp[1])); }
        slab(from, end);
      }
      edges[e] = role;
    }
    const inE = ['W', 'E', 'N', 'S'].filter(function (e) { return edges[e].kind === 1; }), outE = ['W', 'E', 'N', 'S'].filter(function (e) { return edges[e].kind === 2; });
    if (!inE.length || !outE.length) throw new Error('the site needs a way in and a way out for the water');
    const seg = edges.W.kind === 1 && ops.filter(function (o) { return o.edge === 'W'; }).some(function (o) { return o.a != null || o.b != null; }) ? edges.W.spans[0] : null;
    // the seed: the deepest water clear of the objects by two background cells
    const m = 2 * (dom.w / dom.nx) / s, wet = [];
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const v = at(i, j); if (v != null && level - v > 0.2) wet.push([level - v, (i + 1.5) * cellPx, (j + 1.5) * cellPy]); }
    wet.sort(function (a, b) { return b[0] - a[0]; });
    let loc = null;
    for (const w of wet) if (!obstacles.concat(closers).some(function (ob) { return nearObstacle(ob, w[1], w[2], m); })) { const p = dom.toDomain(w[1], w[2]); loc = [p[0], p[1], zx * (d - 0.5 * w[0])]; break; }
    if (!loc) throw new Error('no water on the terrain is clear of the objects, so the mesh has nowhere to start');
    // the inflows' speeds: each edge's own discharge over its wet section where every inflow has one; else the
    // total shared by what each section carries (depth^(5/3)); with no discharge at all, the page's inflow speed
    const allQ = inE.every(function (e) { return edges[e].hasQ; }), qTot = allQ ? inE.reduce(function (p, e) { return p + edges[e].q; }, 0) : (+T.discharge > 0 ? +T.discharge : 0);
    const carryTot = inE.reduce(function (p, e) { return p + edges[e].carry; }, 0);
    let area = 0, width = 0;
    for (const e of inE) {
      const r = edges[e]; area += r.area; width += r.width;
      r.qUsed = allQ ? r.q : (qTot > 0 && carryTot > 0 ? qTot * r.carry / carryTot : 0);
      r.speed = r.area > 0 ? (qTot > 0 ? r.qUsed / r.area : (state.inflow != null ? +state.inflow : 2.5)) : 0;
    }
    const q = qTot, main = inE.slice().sort(function (p, r) { return edges[r].area - edges[p].area; })[0], uIn = edges[main].speed;
    const part = !!seg;
    let readme = '\n## An imported surface\n\n';
    readme += 'This case is the site at its real size: ' + dom.w.toFixed(1) + ' m by ' + dom.h.toFixed(1) + ' m, the water surface (a rigid lid, the top of\n';
    readme += 'the box) at ' + level.toFixed(3) + ' m and the floor of the box at ' + floor.toFixed(3) + ' m, so z in the case is the elevation less ' + floor.toFixed(3) + ' m.\n';
    readme += 'bed.stl is the terrain; ground above the water stands above the lid and is left out of the mesh, and so is\n';
    readme += 'water less than ' + thin.toFixed(2) + ' m deep (two layers of the mesh), which cannot be meshed well and carries little flow.\n';
    if (zx > 1) readme += 'The mesh is made stretched ' + zx + ' times upward, so its cells are not flat plates, and Allrun squashes it back\n(transformPoints) before the run: the STL files in constant/triSurface are in stretched z.\n';
    const NAMES = { W: 'west', E: 'east', N: 'north', S: 'south' };
    if (inE.length === 1 && inE[0] === 'W' && outE.length === 1 && outE[0] === 'E')
      readme += 'The inlet runs at ' + uIn.toFixed(3) + ' m/s' + (q > 0 ? ' (' + q + ' m3/s through ' + area.toFixed(1) + ' m2 of wet inflow edge, ' + width.toFixed(0) + ' m wide).' : ' (the page\'s inflow speed; no discharge was set).') + '\n';
    else {
      readme += 'Water comes in and goes out through these edges of the box (the patch names are the box\'s own, whatever they do here):\n';
      for (const e of ['W', 'E', 'N', 'S']) {
        const r = edges[e];
        readme += '    ' + NAMES[e] + ' edge, patch ' + EDGE[e].patch + ': ' + (r.kind === 1 ? 'inflow at ' + r.speed.toFixed(3) + ' m/s' + (qTot > 0 ? ' (' + r.qUsed.toFixed(1) + ' m3/s through ' + r.area.toFixed(1) + ' m2)' : '') : r.kind === 2 ? 'outflow' : 'closed') + '\n';
      }
    }
    if (surf) readme += 'The water surface here was worked out by the river (it is not level: it slopes down the reach and stands higher above a narrows or a wall). A box has a level lid, so the case is\ndrawn in depth under that surface: every height is taken down by what the surface stands above the outflow\'s level at that point. The depth of water is right everywhere, and ground the worked-out surface leaves dry is land.\n';
    else if (sloped) readme += 'The water surface slopes, from ' + up.toFixed(3) + ' m at the inflow edge to ' + level.toFixed(3) + ' m at the outflow. A box has a level lid, so the case is\ndrawn in depth under that surface: every height is taken down by what the surface stands above ' + level.toFixed(3) + ' m there. The depths are the\nsite\'s own; the ground is tilted by the surface\'s slope (' + (1000 * (up - level) / (nx * T.cell)).toFixed(2) + ' mm in a metre).\n';
    if (closers.length) readme += 'Where only part of an edge is open, the rest of it is closed by wall slabs (the last ' + closers.length + ' obstacle STL file(s))' + (part ? ': the west edge is open from ' + seg.map(function (v) { return v.toFixed(0); }).join(' to ') + ' m along it' : '') + '.\n';
    const roles = {}; let plain = true;
    for (const e of ['W', 'E', 'N', 'S']) { const r = edges[e]; roles[EDGE[e].patch] = { kind: r.kind, vec: [EDGE[e].vec[0] * r.speed, EDGE[e].vec[1] * r.speed] }; }
    if (roles.inlet.kind !== 1 || roles.outlet.kind !== 2 || roles.top.kind !== 0 || roles.bottom.kind !== 0) plain = false;
    return { dom: dom, bed: bed, loc: loc, uIn: uIn, readme: readme, closers: closers, roles: plain ? null : roles,
             meta: { level: level, floor: floor, depth: d, zx: zx, thin: thin, uIn: uIn, discharge: q, inflowArea: area, inflowWidth: width, sloped: sloped, workedOut: !!surf, partInflow: part, closers: closers.length, cell: T.cell,
                     edges: { W: edges.W.kind, E: edges.E.kind, N: edges.N.kind, S: edges.S.kind }, speeds: { W: edges.W.speed || 0, E: edges.E.speed || 0, N: edges.N.speed || 0, S: edges.S.speed || 0 } } };
  }

  // ── Bed heightfield → triangulated STL surface (for snappyHexMesh snapping) ──
  // bed: [ny][nx] heights in metres above the channel floor, row j at y = j * domainH / (ny - 1).
  function bedToSTL(bed, domainW, domainH) {
    const ny = bed.length, nx = bed[0].length;
    const tris = [];
    const cellW = domainW / (nx - 1);
    const cellH = domainH / (ny - 1);

    function pt(i, j) {
      const x = i * cellW;
      const y = j * cellH;
      const z = bed[j][i];
      return [x, y, z];
    }

    for (let j = 0; j < ny - 1; j++) {
      for (let i = 0; i < nx - 1; i++) {
        const a = pt(i, j), b = pt(i + 1, j), c = pt(i + 1, j + 1), d = pt(i, j + 1);
        // two triangles per cell; normal +z (upward, toward fluid)
        addTri(tris, a, c, b, 0, 0, 1);
        addTri(tris, a, d, c, 0, 0, 1);
      }
    }
    return 'solid bed\n' + tris.join('') + 'endsolid bed\n';
  }



  // The three steps of the README as one script. A ZIP made in the browser carries no
  // executable bit, so the README runs it through sh.
  function allrunSh(zx) {
    return '#!/bin/sh\n' +
      '# Runs this case from start to finish:  sh Allrun\n' +
      '# With OpenFOAM 14 from openfoam.org, or a version from openfoam.com (v2512 and later).\n' +
      'cd "$(dirname "$0")" || exit 1\n' +
      'case "$WM_PROJECT_VERSION" in v[0-9]*)\n' +
      '  # openfoam.com has the same solver and tools under other names. These stand in for them, so the\n' +
      '  # steps below and their logs are the same for both.\n' +
      '  foamRun() { simpleFoam; }\n' +
      '  # Its k-epsilon has no limit on the eddy viscosity, and the flow can run away while it starts up. So\n' +
      '  # it takes smaller steps towards the answer, and limits the velocity gradient at sharp edges.\n' +
      '  { foamDictionary system/fvSchemes -entry gradSchemes/grad\\(U\\) -set "cellLimited Gauss linear 1" &&\n' +
      '    foamDictionary system/fvSolution -entry relaxationFactors/equations -set "{ U 0.5; k 0.5; epsilon 0.5; }"; } > log.settings 2>&1 || exit 1\n' +
      '  foamPostProcess() { postProcess "$@" && for v in [0-9]*/V; do [ ! -f "$v" ] || cp "$v" "${v}c"; done; }   # it calls the volumes V, not Vc\n' +
      (zx > 1 ? '  transformPoints() { command transformPoints -scale "${1#scale=}"; }\n' : '') +
      ';; esac\n' +
      'if ! command -v foamRun >/dev/null 2>&1; then\n' +
      '  echo "OpenFOAM is not set up in this shell. Load it first, for example:" >&2\n' +
      '  echo "  . /opt/openfoam14/etc/bashrc" >&2\n' +
      '  exit 1\n' +
      'fi\n' +
      'step() {\n' +
      '  echo "$1 ..."\n' +
      '  if ! "$@" > "log.$1" 2>&1; then echo "$1 failed, see log.$1" >&2; exit 1; fi\n' +
      '}\n' +
      'step blockMesh\n' +
      'step snappyHexMesh -overwrite\n' +
      '# snappyHexMesh keeps one connected region. If it is not the channel (an obstacle that\n' +
      '# closes it off), the mesh has no inlet or outlet and the run would mean nothing.\n' +
      'for patch in inlet outlet; do\n' +
      '  n=$(awk -v p="$patch" \'$1 == p { f = 1 } f && $1 == "nFaces" { sub(";", "", $2); print $2; exit }\' constant/polyMesh/boundary)\n' +
      '  if [ -z "$n" ] || [ "$n" -eq 0 ]; then echo "the mesh has no $patch: an obstacle closes the channel off, see log.snappyHexMesh" >&2; exit 1; fi\n' +
      'done\n' +
      (zx > 1 ? '# the mesh was made stretched ' + zx + ' times upward (see README): back to its true height\n' +
                'step transformPoints "scale=(1 1 ' + (1 / zx) + ')"\n' : '') +
      'step foamRun -solver incompressibleFluid\n' +
      '# where each cell is and how big it is, at the last time: make_result.py needs them\n' +
      'step foamPostProcess -func writeCellCentres -latestTime\n' +
      'step foamPostProcess -func writeCellVolumes -latestTime\n' +
      'echo "done. Open the result with:  paraFoam   (or paraview, after: touch case.foam)"\n' +
      'echo "python3 make_result.py writes result.json, which the open button of the interface reads back"\n';
  }

  // make_result.py: after Allrun, writes result.json for the interface's "open" button. The flow at the
  // last time, depth-averaged (by volume) onto the river's first grid, 162 x 92 cells over the domain with
  // its ring, in the page's orientation (y down). Python 3 with nothing else installed; it reads the
  // fields a line at a time, so a mesh of a million cells needs little memory.
  function makeResultPy(dom) {
    return [
      '#!/usr/bin/env python3',
      '# Writes result.json from this OpenFOAM run, for the Sediment Interface: open it there with the',
      '# "open" button to see the solved flow beside the live one. Run it in this folder after Allrun:',
      '#     python3 make_result.py',
      'import json, math, os, re, sys, time',
      'os.chdir(os.path.dirname(os.path.abspath(__file__)))',
      'W, H = ' + dom.w.toFixed(6) + ', ' + dom.h.toFixed(6) + '      # the domain in metres, x east, y north, from 0',
      'GX, GY = 162, 92                # the first grid of the river, with its ring of one cell',
      'times = [d for d in os.listdir(".") if re.fullmatch(r"[0-9]+(\\.[0-9]+)?(e[+-]?[0-9]+)?", d) and float(d) > 0 and os.path.exists(os.path.join(d, "U"))]',
      'if not times: sys.exit("no solution here yet: run sh Allrun first")',
      't = max(times, key=float)',
      'for f in ("C", "Vc"):',
      '    if not os.path.exists(os.path.join(t, f)):',
      '        sys.exit(t + "/" + f + " is missing: run  foamPostProcess -func writeCellCentres -latestTime  and  -func writeCellVolumes")',
      'def field(name):',
      '    # the values of the internalField of a field, one tuple a cell, read a line at a time',
      '    with open(os.path.join(t, name)) as f:',
      '        for line in f:',
      '            if line.startswith("internalField"):',
      '                if "nonuniform" not in line: sys.exit(name + " is uniform: is this a solved case?")',
      '                break',
      '        int(next(f)); next(f)',
      '        for line in f:',
      '            line = line.strip()',
      '            if line == ")": return',
      '            yield tuple(float(x) for x in line.strip("()").split())',
      'n = GX * GY',
      'su, sv, sw = [0.0] * n, [0.0] * n, [0.0] * n',
      'cells = 0',
      'for c, vol, U in zip(field("C"), field("Vc"), field("U")):',
      '    i = min(GX - 1, max(0, int(c[0] / W * GX)))',
      '    j = min(GY - 1, max(0, int((1 - c[1] / H) * GY)))',
      '    k = j * GX + i',
      '    su[k] += vol[0] * U[0]; sv[k] -= vol[0] * U[1]; sw[k] += vol[0]   # y runs down on the page',
      '    cells += 1',
      'def inflow():',
      '    # the fastest fixed velocity on the edges of the domain in 0/U: the inflow speed',
      '    best = 0.0',
      '    for m in re.finditer(r"type\\s+fixedValue;\\s*value\\s+uniform\\s+\\(([^)]*)\\)", open("0/U").read()):',
      '        v = [float(x) for x in m.group(1).split()]',
      '        best = max(best, math.sqrt(sum(x * x for x in v)))',
      '    return best',
      'r4 = lambda x: round(x, 4)',
      'res = {"kind": "openfoam-result", "v": 1, "tab": "river", "solver": "OpenFOAM",',
      '       "made": time.strftime("%Y-%m-%dT%H:%M:%S"), "time": float(t), "cells": cells,',
      '       "domain": {"w": W, "h": H}, "grid": {"nx": GX, "ny": GY}, "inflow": r4(inflow()),',
      '       "ux": [r4(su[k] / sw[k]) if sw[k] > 0 else 0 for k in range(n)],',
      '       "uy": [r4(sv[k] / sw[k]) if sw[k] > 0 else 0 for k in range(n)],',
      '       "wet": [1 if sw[k] > 0 else 0 for k in range(n)],',
      '       "scene": json.load(open("scene.json")) if os.path.exists("scene.json") else None}',
      'json.dump(res, open("result.json", "w"), separators=(",", ":"))',
      'print("wrote result.json: %d cells at time %s, depth-averaged onto %d x %d" % (cells, t, GX, GY))',
    ].join('\n') + '\n';
  }

  function readmeMd(hasBed) {
    let md = '# Sediment Interface \u2192 OpenFOAM case\n\n';
    md += '## Run (OpenFOAM)\n\n';
    md += 'Unpack the ZIP, load OpenFOAM in a shell (14 from openfoam.org, or v2512 or later from\n';
    md += 'openfoam.com), and from this folder run\n\n';
    md += '    sh Allrun\n\n';
    md += 'which runs these three steps and writes a log for each:\n\n';
    md += '    blockMesh\n';
    md += '    snappyHexMesh -overwrite     # carves obstacles + bed from triSurface STLs\n';
    md += '    foamRun -solver incompressibleFluid      # simpleFoam with openfoam.com\n\n';
    md += '## Open the scene again\n\n';
    md += 'scene.json is the drawing this case was made from. In the Sediment Interface, on the\n';
    md += 'river tab, press "open" and pick scene.json or the ZIP itself.\n\n';
    md += '## Files\n\n';
    md += '    Allrun     - runs the three steps above\n';
    md += '    scene.json - the scene, for the interface\n';
    md += '    system/    - controlDict, fvSchemes, fvSolution, blockMeshDict, snappyHexMeshDict\n';
    md += '    constant/  - transportProperties, turbulenceProperties, momentumTransport, triSurface/ (obstacle + bed STLs)\n';
    md += '    0/         - U, p, k, epsilon, nut initial/boundary fields\n';
    if (hasBed) {
      md += '    constant/triSurface/bed.stl - bed surface, carved by snappyHexMesh\n';
    }
    return md;
  }

  // ── Public API ──
  return {
    generateCase: generateCase,
    buildZip: buildZip,
    domainFor: domainFor,
    sceneBedHeights: sceneBedHeights,
    meshSeedPoint: meshSeedPoint,
    bedToSTL: bedToSTL,
    readmeMd: readmeMd,
    crc32: crc32,
    constants: { CANVAS_W: CANVAS_W, CANVAS_H: CANVAS_H, SCALE: SCALE, DOMAIN_W: DOMAIN_W, DOMAIN_H: DOMAIN_H, DOMAIN_D: DOMAIN_D, NX_BG: NX_BG, NY_BG: NY_BG, NZ_BG: NZ_BG }
  };
});
