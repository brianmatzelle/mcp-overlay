# Usage: fine.py <captureDir>
# Fine alignment around the confirmed convention: p_cam = R(q) (p_head - t), head = WebXR viewer space.
# For each sample and camera, finds the small extra rotation (pitch, yaw) that best aligns depth edges with image edges.
import sys, json, base64, numpy as np, cv2
d = sys.argv[1]; r = json.load(open(f'{d}/capture.json'))
np.set_printoptions(precision=3, suppress=True)
M = lambda a: np.array(a, dtype=float).reshape(4, 4).T
def Rq(q):
    x, y, z, w = q['x'], q['y'], q['z'], q['w']
    return np.array([[1-2*y*y-2*z*z, 2*x*y-2*z*w, 2*x*z+2*y*w], [2*x*y+2*z*w, 1-2*x*x-2*z*z, 2*y*z-2*x*w], [2*x*z-2*y*w, 2*y*z+2*x*w, 1-2*x*x-2*y*y]])
def rot(ax, deg):
    a = np.radians(deg); c, s = np.cos(a), np.sin(a)
    return {'x': np.array([[1,0,0],[0,c,-s],[0,s,c]]), 'y': np.array([[c,0,s],[0,1,0],[-s,0,c]]), 'z': np.array([[c,-s,0],[s,c,0],[0,0,1]])}[ax]
def xf(Mm, p): return (Mm @ np.c_[p, np.ones(len(p))].T).T[:, :3]
cams = {c['label']: c['settings'] for c in r['cameras'] if c.get('settings') and c['settings'].get('lensCalibration')}
def cloud(s, i):
    dd = s['depth'][i]; w, h = dd['width'], dd['height']
    P = M(dd['projectionMatrix']); V = M(dd['transformMatrix'])
    raw = np.frombuffer(base64.b64decode(dd['rgb24']), dtype=np.uint8).reshape(h, w, 3).astype(np.float64)
    dn = (raw[..., 0] * 65536 + raw[..., 1] * 256 + raw[..., 2]) / 16777215.0
    z = dd['depthNear'] / np.maximum(1 - dn, 1e-9); valid = (dn > 0) & (dn < 0.99999)
    jj, ii = np.mgrid[0:h, 0:w]; xn = (ii + 0.5) / w * 2 - 1; yn = (jj + 0.5) / h * 2 - 1
    pv = np.stack([z * (xn + P[0, 2]) / P[0, 0], z * (yn + P[1, 2]) / P[1, 1], -z], -1)
    return z, valid, xf(V, pv.reshape(-1, 3)).reshape(h, w, 3)
def edges(z, valid, pw, rel=0.08):
    lz = np.log(np.where(valid, z, np.nan)); out = []
    for ax in (0, 1):
        b = np.roll(lz, -1, axis=ax); jump = np.abs(lz - b) > rel
        if ax == 0: jump[-1] = False
        else: jump[:, -1] = False
        out += [pw[jump & (lz < b)], np.roll(pw, -1, axis=ax)[jump & ~(lz < b)]]
    return np.concatenate(out)
def gradimg(gray):
    g = cv2.GaussianBlur(gray, (0, 0), 2.0).astype(np.float32)
    m = cv2.GaussianBlur(np.hypot(cv2.Sobel(g, cv2.CV_32F, 1, 0), cv2.Sobel(g, cv2.CV_32F, 0, 1)), (0, 0), 3.0)
    return m / m.mean()
def proj(ph, cam, c2h, t, scale=1.0):
    fx, fy, cx, cy, _ = cam['lensCalibration']
    pc = (ph - t) @ c2h; z = pc[:, 2]
    with np.errstate(divide='ignore', invalid='ignore'):
        return scale * (fx * pc[:, 0] / z + cx), scale * (fy * pc[:, 1] / z + cy), z
def score(G, ph, cam, c2h, t, scale=1.0):
    u, v, z = proj(ph, cam, c2h, t, scale); H, W = G.shape
    ok = (z > 0.05) & (u >= 2) & (u < W - 2) & (v >= 2) & (v < H - 2)
    return float(G[v[ok].astype(int), u[ok].astype(int)].mean()) if ok.sum() > 150 else np.nan
rows = []
for si, s in enumerate(r['samples']):
    if not s.get('depth') or s.get('error'): continue
    head = M(s['viewer']['matrix']); hinv = np.linalg.inv(head)
    E = np.concatenate([edges(*cloud(s, i)) for i in range(len(s['depth'])) if s['depth'][i].get('rgb24')])
    Eh = xf(hinv, E)
    for f in s['frames']:
        if not f or f['label'] not in cams: continue
        cam = cams[f['label']]; img = cv2.imread(f"{d}/{f['jpeg']}", cv2.IMREAD_GRAYSCALE); scale = img.shape[1] / cam['width']
        G = gradimg(cv2.createCLAHE(2.5, (8, 8)).apply(img))
        c2h = Rq(cam['lensRotation']).T; t = np.array([cam['lensTranslation'][k] for k in 'xyz'])
        base = score(G, Eh, cam, c2h, t, scale)
        grid = np.arange(-4, 4.01, 0.25)
        S = np.array([[score(G, Eh, cam, rot('x', dp) @ rot('y', dy) @ c2h, t, scale) for dy in grid] for dp in grid])
        i, j = np.unravel_index(np.nanargmax(S), S.shape)
        # random-direction baseline: what score do unrelated placements get?
        far = np.nanmedian([score(G, Eh, cam, rot('x', a) @ rot('y', b) @ c2h, t, scale) for a in (-14, 14) for b in (-14, 14)])
        rows.append((si, f['label'], base, S[i, j], grid[i], grid[j], far))
        print('sample %d  %-22s score as given %.2f | best %.2f at pitch %+.2f deg, yaw %+.2f deg | unrelated placement %.2f' % rows[-1])
a = np.array([[x[4], x[5]] for x in rows])
print('\nmean offset over %d fits: pitch %+.2f deg, yaw %+.2f deg  (spread %.2f / %.2f)' % (len(a), a[:, 0].mean(), a[:, 1].mean(), a[:, 0].std(), a[:, 1].std()))
print('1 deg is about %.0f px in the camera image; one depth texel is about %.1f px' % (864 * np.tan(np.radians(1)), 864 * (2 * 1.1 / 320)))
