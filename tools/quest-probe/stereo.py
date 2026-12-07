# Usage: stereo.py <captureDir>
# Epipolar check between the two back cameras: which reading of lensRotation fits the measured matches?
import sys, json, numpy as np, cv2
d = sys.argv[1]
r = json.load(open(f'{d}/capture.json'))
frames = {f['label']: f for f in r['preSessionFrames'] if f}
cams = {c['label']: c['settings'] for c in r['cameras']}
L, Rr = 'camera 1, facing back', 'camera 2, facing back'
def Rq(q):
    x,y,z,w = q['x'],q['y'],q['z'],q['w']
    return np.array([[1-2*y*y-2*z*z, 2*x*y-2*z*w, 2*x*z+2*y*w],[2*x*y+2*z*w, 1-2*x*x-2*z*z, 2*y*z-2*x*w],[2*x*z-2*y*w, 2*y*z+2*x*w, 1-2*x*x-2*y*y]])
def K(c):
    fx,fy,cx,cy,s = c['lensCalibration']; return np.array([[fx,s,cx],[0,fy,cy],[0,0,1]])
def T(c): t = c['lensTranslation']; return np.array([t['x'],t['y'],t['z']])
im1 = cv2.imread(f"{d}/{frames[L]['jpeg']}", cv2.IMREAD_GRAYSCALE)
im2 = cv2.imread(f"{d}/{frames[Rr]['jpeg']}", cv2.IMREAD_GRAYSCALE)
clahe = cv2.createCLAHE(3.0, (8,8)); im1, im2 = clahe.apply(im1), clahe.apply(im2)
sift = cv2.SIFT_create(6000, contrastThreshold=0.01)
k1, d1 = sift.detectAndCompute(im1, None); k2, d2 = sift.detectAndCompute(im2, None)
m = cv2.BFMatcher().knnMatch(d1, d2, k=2)
good = [a for a,b in m if a.distance < 0.7*b.distance]
p1 = np.array([k1[g.queryIdx].pt for g in good]); p2 = np.array([k2[g.trainIdx].pt for g in good])
print('keypoints', len(k1), len(k2), 'ratio-test matches', len(good))
# robust filter that does not assume either hypothesis
F, mask = cv2.findFundamentalMat(p1, p2, cv2.FM_RANSAC, 2.0, 0.999)
mask = mask.ravel().astype(bool); p1, p2 = p1[mask], p2[mask]
print('RANSAC inliers', len(p1), ' disparity dx median %.1f px, dy median %.2f px (dy = y_right - y_left)' % (np.median(p1[:,0]-p2[:,0]), np.median(p2[:,1]-p1[:,1])))
K1, K2 = K(cams[L]), K(cams[Rr]); R1, R2 = Rq(cams[L]['lensRotation']), Rq(cams[Rr]['lensRotation']); t1, t2 = T(cams[L]), T(cams[Rr])
def skew(v): return np.array([[0,-v[2],v[1]],[v[2],0,-v[0]],[-v[1],v[0],0]])
def resid(Rrel, trel):
    E = skew(trel) @ Rrel
    Fm = np.linalg.inv(K2).T @ E @ np.linalg.inv(K1)
    h1 = np.c_[p1, np.ones(len(p1))]; h2 = np.c_[p2, np.ones(len(p2))]
    l2 = h1 @ Fm.T                      # epipolar lines in image 2
    dist = np.sum(l2*h2, axis=1) / np.hypot(l2[:,0], l2[:,1])   # signed px distance of p2 from its line
    return dist
hyps = {
  'H1  p_head = R p_cam + t   (R is camera->head)': (R2.T @ R1, R2.T @ (t1 - t2)),
  'H2  p_cam = R (p_head - t) (R is head->camera)': (R2 @ R1.T, R2 @ (t1 - t2)),
  'no rotation at all (baseline only)':             (np.eye(3), np.array([-0.064,0,0])),
}
for name, (Rrel, trel) in hyps.items():
    e = resid(Rrel, trel)
    print('%-50s signed median %+.2f px   median |e| %.2f px   rms %.2f px' % (name, np.median(e), np.median(np.abs(e)), np.sqrt(np.mean(e**2))))
vis = cv2.drawMatches(cv2.imread(f"{d}/{frames[L]['jpeg']}"), [cv2.KeyPoint(float(x),float(y),1) for x,y in p1], cv2.imread(f"{d}/{frames[Rr]['jpeg']}"), [cv2.KeyPoint(float(x),float(y),1) for x,y in p2], [cv2.DMatch(i,i,0) for i in range(0,len(p1),max(1,len(p1)//60))], None)
cv2.imwrite(f'{d}/stereo-matches.jpg', cv2.resize(vis, None, fx=0.5, fy=0.5))
