# quest-probe

Test tools for finding out what the Quest 3 browser actually does: which WebXR features it grants, what the
passthrough cameras report, and whether something placed with the camera calibration lands where it should.
They drive the headset from this machine over USB (adb + Chrome DevTools Protocol), so nobody has to click
anything inside the headset. The results they produced are written up in the root `CLAUDE.md` (Known Gotchas,
Remote Debugging Quest 3 Browser).

Nothing here is part of the app or of `run.sh`.

## Setup

```bash
./start.sh        # DevTools tunnel on 9222, page server on 8765 reachable from the headset; leave running
```

Open `http://localhost:8765/calib.html` in the Quest browser once and accept the camera and XR prompts
(prompts cannot be answered remotely). After that everything runs from here. Needs Node 22+ (built-in
`WebSocket`), `adb`, and for the Python scripts OpenCV:

```bash
alias cvpy='uv run -q --with opencv-python-headless --with numpy python'
```

The headset has to be worn, in a lit room, for an XR session to start. `CLAUDE.md` lists the ways this fails
(tracking loss, a stuck XR runtime, a tab still holding the cameras) and how to recover.

## Capture

| File | What it does |
|---|---|
| `page/calib.html` | In one `immersive-ar` session: camera frames from both passthrough cameras, viewer pose, eye views, depth maps, planes, meshes, hit test, hands/controllers, and a per-frame pose log. Result is left in `window.__resultJson`. |
| `capture.mjs` | `node capture.mjs <outDir> [optsJson] [bannerText] [bannerMs]` — reloads `calib.html`, runs `runCapture(opts)` with a simulated user gesture, writes `capture.json` and the JPEG frames. |
| `watch.py` | Waits until the headset's view changes and settles (someone put it on), then runs `capture.mjs`. |
| `tabs.mjs` | Ends sessions and releases cameras in every probe tab and closes all but one. Run it when cameras fail with `NotReadableError`. |

Two captures cover the checks below:

```bash
# head still, full-size frames: for the alignment check
node capture.mjs out/static '{"samples":3}' 'Hold still and look at something with clear edges' 4000
# head turning left and right, half-size frames, pose log on: for the lag check
node capture.mjs out/motion '{"warmupFrames":110,"samples":24,"sampleGap":12,"fullMesh":false,"frameScale":0.5}' 'Turn your head slowly left and right' 3000
```

## Analysis

| File | Question it answers |
|---|---|
| `fine.py <dir>` | Do depth-map edges, projected through the viewer pose and the camera calibration, land on the image edges? Reports the leftover pitch/yaw offset per camera. This is the regression check for the pixel-to-ray formula. |
| `lag.py <dir>` | How old is a camera frame relative to the viewer-pose timeline? Needs a capture with the head moving. |
| `picture.py <dir> <sample> "<camera label>" <out.jpg>` | One picture: depth edges drawn on a frame, correct convention in green, reversed quaternion in red. |
| `analyze.py <dir> [sample]` | The broader first-look version: overlays depth, planes, meshes and hands under both readings of `lensRotation`, with a pitch sweep. |
| `stereo.py`, `stereo2.py <dir>` | Epipolar check between the two cameras. Could not separate the hypotheses on a dim scene; kept for reference. |
| `straight.py <dir>` | Are the frames undistorted? Edge bands are hand-picked per scene. Needs `device-calibration.json`. |
| `device_calibration.py` | Writes the headset's own calibration record (from `adb shell dumpsys sensorservice`) to `device-calibration.json`, serial number blanked. |
| `reference.py <dir>` | Writes `reference.json`: what the app's overlay maths must produce for this capture, computed with the numpy formulas above. |
| `detect.py <dir>` | Runs the app's YOLO endpoint (Garvis must be up) on the capture's frames and writes `detections.json`. |

Expected results on Quest Browser 158: `fine.py` offsets within about 0.5 degrees, `lag.py` about 80 ms against
the canvas draw and 50 ms against `captureTime`.

### Checking the app's code against a capture

The app's overlay maths (`xr-mcp-app/src/passthrough/`) can be run on a capture without the headset:

```bash
python3 reference.py out/static && python3 detect.py out/static
cd ../../xr-mcp-app
node scripts/check-passthrough.ts ../tools/quest-probe/out/static   # TypeScript == numpy reference
node scripts/check-placement.ts ../tools/quest-probe/out/static     # boxes placed from one camera land on the same objects in the other
```

## Running the app on the headset from here

```bash
(cd ../../xr-mcp-app && npx vite --mode usb --port 8765)   # plain http; Garvis on 8000 for /detect
adb reverse tcp:8765 tcp:8765
node run-app.mjs http://localhost:8765/ 40 out/app-run      # Enter AR, 40 s of console, screenshots, frame timing
node run-app.mjs http://localhost:8765/ 40 out/app-run --research   # the same, plus research cards from a stand-in result
```

Port 8765 is used because camera and XR permissions are remembered per origin, and `http://localhost:8765`
is the origin they were granted to for the probe pages. The probe page server (`start.sh`) uses the same
port: run one or the other.

`run-app.mjs` never uses the microphone. By default the page's audio requests fail, so the app's voice
connection never starts. With `--research` the page gets a silent microphone and a pretend `/ws/voice`
socket that lives inside the page: the camera frames the app sends stay there, one of them is run through
Garvis's `/detect`, and the answer is handed back as a `research-visible-objects` result for that frame.
That exercises the whole client path (frame ids, pose lookup, cards above the objects) without Deepgram,
Claude or ElevenLabs. Add `--unworn` when the headset is resting on a desk: it overrides the proximity
sensor for the run and restores it afterwards.

At the end it prints the session's frame timing (frames per second, late frames, the page's work per frame)
and how long the calls that block the main thread took (`drawImage`, `toDataURL`, `readPixels`). Leave out
the screenshot directory for clean timing: pulling screenshots loads the headset.

## Feature probes and DevTools helpers

| File | What it does |
|---|---|
| `page/index.html` | Three probes: `probeCameraAccess()`, `probeFeatures()`, `probeUserMedia()`. Results also go to `localStorage.probeHistory`. |
| `cdp.mjs` | `node cdp.mjs <urlSubstring> '<expression>' [timeoutMs]` — evaluates an expression in a headset tab with a user gesture and prints the result and console output. E.g. with the tab on `index.html`: `node cdp.mjs 8765 'run(probeFeatures)'`. |
| `probe-with-shots.mjs` | Same, and takes headset screenshots while the expression is pending (to see a permission prompt). Needs `ffmpeg`. |
| `cdp-tests.mjs` | Which DevTools commands work on the Quest browser (screenshot, mouse, keyboard, permission grants). |
| `flags.mjs` | Lists `chrome://flags` entries that mention camera / WebXR / passthrough. |

## Privacy

Captures contain camera images of the room, and the raw calibration dump contains the device serial number.
`out/`, `device-calibration.json`, `sensorservice.txt` and every image in this folder are gitignored. Keep it
that way — this repo is public.
