# Usage: picture.py <captureDir> <sampleIndex> "<camera label>" <out.jpg>
# One picture: depth edges from the headset drawn on a camera frame, right convention (green) vs wrong one (red).
import sys, json, base64, numpy as np, cv2
d, si, label, out = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4]
r = json.load(open(f'{d}/capture.json')); s = r['samples'][si]
M = lambda a: np.array(a, dtype=float).reshape(4, 4).T
def Rq(q):
    x, y, z, w = q['x'], q['y'], q['z'], q['w']
    return np.array([[1-2*y*y-2*z*z, 2*x*y-2*z*w, 2*x*z+2*y*w], [2*x*y+2*z*w, 1-2*x*x-2*z*z, 2*y*z-2*x*w], [2*x*z-2*y*w, 2*y*z+2*x*w, 1-2*x*x-2*y*y]])
def xf(Mm, p): return (Mm @ np.c_[p, np.ones(len(p))].T).T[:, :3]
cam = next(c['settings'] for c in r['cameras'] if c['label'] == label); f = next(f for f in s['frames'] if f and f['label'] == label)
pts = []
for dd in s['depth']:
    w, h = dd['width'], dd['height']; P = M(dd['projectionMatrix']); V = M(dd['transformMatrix'])
    raw = np.frombuffer(base64.b64decode(dd['rgb24']), dtype=np.uint8).reshape(h, w, 3).astype(np.float64)
    dn = (raw[..., 0] * 65536 + raw[..., 1] * 256 + raw[..., 2]) / 16777215.0
    z = dd['depthNear'] / np.maximum(1 - dn, 1e-9); lz = np.log(z)
    jj, ii = np.mgrid[0:h, 0:w]; xn = (ii + 0.5) / w * 2 - 1; yn = (jj + 0.5) / h * 2 - 1
    pw = xf(V, np.stack([z * (xn + P[0, 2]) / P[0, 0], z * (yn + P[1, 2]) / P[1, 1], -z], -1).reshape(-1, 3)).reshape(h, w, 3)
    for ax in (0, 1):
        b = np.roll(lz, -1, axis=ax); jump = np.abs(lz - b) > 0.08
        if ax == 0: jump[-1] = False
        else: jump[:, -1] = False
        pts += [pw[jump & (lz < b)], np.roll(pw, -1, axis=ax)[jump & ~(lz < b)]]
E = xf(np.linalg.inv(M(s['viewer']['matrix'])), np.concatenate(pts))
img = cv2.imread(f"{d}/{f['jpeg']}"); sc = img.shape[1] / cam['width']
fx, fy, cx, cy, _ = cam['lensCalibration']; R = Rq(cam['lensRotation']); t = np.array([cam['lensTranslation'][k] for k in 'xyz'])
vis = cv2.addWeighted(img, 0.75, np.zeros_like(img), 0, 0)
for c2h, col in ((R, (60, 60, 255)), (R.T, (80, 255, 80))):
    pc = (E - t) @ c2h; z = pc[:, 2]; ok = z > 0.05
    u = sc * (fx * pc[ok, 0] / z[ok] + cx); v = sc * (fy * pc[ok, 1] / z[ok] + cy)
    for x, y in np.c_[u, v].astype(int):
        if 0 <= x < img.shape[1] and 0 <= y < img.shape[0]: cv2.circle(vis, (x, y), 2, col, -1)
cv2.putText(vis, 'green: confirmed convention   red: quaternion read the other way', (16, 34), cv2.FONT_HERSHEY_SIMPLEX, 0.85, (255, 255, 255), 2)
cv2.imwrite(out, vis, [cv2.IMWRITE_JPEG_QUALITY, 88]); print('wrote', out, vis.shape)
