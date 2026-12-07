# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Vision

**mcp-overlay** is building a WebXR application where an AI assistant (Garvis) overlays the user's real-world vision with MCP App UIs that annotate objects in real time.

**Concrete example:** In a grocery store, look at different brands of chicken. Garvis detects them via computer vision, researches them via MCP tools (web search, nutrition APIs), and renders floating MCP App UI panels anchored to each product in AR space — all triggered by voice or gaze.

The subprojects below are building blocks toward this unified goal, each contributing essential capabilities that will be composed together. **`xr-mcp-app/`** is the integration point where these capabilities converge.

## Repository Overview

Monorepo containing six subprojects. `garvis/`, `mcp-app-sandbox/`, `manim-mcp/` and `vision-explorer2/` have their own CLAUDE.md; `xr-mcp-app/` and `vision-research-server/` are documented only here. `wiki/` holds longer-form docs (architecture, voice pipeline, WebXR rendering).

- **`xr-mcp-app/`** — **[XR + MCP Integration]** The unified app. Renders MCP tool results as native 3D overlays in WebXR (Quest 3 AR), triggered exclusively by Garvis voice commands. Browser mode is a simple launcher (title + Enter AR button). React + Three.js + @react-three/xr frontend, voice connection to Garvis server.
- **`garvis/`** — **[XR + Voice + Detection]** XR voice assistant for Meta Quest 3 / WebXR. Real-time bidirectional audio (Deepgram STT → Claude LLM → Eleven Labs TTS) over WebSocket, with YOLOv8 object detection and DeepFace face detection rendered as AR overlays. Python FastAPI + FastMCP backend, React + Three.js + WebXR frontend.
- **`mcp-app-sandbox/`** — **[MCP App UI Rendering]** Browser-based MCP server interaction tool. Connect to any MCP server, execute tools, view MCP App UIs in sandboxed iframes, chat with Claude-powered agent. Also hosts MCP servers: `mta-subway/` (port 3001), `citibike/` (port 3002), `crackstreams/` (port 3003). React + Vite frontend, Express backend.
- **`vision-research-server/`** — **[Vision + MCP Tool]** FastMCP server providing `research-visible-objects` tool. YOLOv8 object detection + Claude Vision enrichment in parallel. Returns JSON with detection coords, class, identification, and enrichment. Python FastAPI + FastMCP backend (port 3004).
- **`vision-explorer2/`** — **[Standalone Vision App]** Real-time object detection web app. Client-side YOLO v8 inference via ONNX Runtime Web, with Claude Vision enrichment over WebSocket. React + Zustand + Tailwind frontend (pnpm), FastAPI backend. Standalone — not integrated into `run.sh`.
- **`manim-mcp/`** — **[Tool Patterns + Streaming]** AI math tutoring platform. Renders Manim animations from math expressions via MCP tools, streams Claude responses via SSE. Python FastAPI + FastMCP backend, Next.js 15 frontend, AWS infrastructure.

`tools/quest-probe/` is not a subproject: it holds the test pages and scripts that drive the Quest browser over USB (feature probes, calibration captures, alignment and lag checks, running the app remotely). Its README lists them.

## XR MCP App Architecture — `xr-mcp-app/`

The integration app that composes capabilities from the other subprojects. Dual-mode rendering: browser (DOM) and XR (3D).

### Architecture
```
App.tsx
├── Browser mode: title + "Enter AR" button (launcher only, no auto-loading)
└── Canvas > XR
      └── <XRScene />   (all hooks live here: useVoiceAssistant, useGazeAnchor,
            │            useXRCamera, useCameraFrameSender, useDetection)
            ├── <Window> + <ChatWindow3D />        (visor-follow, left side)
            ├── <Window> + <VoiceIndicator3D />    (bottom of FOV; title-bar actions: YOLO toggle, mute)
            ├── <Window> + <SubwayArrivals3D />    (tool: subway-arrivals)
            ├── <Window> + <CitiBikeStatus3D />    (tool: citibike-status)
            ├── <Window> + <SportsSearch3D />      (tool: search-streams)
            ├── <Window> + <VideoPlayer3D />       (tool: show-stream → stream_url, HLS)
            ├── <DetectionOverlay3D />             (live YOLO boxes on the objects — continuous, not voice-triggered)
            └── <ObjectAnnotations3D />            (tool: research-visible-objects, a card above each object)
```

**Wiring a tool result to a panel touches three places**, and missing any one fails silently:
1. `garvis/server/config.py` `MCP_SERVERS` — the bridge only discovers tools from servers listed here.
2. `garvis/server/voice/pipeline.py` `_RENDERABLE_MCP_TOOLS` — an allowlist; a tool not in it is still called and spoken about, but its result is never sent to the client.
3. `xr-mcp-app/src/App.tsx` `XRScene` — reads `voice.mcpToolResults['<tool-name>']` and renders the matching component.

All XR panels are draggable, resizable `Window` components (ported from garvis `Window.tsx`). Users can grab the title bar to reposition any window in 3D space and use the resize handle to scale. Positions persist to localStorage. MCP tool results only appear when triggered by voice through Garvis — the app is voice-first.

Vision overlays (`DetectionOverlay3D`, `ObjectAnnotations3D`) are placed **on the objects they describe**, in world space: see Overlay Placement below. Gaze anchoring is the fallback for research results when the camera frame has no pose.

### Voice-Triggered MCP Flow (XR Mode)
```
User speaks → Mic (16kHz PCM) → WebSocket → Garvis server (port 8000)
→ Deepgram STT → Claude LLM (with MCP tools from bridge)
→ Claude calls MCP tool → MCP Bridge → HTTP to MTA (port 3001) or Citibike (port 3002)
→ Tool result sent to client: {"type": "mcp_tool_result", "tool_name": "...", "content": [...]}
→ Claude generates spoken response → ElevenLabs TTS → MP3 audio to client
→ Client renders: SubwayArrivals3D / CitiBikeStatus3D + ChatWindow3D + audio playback
```

### Camera Frame Flow
`useXRCamera().captureFrame` feeds two independent consumers, both served by the Garvis server. It returns `{ base64, record }`; the `FrameRecord` says where the frame was taken from (see Overlay Placement):
```
useCameraFrameSender (1 fps, full 1280x1280)
  → WebSocket JSON {"type": "camera_frame", "frame": <base64 JPEG>, "frame_id": <record.id>}
  → VoicePipeline._latest_frame / _latest_frame_id
  → injected as image_base64 when Claude calls research-visible-objects
    (no frame yet → the tool returns "No camera frame available" without calling the vision server)
  → the result goes back as {"type": "mcp_tool_result", ..., "frame_id": <id of the frame the tool saw>}
  → App.tsx looks the record up with getFrame(frameId) → ObjectAnnotations3D

useDetection (3 fps, scaled to 640 px) → POST /detect (YOLO on Garvis, port 8000)
  → detections + the record of the frame they were found in → DetectionOverlay3D
```
`preAcquireCamera()` is called from an `xrStore` subscription at the moment the session is created: the Quest browser only hands out the passthrough camera during session init — before or after, `getUserMedia` returns the front camera. It asks for `camera 2, facing back` (the right-hand one) at its native 1280x1280, the size the calibration was checked at.

### Overlay Placement
A box in a camera image becomes a place in the room in three steps, all in `xr-mcp-app/src/passthrough/` (pure maths, no React):
```
Every XR frame (useXRCamera):
  viewer pose → PoseHistory (last ~1.3 s)

captureFrame():
  drawImage(video) → JPEG
  pose time = the video frame's captureTime − 50 ms   (or read time − 80 ms if captureTime is unknown)
  FrameRecord.pose = framePoseFromViewer(calibration from track.getSettings(), viewer pose at that time)

Next XR frame:
  DepthReader.read() → the depth map of the eye on the camera's side, read back to the CPU
  FrameRecord.depth = buildDepthGrid()   (48x48 grid: nearest distance per cell, as seen from the camera)

When boxes arrive for that frame (placement.ts measureBoxes):
  distance = median of the grid over the middle of the box  (other boxes' median, else 1.5 m, if uncovered)
  world point = pixelToWorld(pose, u, v, distance)
```
`DetectionOverlay3D` draws each box at that point, facing the camera, scaled by distance so line widths and labels keep their apparent size; boxes stay fixed in the room until the next result. `ObjectAnnotations3D` puts a card just above each object and turns it towards the viewer. A frame without a pose (no calibration on the track: any device but a Quest) falls back to the old head-locked plane with hand-tuned offsets.

Checked without a headset against captures from `tools/quest-probe`: `scripts/check-passthrough.ts` (the TypeScript reproduces the numpy reference that was verified against camera images) and `scripts/check-placement.ts` (boxes placed from the right camera land where YOLO finds the same objects in the left camera: median 1.8 px off at 640 px, against 20 px at a fixed 1.5 m). **Run on the headset 2026-12-07** (Quest Browser 158, driven by `tools/quest-probe/run-app.mjs`): the session starts with `depth-sensing`, the depth readback inside three.js's frame works (no GL errors, about 1 ms per read), boxes sit on small objects (phone, bowl, keyboard, cup), and research cards — from a stand-in result made by `run-app.mjs --research`, not from the real voice path — float above their objects and stay put as the head moves. A healthy run logs `[XRCamera] Camera calibration`, `Depth sensing available`, `First depth map`, `[Detection] placed:` and, per research result, `[Annotations] placed above the objects:`. Known limits: an object that reaches past the camera image (73° across, narrower than the eye's view) gets a box cut off at the image edge; a box is where the object was when its frame was taken, so something moving trails by the detection delay (about 150 ms plus the wait for the next frame).

### Gaze Anchoring (Vision Research fallback)
Used for `research-visible-objects` only when the result's frame has no camera pose (see Overlay Placement); the anchor is still captured on every utterance.
```
Every frame:
  useXRHitTest('viewer') → hitPositionRef (3D surface point under gaze)
  useFrame → cameraGazeRef (fallback: camera + direction * 1.5m)

User speaks:
  isListening: false → true (detected in useFrame for same-frame hit data)
  → latestGazeRef = hitPositionRef ?? cameraGazeRef

~2-4 seconds later:
  onMCPToolResult('research-visible-objects', data)
  → consumeGaze('research-visible-objects')
  → toolAnchors['research-visible-objects'] = latestGazeRef

Render:
  <ObjectAnnotations3D worldPosition={toolAnchors['research-visible-objects']} />
  → useFrame: lerp to worldPosition, lookAt(camera) billboard
```

The `useGazeAnchor` hook runs `useXRHitTest('viewer')` every frame (from `@react-three/xr`) to cache the 3D surface point the user is looking at. When speech starts (`isListening` transitions `false → true`), it captures that point. When the vision tool result arrives, `consumeGaze()` copies it into `toolAnchors`. `ObjectAnnotations3D` receives the world position and renders annotation cards at that fixed point, billboarding toward the camera.

If hit testing returns no results (empty space, unsupported device), falls back to camera position + gaze direction * 1.5m. The `hit-test` feature is already in `optionalFeatures` in the XR session config.

Only `research-visible-objects` uses gaze anchoring. Other tool panels (subway, citibike, sports, video) remain in visor (HUD) mode. The `Window` component supports a `worldPosition` prop for future expansion to anchor other panels.

### Key Files
- `xr-mcp-app/src/App.tsx` — Top-level: XR store + session features, `XRScene` (all hooks, per-tool result extraction, panel layout and visibility)
- `xr-mcp-app/src/hooks/useXRCamera.ts` — Camera capture: tries WebXR raw camera access, falls back to getUserMedia; `preAcquireCamera()` for session-init timing. Keeps the viewer pose history, attaches a pose and a depth grid to every captured frame (`FrameRecord`), `getFrame(id)` finds recent ones
- `xr-mcp-app/src/passthrough/` — `cameraModel.ts` (calibration → pinhole camera in world space, pixel ↔ world), `poseHistory.ts`, `depthReader.ts` (GPU depth map → CPU, with GL state saved and restored around it), `depthGrid.ts` (depth map → distances as the camera sees them), `placement.ts` (distance per box)
- `xr-mcp-app/scripts/check-passthrough.ts`, `check-placement.ts` — headset-free checks of the above (run with `node`)
- `xr-mcp-app/src/hooks/useCameraFrameSender.ts` / `useDetection.ts` — the two frame consumers (see Camera Frame Flow)
- `xr-mcp-app/src/hooks/useVoiceAssistant.ts` — XR hook: bridges GarvisClient events → React state (messages, mcpToolResults map keyed by tool name, voice status)
- `xr-mcp-app/src/hooks/useGazeAnchor.ts` — Continuous WebXR hit testing from viewer + gaze capture on speech onset. Provides `toolAnchors` (world positions keyed by tool name) and `consumeGaze()` to anchor tool results
- `xr-mcp-app/src/voice/garvis-client.ts` — WebSocket voice client: mic capture, PCM streaming, TTS playback, MCP tool result handling
- `xr-mcp-app/src/components/XRWindow.tsx` — Draggable, resizable 3D window container (ported from garvis `Window.tsx`). Drag via title bar pointer events, resize via bottom-right handle, camera-follow visor/yaw/world-anchored modes, localStorage persistence via `storageKey` prop
- `xr-mcp-app/src/components/SubwayArrivals3D.tsx` — Parses subway JSON → 3D text: station name, colored line circle, direction arrows, arrival times
- `xr-mcp-app/src/components/CitiBikeStatus3D.tsx` — Parses citibike JSON → 3D text: station name, classic/ebike counts (color-coded), docks, capacity bar, status badges
- `xr-mcp-app/src/components/ChatWindow3D.tsx` — 3D chat transcript with status bar, color-coded user/assistant messages
- `xr-mcp-app/src/components/VoiceIndicator3D.tsx` — Status sphere (green/yellow/blue/gray/red) with pulse animation. Camera-following handled by parent Window
- `xr-mcp-app/src/design-system.ts` — Garvis design tokens (colors, spacing, typography, radii, opacity, animation, zLayers, windowDefaults) + `PointerEvent3D`/`HorizontalMode` types + `createRoundedRectGeometry`
- `xr-mcp-app/src/mcp.ts` — Lightweight fetch-based MCP client (JSON-RPC 2.0, session management)

### Design Decisions
- **No XRDomOverlay**: Quest 3 silently ignores `dom-overlay` (it's a handheld AR feature). All XR UI must be Three.js 3D objects.
- **Draggable windows**: `Window` component (ported from garvis `Window.tsx`) supports drag (title bar pointer events with `setPointerCapture`), resize (bottom-right handle, distance-based scaling 0.5x–2.0x), close button, and localStorage persistence. Three positioning modes via `useFrame()` + `lerp`/`slerp` smoothing: visor (camera-locked HUD), yaw (world-horizontal), and world-anchored (`worldPosition` prop — fixed in world space, billboard toward camera). During drag, position updates instantly; when idle, lerps smoothly (0.15 factor).
- **Gaze anchoring**: `useGazeAnchor` hook captures the user's gaze position at speech onset using continuous WebXR hit testing (`useXRHitTest('viewer')`). The position is captured in `useFrame` (not `useEffect`) to use same-frame hit data. Falls back to camera direction * 1.5m when no surface is detected. Currently only used for `research-visible-objects`; other panels stay in visor mode.
- **Multi-tool result state**: `useVoiceAssistant` stores `mcpToolResults` as a `Record<string, MCPToolResult>` keyed by tool name, so multiple MCP panels (subway, citibike, etc.) can coexist simultaneously. Each panel auto-shows when new data arrives and can be independently closed.
- **Data-driven 3D rendering**: Instead of embedding HTML iframes in XR, we parse the MCP tool result `content[0].text` JSON and render it as `<Text>` and `<mesh>` primitives. This is pure WebGL and works reliably on Quest 3.
- **Design tokens from Garvis**: `design-system.ts` inlines a minimal subset of `garvis/xr-client/src/design-system/tokens.ts` and `primitives.ts` to avoid cross-project imports.
- **No React StrictMode**: Removed from `main.tsx` because StrictMode double-fires effects, which creates duplicate WebSocket connections to the voice server.
- **Connection deduplication**: `useVoiceAssistant` uses a `connectingRef` guard to prevent duplicate WebSocket connections during async connect handshake. Server-side `_processing` flag in `VoicePipeline` prevents overlapping speech-end handling.

## Building Blocks for Unified Vision

How each subproject contributes to the goal of AR-overlaid MCP App UIs. See each subproject's own CLAUDE.md for detailed file references and conventions.

- **WebXR Rendering** (`garvis/`): AR passthrough with React Three Fiber + `@react-three/xr`. `pixelToPlane()` maps 2D detection coordinates to 3D-space overlays.
- **Object Detection** (`garvis/`): Client captures frames → base64 JPEG → server. YOLOv8 (80 COCO classes) + DeepFace faces → 3D bounding boxes with labels.
- **Voice Pipeline** (`garvis/`): Real-time STT → LLM → TTS over WebSocket. Deepgram STT with VAD, Claude with tool calling, ElevenLabs TTS. Binary frames = audio, JSON frames = control.
- **MCP Bridge** (`garvis/`): Server-side client connects to external MCP servers at startup, discovers tools, routes Claude tool calls via HTTP JSON-RPC 2.0. Configured in `garvis/server/config.py`.
- **Vision Research** (`vision-research-server/`): `research-visible-objects` MCP tool — YOLOv8 detection + Claude Vision enrichment in parallel. Garvis auto-injects latest camera frame.
- **Live Sports Streaming** (`mcp-app-sandbox/crackstreams/`): `search-streams` and `show-stream` tools. Provider registry pattern, HLS proxy with CDN selection.
- **MCP App UI Rendering** (`mcp-app-sandbox/`): `AppRenderer` from `@mcp-ui/client` renders HTML apps in double-iframe sandbox. `registerAppTool()` returns `structuredContent.resource.uri` pointing to bundled HTML.
- **Agentic Tool Loop** (`mcp-app-sandbox/` + `manim-mcp/`): Backend Claude API + MCP tool execution with SSE streaming. Up to 10 turns (sandbox) or 100 (manim).
- **Client ECS State** (`garvis/`): Koota entity-component-system. Traits: ChatHistory, VoiceState, ActiveVideo, VisorConfig.

### MCP Server Integration Patterns
- **Python**: FastMCP (`@mcp.tool()`) with `mcp.http_app()` mounted on FastAPI at `/mcp`. Used by garvis, vision-research-server, crackstreams, manim-mcp.
- **JS/TS**: `@modelcontextprotocol/sdk` `McpServer` + `StreamableHTTPServerTransport`. Used by mta-subway, citibike.
- **Browser clients**: Lightweight JSON-RPC 2.0 over fetch with `mcp-session-id` header (no SDK dependency). See `mcp-app-sandbox/src/mcp.ts` and `xr-mcp-app/src/mcp.ts`.
- **Garvis** acts as both MCP server and MCP client, but its only native tool is `ping` (excluded from Claude). Every tool Claude can call in conversation comes through the bridge from the 4 external servers. The bridge connects once, at Garvis startup: a server that isn't up yet is logged (`Failed to connect to MCP server ...`) and skipped, and its tools stay missing until Garvis restarts. `run.sh` therefore waits for ports 3001–3004 before starting Garvis; when starting services by hand, check Garvis's startup log for one `Connected to MCP server:` line per server.

## Quick Start Commands

### All Services (from repo root)
```bash
./run.sh                       # Start all 6 services, Ctrl+C stops all
# MTA (3001) + Citibike (3002) + CrackStreams (3003) + Vision Research (3004) + Garvis (8000) + XR app (5174)
```

`run.sh` installs nothing for Node. On a fresh checkout, first run `npm install` in `mcp-app-sandbox/mta-subway`, `mcp-app-sandbox/citibike` and `xr-mcp-app`. The three Python services install themselves on first start (`uv run` creates `.venv` from `uv.lock`); Garvis pulls torch + TensorFlow, so its first start is slow.

### Garvis (from `garvis/`)
```bash
./run-all.sh                   # Start both server (8000) and client (5173)
cd server && uv sync && uv run uvicorn main:app --host 0.0.0.0 --port 8000 --reload
cd xr-client && npm install && npm run dev
cd xr-client && npm run lint   # ESLint
```

### Manim MCP (from `manim-mcp/`)
```bash
./start-app.sh                 # tmux session with server + web client
cd server && uv sync && uv run uvicorn server:app --host 0.0.0.0 --port 8000 --reload
cd server && uv run pytest     # Tests
cd server && uv run ruff check . && uv run black .  # Lint + format
cd web-client && npm install && npm run dev          # Next.js dev (port 3000)
```

### XR MCP App (from `xr-mcp-app/`)
```bash
npm run dev                    # Vite dev server (HTTPS, port 5174)
npx vite --mode usb --port 8765  # plain http, for a headset on USB (adb reverse tcp:8765 tcp:8765 → http://localhost:8765)
npm run build                  # tsc -b && vite build
npx tsc -b                     # Type check only
node scripts/check-passthrough.ts [captureDir]   # overlay maths; captureDir = a tools/quest-probe capture with reference.json
node scripts/check-placement.ts <captureDir>     # end-to-end placement on a capture (needs detections.json)
# Requires: MTA MCP server on port 3001, Citibike MCP server on port 3002, Garvis server on port 8000 (for voice)
```

### MCP App Sandbox (from `mcp-app-sandbox/`)
```bash
npm run dev                    # Vite (5180) + Express API (5181) concurrently
npm run build                  # tsc && vite build
cd mta-subway && npm run dev   # MTA MCP server (port 3001)
cd citibike && npm run dev     # Citibike MCP server (port 3002)
cd crackstreams && uv run uvicorn main:app --host 0.0.0.0 --port 3003 --reload  # CrackStreams MCP server
```

### Vision Research Server (from `vision-research-server/`)
```bash
uv sync && uv run uvicorn server:app --host 0.0.0.0 --port 3004 --reload
```

### Vision Explorer 2 (from `vision-explorer2/`, standalone)
```bash
cd frontend && pnpm install && pnpm dev    # Port 5173
cd backend && pip install -r requirements.txt && uvicorn main:app --reload --port 8000
# Note: backend port 8000 conflicts with Garvis — cannot run simultaneously
```

## Cross-Project Conventions

**Two-process architecture:** Most projects run a backend (Python FastAPI or Express) and a frontend (React/Next.js) separately. Frontend dev servers proxy API/WebSocket requests to the backend. `xr-mcp-app` proxies via Vite config: `/mcp` → MTA (3001), `/citibike-mcp` → Citibike (3002), `/crackstreams-mcp` → CrackStreams (3003), `/proxy` → CrackStreams HLS proxy (3003), `/ws/voice` + `/detect` → Garvis (8000).

**Port allocations:**
| Port | Service |
|------|---------|
| 3001 | MTA Subway MCP server |
| 3002 | Citibike MCP server |
| 3003 | CrackStreams MCP server |
| 3004 | Vision Research MCP server |
| 5173 | Garvis xr-client / vision-explorer2 frontend |
| 5174 | xr-mcp-app (HTTPS) |
| 5180 | mcp-app-sandbox frontend |
| 5181 | mcp-app-sandbox Express API |
| 8000 | Garvis server / vision-explorer2 backend (conflict — pick one) |

**Tool result display markers:** Garvis uses `[DISPLAY_STREAM:url]` and Manim MCP uses `[DISPLAY_VIDEO:path]` — string patterns in tool results that frontends detect and render as media.

**Streaming protocols:** Garvis uses WebSocket (binary PCM audio frames + JSON control messages). Manim MCP and MCP App Sandbox use SSE with shared event types (`text_delta`, `tool_use_start`, `tool_execution_complete`, `complete`, `error`).

**Python projects** use `uv` for dependency management (Python 3.11–3.13 for Garvis, 3.12+ for Manim MCP). **Node.js projects** use npm, except vision-explorer2 which uses pnpm.

## Testing & Linting

| Project | Tests | Lint/Format |
|---------|-------|-------------|
| garvis/server | — (no tests, pytest not a dependency) | — |
| garvis/xr-client | — | `npm run lint` (ESLint) |
| manim-mcp/server | pytest is configured (`uv run pytest`, `-k test_name` for one) but no test files exist yet | `uv run ruff check .` + `uv run black .` |
| manim-mcp/web-client | — | `npm run lint` (ESLint) |
| vision-explorer2/frontend | `pnpm vitest run` (single file: `pnpm vitest run src/lib/yolo.test.ts`) | `pnpm lint` + `pnpm tsc --noEmit` |
| vision-explorer2/backend | — (no tests) | `ruff check .` |
| xr-mcp-app | `node scripts/check-passthrough.ts` (overlay maths only, no test runner) | `npx tsc -b` (type check only) |
| mcp-app-sandbox | — (none configured) | — (none configured) |
| vision-research-server | — | — |

The only test-runner files in the repo are `vision-explorer2/frontend/src/lib/{yolo,tracker}.test.ts`. For everything on the XR path, verification means type-checking and running it on the headset; `tools/quest-probe/run-app.mjs` starts the app there over USB, prints its console and frame timing, and with `--research` shows research cards without any paid API call.

## Coding Conventions

- **TypeScript/JavaScript**: 2-space indentation; follow existing React/Three.js patterns in each app.
- **Python**: Follow existing `ruff`/`black` usage where configured. No root-level formatter — formatting tools are per-project.
- **Naming**: Descriptive component names matching exports (`SubwayArrivals3D.tsx` exports `SubwayArrivals3D`).
- **Commit messages**: Short, descriptive, non-conventional style (e.g., "added research tool and MCP App that results from it", "stable"). No Conventional Commits prefixes.

## Environment Variables

Each project requires its own `.env` file (gitignored). Key vars:
- `ANTHROPIC_API_KEY` — Required by Garvis, Manim MCP, MCP App Sandbox, Vision Research, and Vision Explorer 2. Nothing is shared: `garvis/server/.env` and `vision-research-server/.env` are separate files and both are needed for `./run.sh`. MCP App Sandbox reads it from the process environment, not a file.
- `CLAUDE_MODEL` — Garvis only (default in `garvis/server/config.py`). The model ID is hard-coded separately in `vision-research-server/vision_llm.py`, `mcp-app-sandbox/server/api.ts` and `vision-explorer2/backend/vision_llm.py`, so changing models means editing all four.
- `DEEPGRAM_API_KEY`, `ELEVENLABS_API_KEY` — Garvis only
- Auth0, AWS, S3 vars — Manim MCP only (see `manim-mcp/server/.env` and `manim-mcp/web-client/.env.local.example`)

## Known Gotchas

- **Python version constraints**: Garvis and vision-research-server both require 3.11–3.13 (`requires-python = ">=3.11,<3.14"`; TensorFlow doesn't support 3.14). CrackStreams and Manim MCP require 3.12+. `uv` picks a matching interpreter on its own, so a newer system Python is fine. Use `uv python pin 3.13` if you hit TensorFlow errors.
- **Port 8000 conflict**: Garvis server and vision-explorer2 backend both default to port 8000 — cannot run simultaneously. `./run.sh` excludes vision-explorer2.
- **HTTPS required for getUserMedia**: WebXR mic/camera access requires HTTPS. localhost is exempt. xr-mcp-app Vite config handles HTTPS for dev.
- **Quest 3 ignores dom-overlay**: `dom-overlay` is a handheld AR feature. All XR UI must be Three.js 3D objects — no HTML overlays in immersive mode.
- **No React StrictMode**: Removed from xr-mcp-app because StrictMode double-fires effects, creating duplicate WebSocket connections.
- **YOLO model path** (vision-explorer2): ONNX model files must be in `public/models/`, not `src/` — Vite doesn't bundle them.
- **Vision LLM JSON parsing**: Claude Vision sometimes wraps JSON responses in markdown code fences — strip before parsing.
- **Vision research swallows API errors**: in `vision-research-server/server.py`, an enrichment that raises (bad key, unknown model ID, rate limit) is dropped from the `asyncio.gather` results, so the tool returns `"success": true, "count": 0` — indistinguishable from "YOLO saw objects but none survived". Check the server's log, not the tool result.
- **Deepgram STT normalization**: Server normalizes "Jarvis"/"Travis" → "Garvis" in transcriptions.
- **First detection request is slow**: YOLOv8 and DeepFace models download on first use.
- **vision-explorer2 uses pnpm** (not npm like other Node.js projects in this repo).
- **WebXR Raw Camera Access** (`camera-access` feature) is NOT available on Quest browser. Last tested 2026-12-06 on Quest Browser 158.0.0.21 (Chromium 158): `requestSession('immersive-ar', { requiredFeatures: ['camera-access'] })` rejects with `NotSupportedError: The specified session configuration is not supported` (browser log: `No runtimes supported the requested configuration`), and `chrome://flags` has no flag for it. In Feb 2026 (Horizon OS v85) the rejection was `Feature 'camera-access' is not supported for mode: immersive-ar` — the wording has changed, the outcome has not. `XRWebGLBinding.getCameraImage` and `XRView.camera` exist in the browser either way, so their presence proves nothing; only `requestSession` does. The `useXRCamera` hook auto-falls back to getUserMedia. Code is ready for when Meta ships it.
- **Camera calibration IS available through getUserMedia** (found 2026-12-06, Browser 158; the app's overlays are built on it, see Overlay Placement). `track.getSettings()` on each Quest passthrough camera returns three non-standard fields: `lensCalibration` = `[fx, fy, cx, cy, skew]` in pixels (measured: ~864, ~864, ~640, ~638, 0 at 1280x1280), `lensRotation` (a `DOMPointReadOnly` used as a quaternion x/y/z/w) and `lensTranslation` (`DOMPointReadOnly`, metres from the headset centre; measured x = ±0.03 for the two cameras). Both are `DOMPointReadOnly`, so `JSON.stringify` prints them as `{}` — read `.x/.y/.z/.w`. That is the intrinsics-plus-pose data `camera-access` was wanted for. Two back cameras are listed, each 1280x1280 @ 30 fps max: `camera 1, facing back` is the left one, `camera 2, facing back` the right; `camera 0, facing front` is a virtual selfie camera, not passthrough.
  - **Conventions** (checked 2026-12-06 against the headset's own calibration record, which agrees to 1e-7): `lensTranslation` `t` is the camera's position in the headset ("device") frame — x right, y up, z backward, origin about 6 cm behind the cameras. `lensRotation` is the device→camera rotation, as in Android's `LENS_POSE_ROTATION`. With `R` the ordinary rotation matrix of that quaternion: `p_cam = R · (p_device − t)` and `p_device = Rᵀ · p_cam + t`. The camera frame is x right, y down, z along the optical axis. Both cameras are pitched about 11° down from the device's forward axis. Reading the quaternion the other way round (camera→device) puts every overlay about 22° off vertically.
  - **The frames** are the centre 1552x1552 of the native 2328x1748 sensor image scaled by 0.8247, and appear undistorted (a long straight edge stayed straight within 0.4 px where the raw fisheye lens would bow it 13 px). The sensor is rolling-shutter (10.75 ms readout).
  - Opening a back camera by `deviceId` returns real passthrough frames outside an XR session too, and both cameras can be open at once.
  - **The device frame is WebXR `viewer` space** (end-to-end test, 2026-12-06): depth-map edges projected into the camera frames through `viewerPose.transform` and the formulas above landed on the real edges within 0.5° (about 8 px, one depth texel) in all six fits, with no extra offset. So pixel `(u, v)` is the world ray with origin `viewer · t` and direction `viewer_rot · Rᵀ · [(u − cx)/fx, (v − cy)/fy, 1]`.
  - **Frame lag:** a frame read with `drawImage(video)` shows what the head saw about 80 ms before the read, measured against the viewer poses handed to the XR frame callback (quartiles 60–87 ms over 38 frames, head turning at 15–80°/s). Against `requestVideoFrameCallback`'s `captureTime` the lag is about 50 ms. Part of it is prediction: `XRFrame.predictedDisplayTime` runs about 37 ms ahead of the callback timestamp. To place something found in a camera frame, keep a short history of viewer poses and use the one from ~80 ms before the read; at 30°/s, ignoring this costs about 36 px.
- **WebXR depth sensing on Quest** (Browser 158): only `gpu-optimized` is granted, with `depthDataFormat` `unsigned-short`. `XRWebGLBinding.getDepthInformation(view)` gives a 320x320 `texture-array` (layer = `imageIndex`) whose `transform` and `projectionMatrix` equal the view's. Texel values are depth-buffer values, not metres: `z = depthNear / (1 − d)` with `depthNear` 0.1 and `depthFar` Infinity; `rawValueToMeters` is 1 and is not a usable scale. Texture row 0 is the bottom of the view. To read it on the CPU, `texelFetch` from a `sampler2DArray` into an RGBA8 framebuffer and `readPixels` (`xr-mcp-app/src/passthrough/depthReader.ts`).
- **three.js turns on real-world occlusion by itself** when a session has `depth-sensing` (r182: `WebXRManager` builds a depth mesh, `WebGLRenderer` draws it first). The app wants the depth data but not the occlusion — HUD panels would vanish behind a desk, and boxes placed on a surface would z-fight with it — so `useXRCamera` replaces `gl.xr.getDepthSensingMesh` with a function returning null. three.js also switches the session to the depth map's near/far (0.1 / Infinity).
- **The Quest browser runs WebXR at 120 Hz** (`session.frameRate` 120, Browser 158), so a frame has 8.3 ms. Measured 2026-12-07 with detection and the frame sender running: the app's own work per frame is 3.4 ms median (11 ms at the 99th percentile), but only about 97 frames a second arrive — 13% of frames come late. The camera captures block the main thread between frames: `drawImage(video)` scaled to 640 px takes 12 ms (unscaled to 1280 px: 0.9 ms), `toDataURL` JPEG encoding 9 ms at 640 px and 27 ms at 1280 px. That is about 90 ms of every second, and it explains 40% of the late frames; the rest was not traced (React re-rendering the boxes on every detection result is the suspect). The depth readback is not the problem: `readPixels` of the 320x320 map takes 1 ms. Not yet tried: `canvas.toBlob` or `createImageBitmap` to move the encoding off the main thread.
- **`GL_INVALID_OPERATION: ScopedTextureBinder::ctor` warnings** in the Quest browser log appear on plain page loads with a WebGL canvas, before any XR session. They are not caused by the depth readback.
- **WebXR features granted in `immersive-ar`** (same test): `hit-test`, `anchors`, `plane-detection`, `mesh-detection`, `depth-sensing`, `hand-tracking`, `layers`, `bounded-floor`. Not granted: `camera-access`, `dom-overlay` ("not supported for mode"), `light-estimation` ("not permitted by permissions policy").

## Remote Debugging Quest 3 Browser

Read JavaScript console logs from the Quest 3 browser directly via ADB + Chrome DevTools Protocol. Requires the Quest to be plugged in via USB.

Ready-made scripts for all of this are in `tools/quest-probe/` (see its README): `start.sh` sets up the tunnels and serves the probe pages, `cdp.mjs` evaluates an expression in a headset tab, `capture.mjs` records camera frames with poses and depth, and `run-app.mjs <url> [seconds] [shotDir] [--research] [--unworn]` opens the app, presses Enter AR, prints the console, takes headset screenshots and reports frame timing. The microphone is never used: by default audio requests fail; with `--research` the page gets a silent microphone and a pretend voice socket, and one camera frame is answered with a stand-in `research-visible-objects` result built from Garvis's `/detect`. `--unworn` overrides the proximity sensor for the run and restores it. The scripts only drive tabs on their own origin, never whatever else is open in the headset's browser.

### Setup
```bash
adb devices                                          # Verify Quest is connected
adb forward tcp:9222 localabstract:chrome_devtools_remote  # Forward DevTools port
curl -s http://localhost:9222/json | python3 -m json.tool   # List open tabs (find page ID)
```

### Read console logs (Node.js)
Requires `ws` package (`npm install ws` in /tmp or globally). Replace `PAGE_ID` with the `id` from the tab listing above.
```bash
NODE_PATH=/tmp/node_modules node -e "
const WebSocket = require('ws');
const ws = new WebSocket('ws://localhost:9222/devtools/page/PAGE_ID', { perMessageDeflate: false });
ws.on('open', () => {
  ws.send(JSON.stringify({id: 1, method: 'Runtime.enable'}));
  ws.send(JSON.stringify({id: 2, method: 'Log.enable'}));
  setTimeout(() => { ws.close(); process.exit(0); }, 10000);  // Collect for 10s
});
ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.method === 'Runtime.consoleAPICalled') {
    const args = msg.params.args.map(a => a.value ?? a.description ?? String(a.type)).join(' ');
    console.log('[CONSOLE.' + msg.params.type + ']', args);
  } else if (msg.method === 'Log.entryAdded') {
    console.log('[LOG]', msg.params.entry.level, msg.params.entry.text);
  }
});
ws.on('error', (e) => console.error('WS error:', e.message));
"
```

### Execute JS on Quest browser remotely
```bash
# Evaluate any expression in the page context:
ws.send(JSON.stringify({ id: 99, method: 'Runtime.evaluate', params: { expression: 'document.title' } }));
```

### Key details
- `Runtime.enable` captures `console.log/warn/error` → `Runtime.consoleAPICalled` events
- `Log.enable` captures browser-level warnings (like unsupported WebXR features) → `Log.entryAdded` events
- Page IDs can change when the tab reloads — re-query `/json` if connection fails with 500
- Only captures logs emitted **after** connecting; historical logs are not available
- `adb reverse tcp:5174 tcp:5174` makes `https://localhost:5174` on the Quest reach this machine over USB (localhost also counts as a secure context, so a plain-http test page works the same way)
- `Runtime.evaluate` with `userGesture: true` satisfies WebXR's user-activation check, so `navigator.xr.requestSession(...)` can be driven remotely — but the headset must be worn, otherwise it rejects with `SecurityError: The page is not visible`
- To run without anyone wearing the headset: `adb shell am broadcast -a com.oculus.vrpowermanager.prox_close` overrides the proximity sensor (headset wakes, page becomes visible); `... -a com.oculus.vrpowermanager.automation_disable` restores it. Always restore afterwards
- `adb exec-out screencap -p > shot.png` captures both eyes including passthrough (4128x2208), but returns 0 bytes while the headset is asleep. `Page.captureScreenshot` likewise hangs while the page is hidden
- `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` work on page content, and `Browser.grantPermissions` (on the browser-level socket from `/json/version`) is accepted. Permission prompts themselves are not reachable — a pending prompt just leaves `requestSession` hanging
- The app's "Enter AR" button is in the page before the 3D canvas has connected to the XR store; a click in that window fails with `not connected to three.js` (and `OfferSession promise was cancelled`). `run-app.mjs` waits for the canvas plus 3 s
- `adb exec-out screencap` takes about 5 s per shot over USB; taking them with a blocking call holds back the console events of the script that is listening
- Opening a URL remotely: `Page.navigate` on an existing tab works; `PUT /json/new` and `am start -a android.intent.action.VIEW` did not open a tab (Browser 158)
- The headset loses tracking in a dark room or with something close in front of the lenses ("Finding position in room"). `requestSession` then hangs rather than rejecting
- After one such hung request (2026-12-06), every later `requestSession` — AR or VR, with no features, from any tab — rejected with `NotSupportedError` (log: `Something went wrong initializing the session in the runtime`) even once tracking was back. Restarting the browser fixed it: `adb shell am force-stop com.oculus.browser`, then `adb shell monkey -p com.oculus.browser -c android.intent.category.LAUNCHER 1` (tabs are restored). The cause was not isolated
- A tab that still holds camera streams blocks the cameras for every other tab (`NotReadableError: Could not start video source`), and keeps holding them while the headset sleeps. Stop the tracks on every exit path
- `adb shell dumpsys sensorservice` prints the headset's calibration as JSON inside the `Syncboss IMU Android Sensor` entry: a `DeviceFromCamera` 4x4 for all six cameras (Ids 4 and 5 are the RGB passthrough cameras), native intrinsics and `Fisheye62` distortion coefficients. It needs no tracking and no browser. The output includes the device serial number, so don't paste it anywhere public
- On Linux, `adb` needs a udev rule for the Quest (`SUBSYSTEM=="usb", ATTR{idVendor}=="2833", MODE="0660", GROUP="plugdev"`), or the device lists as "no permissions"
