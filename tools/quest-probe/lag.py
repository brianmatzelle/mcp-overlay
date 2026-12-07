# Usage: lag.py <captureDir>   (capture with logPoses on and the head turning; see README)
# How old is a camera frame relative to the head-pose timeline?
# Scene points come from depth captured while the head was (nearly) still; each camera frame is then scored
# against the head pose looked up at (reference time - lag), for a range of lags.
import sys, json, base64, numpy as np, cv2
d = sys.argv[1]; r = json.load(open(f'{d}/capture.json'))
np.set_printoptions(precision=2, suppress=True)
M = lambda a: np.array(a, dtype=float).reshape(4, 4).T
def Rq(q):
    x, y, z, w = q['x'], q['y'], q['z'], q['w']
    return np.array([[1-2*y*y-2*z*z, 2*x*y-2*z*w, 2*x*z+2*y*w], [2*x*y+2*z*w, 1-2*x*x-2*z*z, 2*y*z-2*x*w], [2*x*z-2*y*w, 2*y*z+2*x*w, 1-2*x*x-2*y*y]])
def xf(Mm, p): return (Mm @ np.c_[p, np.ones(len(p))].T).T[:, :3]
cams = {c['label']: c['settings'] for c in r['cameras'] if c.get('settings') and c['settings'].get('lensCalibration')}
log = np.array([[x if x is not None else np.nan for x in row] for row in r['poseLog']], dtype=float)
T, PN, PD = log[:, 0], log[:, 1], log[:, 2]
poses = np.array([M(row[3:]) for row in log])
print('pose log: %d frames over %.2f s, median frame gap %.1f ms; rAF t - performance.now(): %.2f ms; predictedDisplayTime - t: %s' % (
    len(T), (T[-1] - T[0]) / 1000, np.median(np.diff(T)), np.median(T - PN), 'n/a' if np.isnan(PD).all() else '%.1f ms' % np.nanmedian(PD - T)))
def ang(Ra, Rb): return np.degrees(np.arccos(np.clip((np.trace(Ra.T @ Rb) - 1) / 2, -1, 1)))
speed = np.array([ang(poses[i - 1][:3, :3], poses[i + 1][:3, :3]) / ((T[i + 1] - T[i - 1]) / 1000) for i in range(1, len(T) - 1)]); speed = np.r_[speed[0], speed, speed[-1]]
yaw = np.degrees(np.arctan2(-poses[:, 0, 2], -poses[:, 2, 2]))
print('head yaw range %.1f deg; angular speed median %.0f deg/s, max %.0f deg/s' % (yaw.max() - yaw.min(), np.median(speed), speed.max()))
def pose_at(t):
    i = int(np.clip(np.searchsorted(T, t), 1, len(T) - 1)); a = np.clip((t - T[i - 1]) / (T[i] - T[i - 1]), -1, 2)
    Mm = (1 - a) * poses[i - 1] + a * poses[i]
    U, _, Vt = np.linalg.svd(Mm[:3, :3]); Mm = Mm.copy(); Mm[:3, :3] = U @ Vt
    return Mm
def cloud(s, i):
    dd = s['depth'][i]; w, h = dd['width'], dd['height']; P = M(dd['projectionMatrix']); V = M(dd['transformMatrix'])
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
    g = cv2.GaussianBlur(gray, (0, 0), 1.5).astype(np.float32)
    m = cv2.GaussianBlur(np.hypot(cv2.Sobel(g, cv2.CV_32F, 1, 0), cv2.Sobel(g, cv2.CV_32F, 0, 1)), (0, 0), 2.0)
    return m / m.mean()
def score(G, pw, head, cam, scale):
    fx, fy, cx, cy, _ = cam['lensCalibration']; c2h = Rq(cam['lensRotation']).T; t = np.array([cam['lensTranslation'][k] for k in 'xyz'])
    pc = (xf(np.linalg.inv(head), pw) - t) @ c2h; z = pc[:, 2]
    with np.errstate(divide='ignore', invalid='ignore'):
        u = scale * (fx * pc[:, 0] / z + cx); v = scale * (fy * pc[:, 1] / z + cy)
    H, W = G.shape; ok = (z > 0.05) & (u >= 2) & (u < W - 2) & (v >= 2) & (v < H - 2)
    return float(G[v[ok].astype(int), u[ok].astype(int)].mean()) if ok.sum() > 150 else np.nan
samples = [s for s in r['samples'] if s.get('depth') and not s.get('error')]
sp = np.array([np.interp(s['t'], T, speed) for s in samples])
still = np.argsort(sp)[:4]
print('per-sample head speed (deg/s):', np.round(sp).astype(int).tolist())
print('scene points taken from the stillest samples:', sorted(still.tolist()), 'at', np.round(sp[still]).astype(int).tolist(), 'deg/s')
W = np.concatenate([edges(*cloud(samples[i], e)) for i in still for e in range(2) if samples[i]['depth'][e].get('rgb24')])
if len(W) > 6000: W = W[np.random.default_rng(0).choice(len(W), 6000, replace=False)]
items = []
for k, s in enumerate(samples):
    for f in s['frames']:
        if not f or f['label'] not in cams: continue
        img = cv2.imread(f"{d}/{f['jpeg']}", cv2.IMREAD_GRAYSCALE)
        items.append(dict(k=k, speed=sp[k], cam=cams[f['label']], scale=img.shape[1] / cams[f['label']]['width'], G=gradimg(cv2.createCLAHE(2.5, (8, 8)).apply(img)),
                          t_xr=s['t'], t_draw=f['perfNow'], t_cap=(f['vfc'] or {}).get('last', {}).get('captureTime') if f.get('vfc') and f['vfc'].get('last') else None,
                          vfc_now=(f['vfc'] or {}).get('last', {}).get('now') if f.get('vfc') and f['vfc'].get('last') else None))
print('camera frames: %d; draw happened %.1f ms (median) after the XR frame time; last video-frame callback was %.1f ms before the draw, its captureTime %.1f ms before the draw' % (
    len(items), np.median([i['t_draw'] - i['t_xr'] for i in items]), np.median([i['t_draw'] - i['vfc_now'] for i in items if i['vfc_now']]), np.median([i['t_draw'] - i['t_cap'] for i in items if i['t_cap']])))
moving = [i for i in items if i['speed'] > 15]
print('frames with head speed > 15 deg/s:', len(moving))
lags = np.arange(-60, 261, 10)
for name, key in (('the moment the frame is drawn to a canvas', 't_draw'), ("the video frame's reported captureTime", 't_cap')):
    use = [i for i in moving if i[key]]
    if len(use) < 6: print(name, ': too few frames'); continue
    S = np.array([[score(i['G'], W, pose_at(i[key] - lag), i['cam'], i['scale']) for lag in lags] for i in use])
    mean = np.nanmean(S, axis=0); best = lags[int(np.nanargmax(mean))]
    per = lags[np.nanargmax(S, axis=1)]
    print('\nreference = %s (%d frames)' % (name, len(use)))
    print('  mean edge score by lag (ms): ' + ' '.join('%d:%.2f' % (l, m) for l, m in zip(lags, mean) if l % 20 == 0))
    print('  best lag overall: %d ms;  per-frame best lags: median %d ms, quartiles %d..%d ms' % (best, np.median(per), np.percentile(per, 25), np.percentile(per, 75)))
# sanity: how good is alignment with no lag correction vs the best one, in pixels of error at this head speed
print('\nat the median moving speed of %.0f deg/s, each 10 ms of lag shifts the overlay by about %.0f px (in a 1280 px frame)' % (np.median([i['speed'] for i in moving]) if moving else 0, 864 * np.tan(np.radians((np.median([i['speed'] for i in moving]) if moving else 0) * 0.01))))
