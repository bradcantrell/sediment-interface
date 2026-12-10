#!/usr/bin/env python3
"""Write a height grid (an .npz with xs, ys, z[y, x] in metres) as an OBJ surface, to test surface.js on real ground.

    python3 dev/npz_to_obj.py IN.npz OUT.obj [x0 x1 y0 y1] [step]

Z-up, metres, one object named 'terrain', quads. step keeps every step-th point (2 = half the points each way).
"""
import sys, numpy as np
src, out = sys.argv[1], sys.argv[2]
d = np.load(src); xs, ys, z = d['xs'], d['ys'], d['z']
x0, x1, y0, y1 = [float(v) for v in sys.argv[3:7]] if len(sys.argv) >= 7 else (xs[0], xs[-1], ys[0], ys[-1])
step = int(sys.argv[7]) if len(sys.argv) >= 8 else (int(sys.argv[3]) if len(sys.argv) == 4 else 1)
ix = np.where((xs >= x0) & (xs <= x1))[0][::step]; iy = np.where((ys >= y0) & (ys <= y1))[0][::step]
X, Y = np.meshgrid(xs[ix], ys[iy]); Z = z[np.ix_(iy, ix)]
n, m = len(ix), len(iy)
with open(out, 'w') as f:
    f.write('# height grid as a surface, metres, Z-up\no terrain\n')
    np.savetxt(f, np.column_stack([X.ravel(), Y.ravel(), Z.ravel()]), fmt='v %.3f %.3f %.3f')
    a = (np.arange(m - 1)[:, None] * n + np.arange(n - 1)[None, :] + 1).ravel()
    np.savetxt(f, np.column_stack([a, a + 1, a + n + 1, a + n]), fmt='f %d %d %d %d')
print(out, n, 'x', m, 'points,', (n - 1) * (m - 1), 'quads')
