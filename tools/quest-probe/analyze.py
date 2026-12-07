# Usage: analyze.py <captureDir> [sampleIndex] [depthMode: ndc|linear] [flipDepthY: 0|1]
# Projects what the headset knows in 3D (depth map, planes, meshes, hands, hit point) into the camera
# frames under each reading of lensRotation / lensTranslation, draws overlays and scores edge alignment.
import sys, json, base64, os
import numpy as np, cv2

d = sys.argv[1]
si = int(sys.argv[2]) if len(sys.argv) > 2 else 0
depth_mode = sys.argv[3] if len(sys.argv) > 3 else 'ndc'
flip_y = bool(int(sys.argv[4])) if len(sys.argv) > 4 else False
r = json.load(open(f'{d}/capture.json'))
s = r['samples'][si]
np.set_printoptions(precision=4, suppress=True)

def M(a): return np.array(a, dtype=float).reshape(4, 4).T          # WebXR matrices are column-major
def Rq(q):
    x, y, z, w = q['x'], q['y'], q['z'], q['w']
    return np.array([[1-2*y*y-2*z*z, 2*x*y-2*z*w, 2*x*z+2*y*w], [2*x*y+2*z*w, 1-2*x*x-2*z*z, 2*y*z-2*x*w], [2*x*z-2*y*w, 2*y*z+2*x*w, 1-2*x*x-2*y*y]])
def Rx(deg):
    a = np.radians(deg); c, s_ = np.cos(a), np.sin(a); return np.array([[1, 0, 0], [0, c, -s_], [0, s_, c]])
def Ry(deg):
    a = np.radians(deg); c, s_ = np.cos(a), np.sin(a); return np.array([[c, 0, s_], [0, 1, 0], [-s_, 0, c]])
def Rz(deg):
    a = np.radians(deg); c, s_ = np.cos(a), np.sin(a); return np.array([[c, -s_, 0], [s_, c, 0], [0, 0, 1]])
def xf(Mm, p): return (Mm @ np.c_[p, np.ones(len(p))].T).T[:, :3]

cam_settings = {c['label']: c['settings'] for c in r['cameras'] if c.get('settings') and c['settings'].get('lensCalibration')}
frames = {f['label']: f for f in s['frames'] if f and f['label'] in cam_settings}
head = M(s['viewer']['matrix'])
head_inv = np.linalg.inv(head)
print('sample', si, 'frame', s['frameIndex'], 'captureMs %.1f' % s['captureMs'], 'emulatedPosition', s['viewer']['emulatedPosition'])
print('head position (local-floor):', head[:3, 3], ' forward:', -head[:3, 2], ' up:', head[:3, 1])
for v in s['views']:
    vm = M(v['matrix']); rel = head_inv @ vm
    P = M(v['projection'])
    print('view', v['eye'], 'offset from head', rel[:3, 3], ' forward in head frame', -rel[:3, 2],
          ' fov half-tan l/r/d/u: %.3f %.3f %.3f %.3f' % ((1 - P[0, 2]) / P[0, 0], (1 + P[0, 2]) / P[0, 0], (1 - P[1, 2]) / P[1, 1], (1 + P[1, 2]) / P[1, 1]))

# ---------- 3D content in world space ----------
def depth_cloud(eye_idx):
    dd = s['depth'][eye_idx]; view = s['views'][eye_idx]
    if dd.get('error') or dd.get('none') or not (dd.get('rgb24') or dd.get('data')): return None
    w, h = dd['width'], dd['height']
    P = M(dd['projectionMatrix']) if dd.get('projectionMatrix') else M(view['projection'])
    V = M(dd['transformMatrix']) if dd.get('transformMatrix') else M(view['matrix'])
    if dd.get('rgb24'):
        raw = np.frombuffer(base64.b64decode(dd['rgb24']), dtype=np.uint8).reshape(h, w, 3).astype(np.float64)
        dn = (raw[..., 0] * 65536 + raw[..., 1] * 256 + raw[..., 2]) / 16777215.0     # row 0 = texture v=0
        n = dd.get('depthNear', r['renderState']['depthNear']); f = dd.get('depthFar', r['renderState']['depthFar'])
        f = np.inf if f in ('Infinity', None) else f
        if depth_mode == 'ndc':
            zn = 2 * dn - 1
            z = (2 * n / (1 - zn + 1e-12)) if np.isinf(f) else 2 * f * n / ((f + n) - zn * (f - n))
        else:
            z = dn * 65535.0 * dd.get('rawValueToMeters', 0.001)
        valid = (dn > 0) & (dn < 1)
    else:
        buf = base64.b64decode(dd['data'])
        fmt = r.get('depthDataFormat')
        a = np.frombuffer(buf, dtype=np.float32 if fmt == 'float32' else np.uint16).reshape(h, w).astype(np.float64)
        z = a * dd['rawValueToMeters']; dn = a; valid = z > 0
    if flip_y: z = z[::-1]; valid = valid[::-1]
    jj, ii = np.mgrid[0:h, 0:w]
    xn = (ii + 0.5) / w * 2 - 1; yn = (jj + 0.5) / h * 2 - 1
    xv = z * (xn + P[0, 2]) / P[0, 0]; yv = z * (yn + P[1, 2]) / P[1, 1]
    pv = np.stack([xv, yv, -z], -1)
    pw = xf(V, pv.reshape(-1, 3)).reshape(h, w, 3)
    return dict(z=z, valid=valid, pw=pw, w=w, h=h, dn=dn, meta={k: dd.get(k) for k in ('depthNear', 'depthFar', 'rawValueToMeters', 'imageIndex', 'textureType', 'keys', 'normDepthBufferFromNormView', 'fbStatus', 'glErr')})

clouds = []
if s.get('depth'):
    for i, dd in enumerate(s['depth']):
        c = depth_cloud(i)
        if c is None: print('depth', dd.get('eye'), 'unavailable:', dd.get('error'), dd.get('none')); continue
        zz = c['z'][c['valid']]
        print('depth', dd['eye'], f"{c['w']}x{c['h']}", 'valid %.0f%%' % (100 * c['valid'].mean()), 'raw dn min/med/max %.4f %.4f %.4f' % (c['dn'].min(), np.median(c['dn']), c['dn'].max()),
              'metres 5/50/95%%: %.2f %.2f %.2f' % tuple(np.percentile(zz, [5, 50, 95])) if len(zz) else 'no valid', c['meta'])
        clouds.append(c)

def depth_edges(c, rel=0.08):
    z = np.where(c['valid'], c['z'], np.nan); lz = np.log(z)
    pts = []
    for ax in (0, 1):
        a = lz; b = np.roll(lz, -1, axis=ax)
        jump = np.abs(a - b) > rel
        if ax == 0: jump[-1, :] = False
        else: jump[:, -1] = False
        near_is_a = a < b
        pa = c['pw'][jump & near_is_a]; pb = np.roll(c['pw'], -1, axis=ax)[jump & ~near_is_a]
        pts += [pa, pb]
    return np.concatenate(pts) if pts else np.zeros((0, 3))

plane_segs = []
for pl in s.get('planes') or []:
    if not pl['matrix']: continue
    pw = xf(M(pl['matrix']), np.array(pl['polygon'], dtype=float))
    plane_segs.append((pl.get('semanticLabel'), pw))
mesh_segs = []
s0 = r['samples'][0]
for mi, me in enumerate(s.get('meshes') or []):
    src = (s0.get('meshes') or [None] * (mi + 1))[mi] if not me.get('vertices') else me
    if not me['matrix'] or not src or not src.get('vertices'): continue
    vv = np.frombuffer(base64.b64decode(src['vertices']), dtype=np.float32).reshape(-1, 3).astype(float)
    idx = np.frombuffer(base64.b64decode(src['indices']), dtype=np.uint32 if src.get('indexBytes', 4) == 4 else np.uint16).reshape(-1, 3)
    mesh_segs.append((me.get('semanticLabel'), xf(M(me['matrix']), vv), idx))
joints = []
for inp in s.get('inputs') or []:
    for name, j in (inp.get('joints') or {}).items():
        if j: joints.append(j[:3])
    if inp.get('grip'): joints.append(M(inp['grip'])[:3, 3])
joints = np.array(joints, dtype=float).reshape(-1, 3)
hits = np.array([M(h)[:3, 3] for h in (s.get('hits') or []) if h], dtype=float).reshape(-1, 3)
print('planes', [(l, len(p)) for l, p in plane_segs], ' meshes', [(l, len(v)) for l, v, _ in mesh_segs], ' joints', len(joints), ' hits', len(hits))

# ---------- projection ----------
def project(pw, cam, c2h, t):
    """c2h: 3x3 rotation taking camera-frame vectors (x right, y down, z forward) to head-frame vectors."""
    fx, fy, cx, cy, _ = cam['lensCalibration']
    ph = xf(head_inv, pw)
    pc = (ph - t) @ c2h
    z = pc[:, 2]; ok = z > 0.05
    with np.errstate(divide='ignore', invalid='ignore'):
        u = fx * pc[:, 0] / z + cx; v = fy * pc[:, 1] / z + cy
    return u, v, z, ok

def hyps(cam):
    Rm = Rq(cam['lensRotation']); t = np.array([cam['lensTranslation'][k] for k in 'xyz'])
    return {'H1: R is camera->head (pitched UP 11 deg)': (Rm, t), 'H2: R is head->camera (pitched DOWN 11 deg)': (Rm.T, t)}

def grad_image(gray):
    g = cv2.GaussianBlur(gray, (0, 0), 2.0).astype(np.float32)
    gx = cv2.Sobel(g, cv2.CV_32F, 1, 0); gy = cv2.Sobel(g, cv2.CV_32F, 0, 1)
    m = cv2.GaussianBlur(np.hypot(gx, gy), (0, 0), 2.0)
    return m / (m.mean() + 1e-9)

def edge_score(G, pw_edges, cam, c2h, t):
    u, v, z, ok = project(pw_edges, cam, c2h, t)
    H, W = G.shape
    inside = ok & (u >= 2) & (u < W - 2) & (v >= 2) & (v < H - 2)
    if inside.sum() < 200: return np.nan, int(inside.sum())
    return float(G[v[inside].astype(int), u[inside].astype(int)].mean()), int(inside.sum())

def colour(z):
    t = np.clip((np.log(np.clip(z, 0.2, 6)) - np.log(0.2)) / (np.log(6) - np.log(0.2)), 0, 1)
    return cv2.applyColorMap((255 * (1 - t)).astype(np.uint8).reshape(-1, 1), cv2.COLORMAP_TURBO).reshape(-1, 3)

all_edges = np.concatenate([depth_edges(c) for c in clouds]) if clouds else np.zeros((0, 3))
print('depth edge points', len(all_edges))
out_tiles = []
for label, cam in cam_settings.items():
    f = frames.get(label)
    if not f: continue
    img = cv2.imread(f"{d}/{f['jpeg']}")
    lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB); lab[..., 0] = cv2.createCLAHE(2.5, (8, 8)).apply(lab[..., 0]); bright = cv2.cvtColor(lab, cv2.COLOR_LAB2BGR)
    gray = cv2.cvtColor(bright, cv2.COLOR_BGR2GRAY); G = grad_image(gray)
    H, W = gray.shape
    print('\n==', label, f"{W}x{H}", 'mean brightness %.0f' % img.mean())
    row = []
    for hname, (c2h, t) in hyps(cam).items():
        vis = bright.copy()
        # dense depth, colour by distance
        dense = vis.copy()
        for c in clouds:
            pw = c['pw'][::2, ::2][c['valid'][::2, ::2]]; zc = c['z'][::2, ::2][c['valid'][::2, ::2]]
            u, v, z, ok = project(pw, cam, c2h, t)
            ins = ok & (u >= 0) & (u < W) & (v >= 0) & (v < H)
            col = colour(z[ins])
            for (x, y), cc in zip(np.c_[u[ins], v[ins]].astype(int), col): cv2.circle(dense, (x, y), 2, tuple(int(k) for k in cc), -1)
        vis = cv2.addWeighted(vis, 0.6, dense, 0.4, 0)
        if len(all_edges):
            u, v, z, ok = project(all_edges, cam, c2h, t)
            ins = ok & (u >= 0) & (u < W) & (v >= 0) & (v < H)
            for x, y in np.c_[u[ins], v[ins]].astype(int): cv2.circle(vis, (x, y), 1, (0, 255, 255), -1)
        for lbl, pw in plane_segs:
            u, v, z, ok = project(pw, cam, c2h, t)
            n = len(pw)
            for a in range(n):
                b = (a + 1) % n
                if ok[a] and ok[b] and max(abs(u[a]), abs(v[a]), abs(u[b]), abs(v[b])) < 20000:
                    cv2.line(vis, (int(u[a]), int(v[a])), (int(u[b]), int(v[b])), (255, 255, 0), 3)
            if ok.all(): cv2.putText(vis, str(lbl), (int(u.mean()), int(v.mean())), cv2.FONT_HERSHEY_SIMPLEX, 0.9, (255, 255, 0), 2)
        for lbl, vw, idx in mesh_segs:
            u, v, z, ok = project(vw, cam, c2h, t)
            step = max(1, len(idx) // 4000)
            for tri in idx[::step]:
                if ok[tri].all() and np.abs(np.r_[u[tri], v[tri]]).max() < 20000:
                    pts = np.c_[u[tri], v[tri]].astype(np.int32)
                    cv2.polylines(vis, [pts], True, (0, 255, 0), 1)
        if len(joints):
            u, v, z, ok = project(joints, cam, c2h, t)
            for x, y, o in zip(u, v, ok):
                if o and abs(x) < 20000 and abs(y) < 20000: cv2.circle(vis, (int(x), int(y)), 7, (255, 0, 255), 2)
        if len(hits):
            u, v, z, ok = project(hits, cam, c2h, t)
            for x, y, o in zip(u, v, ok):
                if o and abs(x) < 20000 and abs(y) < 20000: cv2.drawMarker(vis, (int(x), int(y)), (0, 0, 255), cv2.MARKER_CROSS, 40, 3)
        sc, npts = edge_score(G, all_edges, cam, c2h, t) if len(all_edges) else (np.nan, 0)
        print('  %-46s edge score %.3f  (%d edge points in frame)' % (hname, sc, npts))
        cv2.putText(vis, hname.split(':')[0] + ' ' + label.split(',')[0], (20, 50), cv2.FONT_HERSHEY_SIMPLEX, 1.5, (255, 255, 255), 4)
        row.append(cv2.resize(vis, (640, 640)))
    out_tiles.append(np.hstack(row))
    # pitch sweep around H1: where does edge alignment peak?
    if len(all_edges):
        Rm, t = hyps(cam)['H1: R is camera->head (pitched UP 11 deg)']
        sweep = [(dp, edge_score(G, all_edges, cam, Rx(dp) @ Rm, t)[0]) for dp in np.arange(-40, 40.01, 1.0)]
        best = max(sweep, key=lambda x: -1 if np.isnan(x[1]) else x[1])
        print('  pitch sweep relative to H1 (0 = H1, about -22 = H2): best at %+.0f deg, score %.3f' % best)
        print('   ', ' '.join('%+d:%.2f' % (a, b) for a, b in sweep if int(a) % 4 == 0))
if out_tiles:
    sheet = np.vstack(out_tiles)
    cv2.imwrite(f'{d}/overlay-s{si}.jpg', sheet, [cv2.IMWRITE_JPEG_QUALITY, 82])
    print('\nwrote', f'{d}/overlay-s{si}.jpg', sheet.shape)
