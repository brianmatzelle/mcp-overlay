# Usage: python3 device_calibration.py [--from-file sensorservice.txt] [--keep-serial] [out.json]
# Writes the headset's own calibration record (all six cameras: DeviceFromCamera 4x4, native intrinsics,
# Fisheye62 distortion) to device-calibration.json. It comes from `adb shell dumpsys sensorservice`, which
# needs no tracking and no browser. The serial number is blanked unless --keep-serial is given; the file
# is gitignored either way.
import json, os, subprocess, sys

args = sys.argv[1:]
keep_serial = '--keep-serial' in args
args = [a for a in args if a != '--keep-serial']
src = None
if '--from-file' in args:
    i = args.index('--from-file'); src = args[i + 1]; del args[i:i + 2]
out = args[0] if args else os.path.join(os.path.dirname(os.path.abspath(__file__)), 'device-calibration.json')

txt = open(src).read() if src else subprocess.run(
    ['adb', 'shell', 'dumpsys', 'sensorservice'], capture_output=True, text=True, timeout=60, check=True).stdout
marker = '"aname":"Syncboss IMU Android Sensor"'
if marker not in txt:
    sys.exit('no "Syncboss IMU Android Sensor" entry in the dump - is the headset connected and awake enough for adb?')
start = txt.rindex('{', 0, txt.index(marker))
entry, _ = json.JSONDecoder().raw_decode(txt[start:])
# "factory" and "online" are JSON documents stored as strings
cal = {k: (json.loads(v) if isinstance(v, str) else v) for k, v in entry['calibration'].items()}
if not keep_serial:
    for part in cal.values():
        if isinstance(part, dict) and isinstance(part.get('Device'), dict) and 'SerialNumber' in part['Device']:
            part['Device']['SerialNumber'] = ''
json.dump(cal, open(out, 'w'), indent=1)

print('wrote', out)
for c in cal['online']['CameraCalibration']:
    m = c['DeviceFromCamera']
    flat = [x for row in m for x in row] if isinstance(m[0], list) else m
    print('  camera Id %s  %-12s position in device frame (m): %+.4f %+.4f %+.4f' % (
        c['Id'], c.get('SensorType', ''), flat[3], flat[7], flat[11]))
print('Ids 4 and 5 are the RGB passthrough cameras.')
