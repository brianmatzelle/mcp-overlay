# Usage: reference.py <captureDir>          (numpy only)
# Writes <captureDir>/reference.json: expected results for the app's passthrough maths
# (xr-mcp-app/src/passthrough), computed here with the same numpy formulas that fine.py checks against
# the camera images. xr-mcp-app/scripts/check-passthrough.ts compares the TypeScript against it.
import sys, json, base64
import numpy as np

d = sys.argv[1]
r = json.load(open(f'{d}/capture.json'))
M = lambda a: np.array(a, dtype=float).reshape(4, 4).T          # WebXR matrices are column-major
def Rq(q):
    x, y, z, w = q['x'], q['y'], q['z'], q['w']
    return np.array([[1-2*y*y-2*z*z, 2*x*y-2*z*w, 2*x*z+2*y*w], [2*x*y+2*z*w, 1-2*x*x-2*z*z, 2*y*z-2*x*w], [2*x*z-2*y*w, 2*y*z+2*x*w, 1-2*x*x-2*y*y]])
def xf(Mm, p): return (Mm @ np.c_[p, np.ones(len(p))].T).T[:, :3]

GRID, STRIDE, MIN_DEPTH, MAX_DEPTH = 48, 2, 0.1, 20.0
rng = np.random.default_rng(1)
cams = {c['label']: c['settings'] for c in r['cameras'] if c.get('settings') and c['settings'].get('lensCalibration')}
out = {'grid': GRID, 'stride': STRIDE, 'cases': []}

for si, s in enumerate(r['samples']):
    if s.get('error') or not s.get('viewer'): continue
    head = M(s['viewer']['matrix']); hinv = np.linalg.inv(head)
    for label, cam in cams.items():
        fx, fy, cx, cy, _ = cam['lensCalibration']
        R = Rq(cam['lensRotation']); t = np.array([cam['lensTranslation'][k] for k in 'xyz'])
        W, H = cam['width'], cam['height']
        # pixels -> world points:  p_cam = [(u-cx)/fx, (v-cy)/fy, 1] * depth,  p_head = R^T p_cam + t,  world = head . p_head
        uvz = np.c_[rng.uniform(0, W, 12), rng.uniform(0, H, 12), rng.uniform(0.3, 6, 12)]
        pc = np.c_[(uvz[:, 0] - cx) / fx * uvz[:, 2], (uvz[:, 1] - cy) / fy * uvz[:, 2], uvz[:, 2]]
        world = xf(head, pc @ R + t)                             # row-vector form of R^T p_cam
        case = {'sample': si, 'camera': label, 'pixels': uvz.tolist(), 'world': world.tolist(), 'grids': []}
        for dd in s.get('depth') or []:
            if not dd.get('rgb24'): continue
            w, h = dd['width'], dd['height']; P = M(dd['projectionMatrix']); V = M(dd['transformMatrix'])
            raw = np.frombuffer(base64.b64decode(dd['rgb24']), dtype=np.uint8).reshape(h, w, 3).astype(np.float64)
            dn = (raw[..., 0] * 65536 + raw[..., 1] * 256 + raw[..., 2]) / 16777215.0
            jj, ii = np.mgrid[STRIDE // 2:h:STRIDE, STRIDE // 2:w:STRIDE]
            dn = dn[jj, ii]; ok = (dn > 0) & (dn < 1)
            z = dd['depthNear'] / np.where(ok, 1 - dn, 1.0); ok &= (z >= MIN_DEPTH) & (z <= MAX_DEPTH)
            xn = (ii + 0.5) / w * 2 - 1; yn = (jj + 0.5) / h * 2 - 1
            pv = np.stack([z * (xn + P[0, 2]) / P[0, 0], z * (yn + P[1, 2]) / P[1, 1], -z], -1)[ok]
            pcam = (xf(hinv, xf(V, pv)) - t) @ R.T                # p_cam = R (p_head - t)
            zc = pcam[:, 2]; keep = zc >= MIN_DEPTH; pcam, zc = pcam[keep], zc[keep]
            gx = np.floor((fx * pcam[:, 0] / zc + cx) / W * GRID).astype(int)
            gy = np.floor((fy * pcam[:, 1] / zc + cy) / H * GRID).astype(int)
            ins = (gx >= 0) & (gx < GRID) & (gy >= 0) & (gy < GRID)
            grid = np.full(GRID * GRID, np.inf); np.minimum.at(grid, gy[ins] * GRID + gx[ins], zc[ins])
            grid[np.isinf(grid)] = 0
            case['grids'].append({'eye': dd.get('eye'), 'known': int((grid > 0).sum()), 'data': np.round(grid, 6).tolist()})
        out['cases'].append(case)

json.dump(out, open(f'{d}/reference.json', 'w'))
print('wrote', f'{d}/reference.json:', len(out['cases']), 'cases;', 'grid cells known per case:', [[g['known'] for g in c['grids']] for c in out['cases']])
