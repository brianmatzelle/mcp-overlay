#!/usr/bin/env bash
# Serves the probe pages to the Quest over USB and opens the DevTools tunnel.
# Leave it running; Ctrl+C stops the server and removes the reverse tunnel.
set -euo pipefail
cd "$(dirname "$0")"

adb get-state >/dev/null 2>&1 || { echo "No Quest on adb (plug it in, allow USB debugging in the headset)"; exit 1; }
adb forward tcp:9222 localabstract:chrome_devtools_remote >/dev/null   # DevTools: http://localhost:9222/json
adb reverse tcp:8765 tcp:8765 >/dev/null                               # headset's localhost:8765 -> this machine
trap 'adb reverse --remove tcp:8765 >/dev/null 2>&1 || true' EXIT

echo "Probe pages at http://localhost:8765/ (open calib.html or index.html in the Quest browser once;"
echo "after that capture.mjs navigates the tab itself)."
python3 -m http.server 8765 --bind 127.0.0.1 --directory page
