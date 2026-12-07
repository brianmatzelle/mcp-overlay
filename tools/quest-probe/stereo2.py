# Usage: stereo2.py <captureDir> [preSessionFrames|postSessionFrames|<sampleIndex>]
# Epipolar check, v2: band-guided matching for more matches spread over the image, and a per-region breakdown.
import sys, json, numpy as np, cv2
d = sys.argv[1]; key = sys.argv[2] if len(sys.argv) > 2 else 'preSessionFrames'
r = json.load(open(f'{d}/capture.json'))
src = r[key] if key in r else r['samples'][int(key)]['frames']
frames = {f['label']: f for f in src if f}
cams = {c['label']: c['settings'] for c in r['cameras']}
L, Rr = 'camera 1, facing back', 'camera 2, facing back'
def Rq(q):
    x,y,z,w = q['x'],q['y'],q['z'],q['w']
    return np.array([[1-2*y*y-2*z*z, 2*x*y-2*z*w, 2*x*z+2*y*w],[2*x*y+2*z*w, 1-2*x*x-2*z*z, 2*y*z-2*x*w],[2*x*z-2*y*w, 2*y*z+2*x*w, 1-2*x*x-2*y*y]])
def K(c):
    fx,fy,cx,cy,s = c['lensCalibration']; return np.array([[fx,s,cx],[0,fy,cy],[0,0,1]])
def T(c): t = c['lensTranslation']; return np.array([t['x'],t['y'],t['z']])
c1 = cv2.imread(f"{d}/{frames[L]['jpeg']}"); c2 = cv2.imread(f"{d}/{frames[Rr]['jpeg']}")
clahe = cv2.createCLAHE(4.0, (8,8))
im1, im2 = clahe.apply(cv2.cvtColor(c1, cv2.COLOR_BGR2GRAY)), clahe.apply(cv2.cvtColor(c2, cv2.COLOR_BGR2GRAY))
sift = cv2.SIFT_create(20000, contrastThreshold=0.004, edgeThreshold=20)
k1, d1 = sift.detectAndCompute(im1, None); k2, d2 = sift.detectAndCompute(im2, None)
P1 = np.array([k.pt for k in k1]); P2 = np.array([k.pt for k in k2])
# guided: candidate must lie in a generous band (|dy| <= 25 px, 0 <= x_left - x_right <= 450) - wide enough to hold every hypothesis
good = []
for i in range(len(P1)):
    dx = P1[i,0] - P2[:,0]; dy = P2[:,1] - P1[i,1]
    cand = np.where((dx >= -5) & (dx <= 450) & (np.abs(dy) <= 25))[0]
    if len(cand) < 2: continue
    dist = np.linalg.norm(d2[cand] - d1[i], axis=1)
    o = np.argsort(dist)
    if dist[o[0]] < 0.75 * dist[o[1]] and dist[o[0]] < 250: good.append((i, cand[o[0]]))
# mutual check
back = {}
for i, j in good: back.setdefault(j, []).append(i)
good = [(i, j) for i, j in good if len(back[j]) == 1]
p1 = np.array([P1[i] for i, j in good]); p2 = np.array([P2[j] for i, j in good])
print('keypoints', len(k1), len(k2), ' guided matches', len(good))
# drop gross outliers by local consistency of dy (median filter over neighbours in x)
dy = p2[:,1] - p1[:,1]
keep = np.abs(dy - np.median(dy)) < 12
p1, p2 = p1[keep], p2[keep]
K1, K2 = K(cams[L]), K(cams[Rr]); R1, R2 = Rq(cams[L]['lensRotation']), Rq(cams[Rr]['lensRotation']); t1, t2 = T(cams[L]), T(cams[Rr])
def skew(v): return np.array([[0,-v[2],v[1]],[v[2],0,-v[0]],[-v[1],v[0],0]])
def resid(Rrel, trel):
    Fm = np.linalg.inv(K2).T @ skew(trel) @ Rrel @ np.linalg.inv(K1)
    h1 = np.c_[p1, np.ones(len(p1))]; h2 = np.c_[p2, np.ones(len(p2))]
    l2 = h1 @ Fm.T
    return np.sum(l2*h2, axis=1) / np.hypot(l2[:,0], l2[:,1])
hyps = {
  'H1 R=cam->head': (R2.T @ R1, R2.T @ (t1 - t2)),
  'H2 R=head->cam': (R2 @ R1.T, R2 @ (t1 - t2)),
  'identity      ': (np.eye(3), np.array([-0.064,0,0])),
}
E = {n: resid(*v) for n, v in hyps.items()}
# robust inlier set: a match counts if it is within 3 px of the epipolar line under at least one hypothesis
inl = np.min(np.abs(np.stack(list(E.values()))), axis=0) < 3
print('kept after dy filter', len(p1), ' consistent with at least one hypothesis', int(inl.sum()))
disp = p1[:,0] - p2[:,0]
regions = {'all': np.ones(len(p1), bool), 'left third (x<427)': p1[:,0] < 427, 'middle third': (p1[:,0] >= 427) & (p1[:,0] < 853), 'right third (x>853)': p1[:,0] >= 853,
           'near (disp>80px, <0.7m)': disp > 80, 'far (disp<40px, >1.4m)': disp < 40}
for rn, rm in regions.items():
    m = rm & inl
    if m.sum() < 5: print('%-26s n=%d (too few)' % (rn, m.sum())); continue
    print('%-26s n=%3d  ' % (rn, m.sum()) + '   '.join('%s med %+5.2f |med| %4.2f' % (n, np.median(e[m]), np.median(np.abs(e[m]))) for n, e in E.items()))
vis = np.hstack([c1, c2])
for (a, b), ok in zip(zip(p1, p2), inl):
    if not ok: continue
    cv2.circle(vis, (int(a[0]), int(a[1])), 5, (0,255,0), 2); cv2.circle(vis, (int(b[0])+1280, int(b[1])), 5, (0,255,0), 2)
cv2.imwrite(f'{d}/stereo2-matches.jpg', cv2.resize(vis, None, fx=0.5, fy=0.5))
np.save(f'{d}/stereo2-p1.npy', p1[inl]); np.save(f'{d}/stereo2-p2.npy', p2[inl])
