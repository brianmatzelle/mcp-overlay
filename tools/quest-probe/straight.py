# Usage: straight.py <captureDir> [device-calibration.json]   (write the calibration file with device_calibration.py)
# The edge bands in the table below are pixel regions picked by hand for one scene - re-pick them for a new capture.
# Is the browser image rectilinear (undistorted)? Fit long physical straight edges and measure their bow,
# and compare with the bow the headset's native fisheye model would produce if the image were a raw crop.
import sys, os, json, numpy as np, cv2
d = sys.argv[1]
cal_path = sys.argv[2] if len(sys.argv) > 2 else os.path.join(os.path.dirname(os.path.abspath(__file__)), 'device-calibration.json')
cal = json.load(open(cal_path))['online']['CameraCalibration']
def fisheye62(c, xu, yu):
    k = c['Distortion']['Coefficients']; r = np.hypot(xu, yu); th = np.arctan(r)
    poly = 1 + sum(k[i] * th ** (2 * (i + 1)) for i in range(6))
    s = np.where(r > 1e-9, th * poly / np.maximum(r, 1e-9), 1.0)
    return xu * s, yu * s
def edge_points(gray, axis, lo, hi, band):
    g = cv2.GaussianBlur(gray, (0, 0), 1.5).astype(np.float32)
    grad = np.abs(cv2.Sobel(g, cv2.CV_32F, 1, 0) if axis == 'v' else cv2.Sobel(g, cv2.CV_32F, 0, 1))
    pts = []
    for a in range(lo, hi, 4):
        prof = grad[a, band[0]:band[1]] if axis == 'v' else grad[band[0]:band[1], a]
        j = int(np.argmax(prof))
        if prof[j] < 6 or j < 2 or j > len(prof) - 3: continue
        y0, y1, y2 = prof[j - 1], prof[j], prof[j + 1]; sub = 0.5 * (y0 - y2) / (y0 - 2 * y1 + y2 + 1e-9)
        pts.append((a, band[0] + j + sub))
    return np.array(pts)
for fname, camid, K, edges in [
    ('pre-cam1.jpg', '5', (864.5, 633.6, 636.2), [('box left edge (vertical)', 'v', 150, 760, (290, 380)), ('desk edge (horizontal)', 'h', 20, 620, (750, 810))]),
    ('pre-cam2.jpg', '4', (863.7, 643.0, 639.2), [('box left edge (vertical)', 'v', 150, 760, (470, 560)), ('desk edge (horizontal)', 'h', 20, 900, (750, 810))]),
]:
    gray = cv2.imread(f'{d}/{fname}', cv2.IMREAD_GRAYSCALE); c = next(x for x in cal if x['Id'] == camid); f, cx, cy = K
    print(fname)
    for name, axis, lo, hi, band in edges:
        p = edge_points(gray, axis, lo, hi, band)
        if len(p) < 20: print('  ', name, 'too few edge points', len(p)); continue
        a, b = p[:, 0], p[:, 1]
        lin = np.polyfit(a, b, 1); res = b - np.polyval(lin, a)
        keep = np.abs(res) < 3 * np.median(np.abs(res)) + 1.5; a, b = a[keep], b[keep]
        lin = np.polyfit(a, b, 1); res = b - np.polyval(lin, a)
        quad = np.polyfit(a, b, 2); bow = quad[0] * ((a.max() - a.min()) / 2) ** 2
        # what bow would a raw fisheye crop give for this same straight line?
        aa = np.linspace(a.min(), a.max(), 50); bb = np.polyval(lin, aa)
        xu, yu = ((bb - cx) / f, (aa - cy) / f) if axis == 'v' else ((aa - cx) / f, (bb - cy) / f)
        xd, yd = fisheye62(c, xu, yu)
        A, B = ((yd * f + cy), (xd * f + cx)) if axis == 'v' else ((xd * f + cx), (yd * f + cy))
        q2 = np.polyfit(A, B, 2); bow_fish = q2[0] * ((A.max() - A.min()) / 2) ** 2
        print('   %-26s %3d pts over %4.0f px: straight-line fit rms %.2f px, measured bow %+.1f px | a raw fisheye crop would bow %+.1f px' % (name, len(a), a.max() - a.min(), np.sqrt(np.mean(res ** 2)), bow, bow_fish))
