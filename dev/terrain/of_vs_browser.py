#!/usr/bin/env python3
"""Compare a terrain case run in OpenFOAM with the river's own flow on the same terrain.

    python3 of_vs_browser.py CASE GRID.f32 CELL LEVEL BROWSER_PREFIX SCALE OUT.png

CASE is the exported case after its run (z in the case = elevation - floor, read from its README);
GRID.f32 the terrain (160 x 90 float32, metres, row 0 the north edge); BROWSER_PREFIX the river's fields
(PREFIX_u.bin, _v.bin, _active.bin: 162 x 92 float32/uint8, solver speeds) and SCALE their factor to m/s.
OpenFOAM's speed is averaged over the depth at each flow cell (five points, 10% to 90% of the depth).
Plain python3 with no DISPLAY (pvpython can hang where a display is set).
"""
import sys, re, numpy as np
from paraview.simple import *
from paraview import servermanager as sm
from vtk.util.numpy_support import vtk_to_numpy, numpy_to_vtk
import vtk
case, gridf, cell, level, pre, scale, out = sys.argv[1], sys.argv[2], float(sys.argv[3]), float(sys.argv[4]), sys.argv[5], float(sys.argv[6]), sys.argv[7]
NX, NY = 160, 90
z = np.fromfile(gridf, np.float32).reshape(NY, NX)
floor = float(re.search(r'floor of the box at (-?[\d.]+) m', open(case + '/README.md').read()).group(1))
H = (NY + 2) * cell
depth = level - z
fr = [0.1, 0.3, 0.5, 0.7, 0.9]
pts = vtk.vtkPoints(); idx = []
for j in range(NY):
    for i in range(NX):
        if not (depth[j, i] > 0.05): continue
        x, y = (i + 1.5) * cell, H - (j + 1.5) * cell
        for f in fr: pts.InsertNextPoint(x, y, (level - f * depth[j, i]) - floor)
        idx.append((j, i))
pd = vtk.vtkPolyData(); pd.SetPoints(pts)
open(case + '/case.foam', 'a').close()
r = OpenFOAMReader(FileName=case + '/case.foam'); r.MeshRegions = ['internalMesh']; r.CellArrays = ['U']
r.UpdatePipeline(max(r.TimestepValues))
src = TrivialProducer(); src.GetClientSideObject().SetOutput(pd)
rs = ResampleWithDataset(SourceDataArrays=r, DestinationMesh=src); rs.UpdatePipeline(max(r.TimestepValues))
o = sm.Fetch(rs)
U = vtk_to_numpy(o.GetPointData().GetArray('U')); ok = vtk_to_numpy(o.GetPointData().GetArray('vtkValidPointMask'))
of = np.full((NY, NX), np.nan); ofu = np.full((NY, NX), np.nan); ofv = np.full((NY, NX), np.nan)
for k, (j, i) in enumerate(idx):
    m = ok[k * 5:k * 5 + 5] > 0
    if m.sum() >= 3:
        u = U[k * 5:k * 5 + 5][m].mean(axis=0); ofu[j, i], ofv[j, i] = u[0], -u[1]; of[j, i] = np.hypot(u[0], u[1])   # the canvas's y runs down
W = NX + 2
bu = np.fromfile(pre + '_u.bin', np.float32).reshape(NY + 2, W)[1:-1, 1:-1] * scale
bv = np.fromfile(pre + '_v.bin', np.float32).reshape(NY + 2, W)[1:-1, 1:-1] * scale
act = np.fromfile(pre + '_active.bin', np.uint8).reshape(NY + 2, W)[1:-1, 1:-1] > 0
br = np.where(act, np.hypot(bu, bv), np.nan)
both = act & np.isfinite(of)
d = of[both] - br[both]
cosang = (ofu[both] * bu[both] + ofv[both] * bv[both]) / np.maximum(1e-9, of[both] * br[both])
fast = both & (br > 0.3)
print(f'cells compared {both.sum()} (browser flowing {act.sum()}, OpenFOAM wet {np.isfinite(of).sum()})')
print(f'mean speed: browser {br[both].mean():.3f} m/s, OpenFOAM {of[both].mean():.3f} m/s')
print(f'fastest: browser {np.nanmax(br):.2f} m/s, OpenFOAM {np.nanmax(of):.2f} m/s (99th percentile {np.nanpercentile(br, 99):.2f} and {np.nanpercentile(of, 99):.2f})')
print(f'cell by cell: correlation {np.corrcoef(of[both], br[both])[0, 1]:.3f}, rms difference {np.sqrt((d ** 2).mean()):.3f} m/s, mean difference {d.mean():+.3f} m/s')
print(f'direction where the browser runs over 0.3 m/s: median angle between them {np.degrees(np.arccos(np.clip(np.median(cosang[fast[both]]), -1, 1))):.1f} degrees')
from PIL import Image, ImageDraw, ImageFont
def panel(a, title, cap=None, diff=False):
    cap = cap or np.nanpercentile(a, 99)
    img = np.zeros((NY, NX, 3), np.uint8); img[:] = (120, 105, 75)
    wet = np.isfinite(a)
    if diff:
        t = np.clip(a / cap, -1, 1); img[wet] = np.stack([128 + 127 * np.clip(t, 0, 1) - 100 * np.clip(-t, 0, 1), 128 - 100 * np.abs(t), 128 + 127 * np.clip(-t, 0, 1) - 100 * np.clip(t, 0, 1)], -1)[wet].astype(np.uint8)
    else:
        t = np.clip(a / cap, 0, 1); img[wet] = np.stack([20 + 220 * t, 50 + 190 * t, 90 + 160 * t], -1)[wet].astype(np.uint8)
    im = Image.fromarray(img).resize((NX * 5, NY * 5), Image.NEAREST); c = Image.new('RGB', (NX * 5, NY * 5 + 34), (12, 13, 18)); c.paste(im, (0, 34))
    ImageDraw.Draw(c).text((6, 6), title, fill=(230, 230, 230), font=ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 18)); return c
cap = max(np.nanpercentile(br, 99), np.nanpercentile(of, 99))
ps = [panel(br, f'browser, speed to {cap:.1f} m/s', cap), panel(of, f'OpenFOAM, depth-averaged, to {cap:.1f} m/s', cap), panel(np.where(both, of - br, np.nan), 'OpenFOAM minus browser, red faster, blue slower, to 0.5 m/s', 0.5, True)]
o2 = Image.new('RGB', (NX * 5 * 3 + 20, NY * 5 + 34), (12, 13, 18))
for k, p in enumerate(ps): o2.paste(p, (k * (NX * 5 + 10), 0))
o2.save(out)
