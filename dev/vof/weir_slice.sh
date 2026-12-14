#!/bin/bash
# A wall as a weir, in OpenFOAM with a free surface (roadmap step 2g): the check for the weirs of step 2c.
#
#   bash dev/vof/weir_slice.sh [case dir] [end time, s] [coarse]      (default /mnt/scratch/surface-test/vof/weir, 120 s;
#   a third word halves the cells each way: 0.5 m by 0.1 m, an eighth of the time)
#
# A vertical slice along the channel of the harness's weir check: ground 2 m under the level set, a wall
# 7.5 m thick (three cells of the page's first grid) with its top 30 cm above that level, 400 m3/s over a
# channel 175 m wide (2.2857 m2/s), the outflow held at the level set. Two fluids (incompressibleVoF, k-epsilon),
# cells 0.25 m long and 0.05 m high, built from OpenFOAM's own weirOverflow tutorial. The pond behind the wall
# starts near where the weir formula puts it, so the run only has to settle. Heights here are from the ground:
# the level set is y = 2, the wall's top y = 2.3.
# Prints the water over the wall's top 40 m and 20 m above the wall, beside the formula's 121.6 cm.
set -e
CASE=${1:-/mnt/scratch/surface-test/vof/weir}; END=${2:-120}; DIV=1; [ -n "$3" ] && DIV=2
set +e; source /opt/openfoam14/etc/bashrc ParaView_TYPE=none; set -e
rm -rf "$CASE"; mkdir -p "$(dirname "$CASE")"; cp -r "$FOAM_TUTORIALS/incompressibleVoF/weirOverflow" "$CASE"; cd "$CASE"
Q=2.2857
python3 - "$Q" "$END" "$DIV" <<'PY'
import re, sys
q, end, div = float(sys.argv[1]), sys.argv[2], int(sys.argv[3])
s = open('system/blockMeshDict').read()
xs, ys = [-60, 0, 7.5, 47.5], [0, 2.3, 4.5]
verts = ''.join('    (%g %g %g)\n' % (x, y, z) for z in (-0.5, 0.5) for y in ys for x in xs)
s = re.sub(r'vertices\s*\(.*?\n\);', 'vertices\n(\n' + verts + ');', s, count=1, flags=re.S)
n = lambda v: v // div
blocks = '''blocks
(
    hex (0 1 5 4 12 13 17 16) (%d %d 1) simpleGrading (1 1 1)
    hex (2 3 7 6 14 15 19 18) (%d %d 1) simpleGrading (1 1 1)
    hex (4 5 9 8 16 17 21 20) (%d %d 1) simpleGrading (1 1 1)
    hex (5 6 10 9 17 18 22 21) (%d %d 1) simpleGrading (1 1 1)
    hex (6 7 11 10 18 19 23 22) (%d %d 1) simpleGrading (1 1 1)
);''' % (n(240), n(46), n(160), n(46), n(240), n(44), n(30), n(44), n(160), n(44))
s = re.sub(r'blocks\s*\(.*?\n\);', blocks, s, count=1, flags=re.S)
open('system/blockMeshDict', 'w').write(s)
s = open('0/include/initialConditions').read()
open('0/include/initialConditions', 'w').write(re.sub(r'inletFlowRate\s+\S+;', 'inletFlowRate        %g;' % q, s))
s = open('0/alpha.water').read()
zones = '''zones
    {
        pond
        {
            type            box;
            box             (-100 0 -100) (0 3.5 100);
            value           1;
        }
        tail
        {
            type            box;
            box             (-100 0 -100) (100 2 100);
            value           1;
        }
    }'''
s = re.sub(r'zones\s*\{.*?\n    \}', zones, s, count=1, flags=re.S)
open('0/alpha.water', 'w').write(s)
s = open('0/U').read()
s = re.sub(r'outlet\s*\{.*?\}', 'outlet\n    {\n        type            outletPhaseMeanVelocity;\n        UnMean          %g;\n        alpha           alpha.water;\n        value           uniform (0 0 0);\n    }' % (q / 2.0), s, count=1, flags=re.S)
open('0/U', 'w').write(s)
s = open('system/controlDict').read()
s = re.sub(r'endTime\s+\S+;', 'endTime         %s;' % end, s, count=1)
s = re.sub(r'writeInterval\s+\S+;', 'writeInterval   %s;' % end, s)
s = s.replace('maxCo           0.2;', 'maxCo           0.5;').replace('maxAlphaCo      0.2;', 'maxAlphaCo      0.5;')
fn = '''
functions
{
    surface
    {
        type            interfaceHeight;
        libs            ("libfieldFunctionObjects.so");
        locations       ((-40 0 0) (-20 0 0) (-5 0 0) (3.75 0 0) (20 0 0) (40 0 0));
        direction       (0 -1 0);
        alpha           alpha.water;
    }
}
'''
i = s.rindex('// ****')
open('system/controlDict', 'w').write(s[:i] + fn + '\n' + s[i:])
PY
blockMesh > log.blockMesh 2>&1
foamRun > log.foamRun 2>&1
F=$(ls postProcessing/surface/*/height.dat | head -1)
python3 - "$F" <<'PY'
import sys
rows = [l.split() for l in open(sys.argv[1]) if l.strip() and not l.startswith('#')]
last = [r for r in rows if float(r[0]) >= float(rows[-1][0]) - 30]
n = (len(rows[0]) - 1) // 2
# columns: time, then for each location the height above the boundary and above the location
mean = lambda k: sum(float(r[k]) for r in last) / len(last)
names = ['40 m above the wall', '20 m above', '5 m above', 'on the crest', '12 m below', '32 m below']
print('the last 30 s of', rows[-1][0], 's;', len(rows[0]), 'columns')
for i, nm in enumerate(names):
    h = mean(1 + 2 * i) + (2.3 if i == 3 else 0)          # (on the crest the height is from the wall's top)
    print('  %-20s surface %.3f m from the ground, %.1f cm over the wall top' % (nm, h, (h - 2.3) * 100))
PY
