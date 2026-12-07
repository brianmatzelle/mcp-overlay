# Usage: python3 detect.py <captureDir> [garvisUrl]      (needs Pillow; Garvis must be running)
# Runs YOLO (the Garvis /detect endpoint, the one the app uses) on every back-camera frame of a capture,
# at the 640 px size the app sends, and writes <captureDir>/detections.json keyed "<sample>|<camera label>".
# Input for xr-mcp-app/scripts/check-placement.ts.
import sys, json, base64, io, urllib.request
from PIL import Image

d = sys.argv[1]
url = (sys.argv[2] if len(sys.argv) > 2 else 'http://127.0.0.1:8000').rstrip('/') + '/detect'
r = json.load(open(f'{d}/capture.json'))
out = {}
for si, s in enumerate(r['samples']):
    for f in s.get('frames') or []:
        if not f or 'back' not in f['label']: continue
        im = Image.open(f"{d}/{f['jpeg']}").convert('RGB').resize((640, 640), Image.BILINEAR)
        buf = io.BytesIO(); im.save(buf, 'JPEG', quality=70)
        body = json.dumps({'image_base64': base64.b64encode(buf.getvalue()).decode(), 'confidence': 0.25, 'max_detections': 15}).encode()
        res = json.load(urllib.request.urlopen(urllib.request.Request(url, data=body, headers={'Content-Type': 'application/json'}), timeout=120))
        out[f"{si}|{f['label']}"] = res
        print(si, f['label'], [(x['class'], x['confidence']) for x in res.get('detections', [])])
json.dump(out, open(f'{d}/detections.json', 'w'))
print('wrote', f'{d}/detections.json')
