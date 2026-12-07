# Usage: python3 watch.py [timeoutSeconds]   (needs numpy and Pillow)
# Polls the headset's view over adb; when it has changed from the starting view and then settled, runs capture.mjs
# into out/autoN. Useful when the headset starts out covered or asleep and someone is about to put it on.
import subprocess, time, io, sys, json, os
import numpy as np
from PIL import Image
D = os.path.dirname(os.path.abspath(__file__))
def shot():
    try:
        raw = subprocess.run(['adb', 'exec-out', 'screencap', '-p'], capture_output=True, timeout=20).stdout
        if len(raw) < 1000: return None, None
        im = Image.open(io.BytesIO(raw)).convert('L')
        left = im.crop((0, 0, im.size[0] // 2, im.size[1]))
        return np.asarray(left.resize((64, 64)), dtype=float), raw
    except Exception as e:
        return None, None
base, _ = shot()
prev, stable, t0, run = base, 0, time.time(), 0
deadline = float(sys.argv[1]) if len(sys.argv) > 1 else 560
while time.time() - t0 < deadline:
    time.sleep(2.5)
    cur, raw = shot()
    if cur is None: print('asleep/no screenshot', flush=True); continue
    d_base = float(np.abs(cur - base).mean()) if base is not None else 99
    d_prev = float(np.abs(cur - prev).mean()) if prev is not None else 99
    prev = cur
    stable = stable + 1 if d_prev < 5 else 0
    print('t=%3d  diff-from-start %.1f  diff-from-prev %.1f  stable %d' % (time.time() - t0, d_base, d_prev, stable), flush=True)
    if d_base > 12 and stable >= 2:
        run += 1
        out = f'{D}/out/auto{run}'
        os.makedirs(out, exist_ok=True)
        open(f'{out}/before.png', 'wb').write(raw)
        print('VIEW CHANGED AND SETTLED -> capture', run, flush=True)
        p = subprocess.run(['node', f'{D}/capture.mjs', out, '{"samples":3}'], capture_output=True, text=True, timeout=200)
        open(f'{out}/capture.log', 'w').write(p.stdout + p.stderr)
        ok = os.path.exists(f'{out}/capture.json') and '"requestSession": "GRANTED"' in p.stdout and '"frameIndex"' in p.stdout
        print('capture exit', p.returncode, 'ok' if ok else 'NOT OK', flush=True)
        print(p.stdout[-1500:] if not ok else '', flush=True)
        if ok: print('DONE', out, flush=True); sys.exit(0)
        stable = 0
print('GAVE UP (no usable view within the time limit)')
sys.exit(1)
