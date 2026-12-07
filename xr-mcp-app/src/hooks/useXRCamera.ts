/**
 * useXRCamera — camera access hook for WebXR frame capture.
 *
 * Camera stream is acquired BEFORE entering XR via preAcquireCamera(),
 * called from App.tsx's handleEnterAR. This matches the timing of the
 * Babylon.js demo (onXRSessionInit) which successfully gets the Quest 3's
 * passthrough camera. Acquiring after XR session start gives
 * only the front camera at 640x480.
 *
 * Every captured frame comes with a FrameRecord saying where it was taken from:
 *   - pose:  the camera's place in world space when the frame was exposed. It is built from
 *            the calibration the Quest attaches to the camera track and from the viewer pose a
 *            little in the past (a frame is already ~80 ms old when it is read).
 *   - depth: how far away things in the image are, from the headset's depth map. It is filled
 *            in on the next XR frame after the capture.
 * With these, a pixel in the image can be turned into a point in the room
 * (see src/passthrough/cameraModel.ts and depthGrid.ts).
 *
 * Also probes for WebXR Raw Camera Access API (future browser support).
 * If detected, stops the getUserMedia stream and switches to raw mode.
 */

import { useRef, useState, useEffect, useCallback } from 'react'
import { useXR } from '@react-three/xr'
import { useFrame, useThree } from '@react-three/fiber'
import { Quaternion, Vector3 } from 'three'
import {
  framePoseFromView,
  framePoseFromViewer,
  readCameraCalibration,
  type CameraCalibration,
  type FramePose,
} from '../passthrough/cameraModel.ts'
import { buildDepthGrid, type DepthGrid } from '../passthrough/depthGrid.ts'
import { DepthReader } from '../passthrough/depthReader.ts'
import { PoseHistory } from '../passthrough/poseHistory.ts'

export interface XRCameraState {
  isAvailable: boolean
  isStreaming: boolean
  width: number
  height: number
  error: string | null
  /** Projection matrix from XRView when using Raw Camera Access (column-major 4x4) */
  projectionMatrix: Float32Array | null
  /** Whether using Raw Camera Access (true) or getUserMedia fallback (false) */
  isRawCameraAccess: boolean
  /** Whether frames come with a camera pose (Quest passthrough calibration, or Raw Camera Access) */
  isCalibrated: boolean
}

/** Where and when a captured frame was taken. */
export interface FrameRecord {
  id: number
  /** performance.now() when the image was read */
  time: number
  /** Size of the image that was handed out */
  width: number
  height: number
  /** Camera pose for the image; null without calibration or before head tracking has started */
  pose: FramePose | null
  /** Distances for the image. Arrives on the XR frame after the capture; stays null without depth sensing */
  depth: DepthGrid | null
}

export interface CapturedFrame {
  /** JPEG, base64 without the data-URL prefix */
  base64: string
  record: FrameRecord
}

export interface CaptureOptions {
  /** JPEG quality, 0-1 (default 0.7) */
  quality?: number
  /** Scale the image down so its longer side is at most this many pixels */
  maxSize?: number
}

interface XRCameraResult {
  state: XRCameraState
  captureFrame: (options?: CaptureOptions) => CapturedFrame | null
  /** Record of a recently captured frame, by id (the last RECORDS_KEPT are remembered) */
  getFrame: (id: number) => FrameRecord | null
}

type CameraMode = 'detecting' | 'raw' | 'fallback'

const INITIAL_STATE: XRCameraState = {
  isAvailable: false,
  isStreaming: false,
  width: 0,
  height: 0,
  error: null,
  projectionMatrix: null,
  isRawCameraAccess: false,
  isCalibrated: false,
}

/** Max frames to wait for view.camera before confirming getUserMedia mode */
const DETECTION_FRAME_LIMIT = 30

/** Min interval between pixel extractions (ms). ~5fps = 200ms */
const CAPTURE_INTERVAL_MS = 200

/** JPEG quality for raw camera extraction */
const RAW_CAPTURE_QUALITY = 0.7

/**
 * How old a camera frame is, against the viewer poses handed to the XR frame callback
 * (measured on Quest 3, Browser 158; see "Frame lag" in the root CLAUDE.md).
 * Relative to the capture time the video element reports for the frame: about 50 ms.
 * Relative to the moment the frame is drawn to a canvas, when no capture time is known: about 80 ms.
 */
const CAPTURE_TIME_TO_POSE_MS = 50
const DRAW_TO_POSE_MS = 80
/** A reported capture time older than this is not the frame being drawn */
const CAPTURE_TIME_MAX_AGE_MS = 250

/** The Quest delivers its passthrough cameras at 1280x1280; that is the size the calibration was checked at */
const PASSTHROUGH_SIZE = 1280

/** How many frame records getFrame() can still find: about a minute at 4 captures a second */
const RECORDS_KEPT = 256
/** Give up waiting for a depth map for a frame after this long */
const DEPTH_WAIT_MS = 400

let nextFrameId = 1

// --- Pre-acquired camera stream (set before XR session starts) ---
interface PreAcquiredCamera {
  stream: MediaStream
  video: HTMLVideoElement
  width: number
  height: number
  calibration: CameraCalibration | null
}

let preAcquiredCamera: PreAcquiredCamera | null = null
/** Promise that resolves when preAcquireCamera() finishes — hook awaits this */
let preAcquirePromise: Promise<void> | null = null

/**
 * Acquire the camera stream during XR session init.
 * Called from xrStore.subscribe callback, which fires synchronously when
 * the session is created — matching Babylon's onXRSessionInit timing.
 * The hook awaits preAcquirePromise to ensure it uses this stream.
 */
export function preAcquireCamera(): void {
  preAcquirePromise = doPreAcquireCamera()
}

async function doPreAcquireCamera(): Promise<void> {
  // Cleanup any previous pre-acquired camera
  if (preAcquiredCamera) {
    preAcquiredCamera.stream.getTracks().forEach((t) => t.stop())
    if (preAcquiredCamera.video.parentNode) {
      preAcquiredCamera.video.parentNode.removeChild(preAcquiredCamera.video)
    }
    preAcquiredCamera = null
  }

  const video = createHiddenVideo()

  let stream: MediaStream
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    const videoDevices = devices.filter((d) => d.kind === 'videoinput')
    console.log('[XRCamera] Available cameras:', videoDevices.map((d) => d.label).join(', '))

    // 'camera 2' is the right-hand passthrough camera, 'camera 1' the left-hand one.
    const passthroughCamera =
      videoDevices.find((d) => d.label === 'camera 2, facing back') ??
      videoDevices.find((d) => /facing back/.test(d.label))

    if (passthroughCamera) {
      console.log(`[XRCamera] Found Quest passthrough camera: ${passthroughCamera.label}`)
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          deviceId: passthroughCamera.deviceId,
          width: { ideal: PASSTHROUGH_SIZE },
          height: { ideal: PASSTHROUGH_SIZE },
        },
      })
    } else {
      console.log('[XRCamera] No Quest passthrough camera found, using generic environment camera')
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 640 },
          height: { ideal: 480 },
        },
        audio: false,
      })
    }
  } catch {
    stream = await navigator.mediaDevices.getUserMedia({
      video: true,
      audio: false,
    })
  }

  video.srcObject = stream

  await new Promise<void>((resolve, reject) => {
    video.onloadedmetadata = () => {
      video.play().then(() => resolve()).catch(reject)
    }
    video.onerror = () => reject(new Error('Video load failed'))
    setTimeout(() => reject(new Error('Video timeout')), 10000)
  })

  const width = video.videoWidth
  const height = video.videoHeight
  const calibration = describeTrack(stream)

  console.log(`[XRCamera] Pre-acquired camera ready: ${width}x${height}`)

  preAcquiredCamera = { stream, video, width, height, calibration }
}

/** Log what the camera track is and read its calibration (null on anything but a Quest passthrough camera). */
function describeTrack(stream: MediaStream): CameraCalibration | null {
  const track = stream.getVideoTracks()[0]
  if (!track) return null
  const settings = track.getSettings()
  console.log(`[XRCamera] Track settings: ${settings.width}x${settings.height} @${settings.frameRate}fps, device: ${track.label}`)
  const calibration = readCameraCalibration(track)
  if (calibration) {
    const { fx, fy, cx, cy, translation: t } = calibration
    console.log(
      `[XRCamera] Camera calibration: f=${fx.toFixed(1)},${fy.toFixed(1)} c=${cx.toFixed(1)},${cy.toFixed(1)} ` +
        `at ${calibration.width}x${calibration.height}, position ${t.x.toFixed(4)},${t.y.toFixed(4)},${t.z.toFixed(4)}`,
    )
  } else {
    console.warn('[XRCamera] Camera track has no lens calibration; overlays fall back to hand-tuned placement')
  }
  return calibration
}

/** Hidden video element that keeps a camera stream decoding. */
function createHiddenVideo(): HTMLVideoElement {
  const video = document.createElement('video')
  video.playsInline = true
  video.muted = true
  video.autoplay = true
  video.style.position = 'fixed'
  video.style.top = '0'
  video.style.left = '0'
  video.style.width = '1px'
  video.style.height = '1px'
  video.style.opacity = '0.01'
  video.style.pointerEvents = 'none'
  video.style.zIndex = '-1000'
  document.body.appendChild(video)
  return video
}

/** Scratch objects for per-frame maths */
const _position = new Vector3()
const _quaternion = new Quaternion()

export function useXRCamera(): XRCameraResult {
  const session = useXR((state) => state.session)
  const isPresenting = !!session
  const { gl } = useThree()

  const [state, setState] = useState<XRCameraState>(INITIAL_STATE)

  // --- Mode tracking ---
  const modeRef = useRef<CameraMode>('detecting')
  const detectionFrameCountRef = useRef(0)

  // --- Raw Camera Access resources ---
  const glBindingRef = useRef<XRWebGLBinding | null>(null)
  const fbRef = useRef<WebGLFramebuffer | null>(null)
  const offscreenCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const offscreenCtxRef = useRef<CanvasRenderingContext2D | null>(null)
  const latestRawFrameRef = useRef<CapturedFrame | null>(null)
  const lastCaptureTimeRef = useRef(0)
  const projectionMatrixRef = useRef<Float32Array | null>(null)
  const pixelBufferRef = useRef<Uint8Array | null>(null)

  // --- getUserMedia resources ---
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const canvasesRef = useRef(new Map<string, HTMLCanvasElement>())
  const streamRef = useRef<MediaStream | null>(null)
  const fallbackReadyRef = useRef(false)
  const calibrationRef = useRef<CameraCalibration | null>(null)
  /** Latest frame the video element presented: when the callback ran and when the camera captured it */
  const videoFrameRef = useRef<{ now: number; captureTime: number | undefined } | null>(null)

  // --- Where frames were taken from ---
  const poseHistoryRef = useRef(new PoseHistory())
  const recordsRef = useRef(new Map<number, FrameRecord>())
  const depthReaderRef = useRef<DepthReader | null>(null)
  const depthPendingRef = useRef<FrameRecord[]>([])
  const depthLoggedRef = useRef(false)

  const remember = useCallback((record: FrameRecord) => {
    const records = recordsRef.current
    records.set(record.id, record)
    while (records.size > RECORDS_KEPT) {
      records.delete(records.keys().next().value as number)
    }
    if (record.pose && depthReaderRef.current) depthPendingRef.current.push(record)
  }, [])

  // --- Cleanup helpers ---
  const cleanupRaw = useCallback(() => {
    const glContext = gl.getContext() as WebGL2RenderingContext
    if (fbRef.current) {
      glContext.deleteFramebuffer(fbRef.current)
      fbRef.current = null
    }
    glBindingRef.current = null
    offscreenCanvasRef.current = null
    offscreenCtxRef.current = null
    latestRawFrameRef.current = null
    projectionMatrixRef.current = null
    pixelBufferRef.current = null
  }, [gl])

  const cleanupFallback = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop())
      streamRef.current = null
    }
    if (videoRef.current?.parentNode) {
      videoRef.current.parentNode.removeChild(videoRef.current)
    }
    videoRef.current = null
    canvasesRef.current.clear()
    fallbackReadyRef.current = false
    calibrationRef.current = null
    videoFrameRef.current = null
  }, [])

  /** Start using a playing video element as the frame source. */
  const adoptVideo = useCallback(
    (stream: MediaStream, video: HTMLVideoElement, width: number, height: number, calibration: CameraCalibration | null) => {
      streamRef.current = stream
      videoRef.current = video
      calibrationRef.current = calibration
      fallbackReadyRef.current = true

      // Track the capture time of the frame the video element is showing, to date frames precisely.
      if (typeof video.requestVideoFrameCallback === 'function') {
        const onVideoFrame = (now: number, metadata: VideoFrameCallbackMetadata) => {
          if (videoRef.current !== video) return
          videoFrameRef.current = { now, captureTime: metadata.captureTime }
          video.requestVideoFrameCallback(onVideoFrame)
        }
        video.requestVideoFrameCallback(onVideoFrame)
      }

      setState({
        isAvailable: true,
        isStreaming: true,
        width,
        height,
        error: null,
        projectionMatrix: null,
        isRawCameraAccess: false,
        isCalibrated: calibration !== null,
      })
    },
    [],
  )

  // --- Adopt pre-acquired camera or start fresh getUserMedia ---
  const startCamera = useCallback(async () => {
    // Wait for pre-acquisition to finish (fired from xrStore.subscribe)
    if (preAcquirePromise) {
      await preAcquirePromise
      preAcquirePromise = null
    }
    // Check for pre-acquired camera
    if (preAcquiredCamera) {
      console.log(`[XRCamera] Using pre-acquired camera: ${preAcquiredCamera.width}x${preAcquiredCamera.height}`)
      const { stream, video, width, height, calibration } = preAcquiredCamera
      preAcquiredCamera = null // Consumed
      adoptVideo(stream, video, width, height, calibration)
      return
    }

    // No pre-acquired camera — start fresh (desktop/emulator path)
    try {
      console.log('[XRCamera] No pre-acquired camera, starting getUserMedia...')
      const video = createHiddenVideo()

      let stream: MediaStream
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 640 },
            height: { ideal: 480 },
          },
          audio: false,
        })
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: false,
        })
      }

      video.srcObject = stream

      await new Promise<void>((resolve, reject) => {
        video.onloadedmetadata = () => {
          video.play().then(() => resolve()).catch(reject)
        }
        video.onerror = () => reject(new Error('Video load failed'))
        setTimeout(() => reject(new Error('Video timeout')), 10000)
      })

      console.log(`[XRCamera] Camera ready: ${video.videoWidth}x${video.videoHeight}`)
      adoptVideo(stream, video, video.videoWidth, video.videoHeight, describeTrack(stream))
    } catch (err) {
      console.error('[XRCamera] Camera error:', err)
      setState((prev) => ({
        ...prev,
        isAvailable: false,
        isStreaming: false,
        error: err instanceof Error ? err.message : 'Camera access failed',
        projectionMatrix: null,
        isRawCameraAccess: false,
        isCalibrated: false,
      }))
    }
  }, [adoptVideo])

  // --- Session lifecycle ---
  useEffect(() => {
    if (!isPresenting || !session) {
      cleanupRaw()
      cleanupFallback()
      modeRef.current = 'detecting'
      detectionFrameCountRef.current = 0
      lastCaptureTimeRef.current = 0
      setState(INITIAL_STATE)
      return
    }

    poseHistoryRef.current.clear()
    recordsRef.current.clear()
    depthPendingRef.current.length = 0
    depthLoggedRef.current = false

    // Adopt pre-acquired camera or start fresh
    startCamera()

    const glContext = gl.getContext() as WebGL2RenderingContext

    // Also set up Raw Camera Access resources for parallel detection
    try {
      glBindingRef.current = new XRWebGLBinding(session, glContext)
      fbRef.current = glContext.createFramebuffer()
      offscreenCanvasRef.current = document.createElement('canvas')
      offscreenCtxRef.current = offscreenCanvasRef.current.getContext('2d')
      modeRef.current = 'detecting'
      detectionFrameCountRef.current = 0
      console.log('[XRCamera] Probing for Raw Camera Access...')
    } catch (err) {
      console.warn('[XRCamera] XRWebGLBinding not available:', err)
      modeRef.current = 'fallback'
    }

    // Depth sensing: only the configuration measured on Quest is trusted (see depthGrid.ts).
    let depthReader: DepthReader | null = null
    try {
      if (
        glBindingRef.current &&
        session.enabledFeatures?.includes('depth-sensing') &&
        session.depthUsage === 'gpu-optimized' &&
        (session.depthDataFormat as string) === 'unsigned-short'
      ) {
        depthReader = new DepthReader(glContext)
        console.log('[XRCamera] Depth sensing available: detections will be placed at their measured distance')
      } else {
        console.log('[XRCamera] No usable depth sensing: detections will be placed at a default distance')
      }
    } catch (err) {
      console.warn('[XRCamera] Depth sensing not available:', err)
    }
    depthReaderRef.current = depthReader

    // three.js, seeing depth sensing on, would hide virtual content behind real surfaces. The panels
    // here are a HUD and the detection boxes sit exactly on real surfaces, so that is switched off.
    ;(gl.xr as unknown as { getDepthSensingMesh: () => null }).getDepthSensingMesh = () => null

    return () => {
      cleanupRaw()
      cleanupFallback()
      depthReader?.dispose()
      depthReaderRef.current = null
      depthPendingRef.current.length = 0
    }
  }, [isPresenting, session, gl, cleanupRaw, cleanupFallback, startCamera])

  // --- Per frame: pose history, depth for waiting frames, Raw Camera Access detection + extraction ---
  useFrame((_threeState, _delta, frame) => {
    if (!frame || !isPresenting || !session) return

    const refSpace = gl.xr.getReferenceSpace()
    if (!refSpace) return

    const pose = frame.getViewerPose(refSpace)
    if (!pose) return

    const now = performance.now()
    poseHistoryRef.current.push(now, pose.transform.position, pose.transform.orientation)

    // Attach distances to frames captured since the last XR frame.
    const pending = depthPendingRef.current
    const depthReader = depthReaderRef.current
    if (pending.length > 0 && depthReader && glBindingRef.current) {
      try {
        // Use the eye on the camera's side of the head: its depth map covers the camera's view best.
        const side = (calibrationRef.current?.translation.x ?? 0) >= 0 ? 'right' : 'left'
        const view = pose.views.find((v) => v.eye === side) ?? pose.views[0]
        const readback = depthReader.read(glBindingRef.current, view, session.renderState.depthNear)
        if (readback) {
          for (const record of pending) {
            if (record.pose) record.depth = buildDepthGrid(readback, record.pose)
          }
          if (!depthLoggedRef.current && pending[0]?.depth) {
            // Once per session, so a remote console shows whether the depth map is sane.
            depthLoggedRef.current = true
            const seen = Array.from(pending[0].depth.data).filter((z) => z > 0).sort((a, b) => a - b)
            console.log(
              `[XRCamera] First depth map: ${readback.width}x${readback.height}, covers ${seen.length} of ` +
                `${pending[0].depth.data.length} image cells` +
                (seen.length ? `, distances ${seen[0].toFixed(2)}-${seen[seen.length - 1].toFixed(2)} m, median ${seen[seen.length >> 1].toFixed(2)} m` : ''),
            )
          }
          pending.length = 0
        } else {
          // No depth map this frame: keep waiting, but not for long.
          while (pending.length > 0 && now - pending[0].time > DEPTH_WAIT_MS) pending.shift()
        }
      } catch (err) {
        console.warn('[XRCamera] Depth readback failed; continuing without depth:', err)
        depthReader.dispose()
        depthReaderRef.current = null
        pending.length = 0
      }
    }

    if (modeRef.current === 'fallback') return

    // Find a view with camera access
    let cameraView: XRView | null = null
    for (const view of pose.views) {
      if (view.camera) {
        cameraView = view
        break
      }
    }

    // Detection phase: determine if Raw Camera Access is available
    if (modeRef.current === 'detecting') {
      detectionFrameCountRef.current++
      if (cameraView) {
        console.log('[XRCamera] Raw Camera Access available! Switching from getUserMedia.')
        cleanupFallback()
        modeRef.current = 'raw'
      } else if (detectionFrameCountRef.current > DETECTION_FRAME_LIMIT) {
        console.log('[XRCamera] Raw Camera Access not available, using getUserMedia')
        modeRef.current = 'fallback'
        return
      } else {
        return
      }
    }

    if (modeRef.current !== 'raw' || !cameraView || !cameraView.camera) return

    const xrCamera = cameraView.camera
    const width = xrCamera.width
    const height = xrCamera.height

    // Store projection matrix every frame (lightweight)
    projectionMatrixRef.current = new Float32Array(cameraView.projectionMatrix)

    // Update state if dimensions changed (debounced via comparison)
    setState((prev) => {
      if (prev.isStreaming && prev.width === width && prev.height === height && prev.isRawCameraAccess) {
        return prev
      }
      return {
        isAvailable: true,
        isStreaming: true,
        width,
        height,
        error: null,
        projectionMatrix: projectionMatrixRef.current,
        isRawCameraAccess: true,
        isCalibrated: true,
      }
    })

    // Throttle pixel extraction
    if (now - lastCaptureTimeRef.current < CAPTURE_INTERVAL_MS) return
    lastCaptureTimeRef.current = now

    // Extract pixels from camera texture
    try {
      const glContext = gl.getContext() as WebGL2RenderingContext
      const glBinding = glBindingRef.current
      if (!glBinding || !fbRef.current) return

      const cameraTexture = glBinding.getCameraImage(xrCamera)

      glContext.bindFramebuffer(glContext.FRAMEBUFFER, fbRef.current)
      glContext.framebufferTexture2D(
        glContext.FRAMEBUFFER,
        glContext.COLOR_ATTACHMENT0,
        glContext.TEXTURE_2D,
        cameraTexture,
        0,
      )

      const fbStatus = glContext.checkFramebufferStatus(glContext.FRAMEBUFFER)
      if (fbStatus !== glContext.FRAMEBUFFER_COMPLETE) {
        glContext.bindFramebuffer(glContext.FRAMEBUFFER, null)
        if (Math.random() < 0.01) {
          console.warn('[XRCamera] Framebuffer incomplete:', fbStatus)
        }
        return
      }

      const bufferSize = width * height * 4
      if (!pixelBufferRef.current || pixelBufferRef.current.length !== bufferSize) {
        pixelBufferRef.current = new Uint8Array(bufferSize)
      }

      glContext.readPixels(
        0, 0, width, height,
        glContext.RGBA, glContext.UNSIGNED_BYTE,
        pixelBufferRef.current,
      )
      glContext.bindFramebuffer(glContext.FRAMEBUFFER, null)

      // Write to offscreen canvas with Y-flip (GL reads bottom-up)
      const canvas = offscreenCanvasRef.current!
      const ctx = offscreenCtxRef.current!
      if (canvas.width !== width) canvas.width = width
      if (canvas.height !== height) canvas.height = height

      const imageData = ctx.createImageData(width, height)
      const pixels = pixelBufferRef.current
      const rowBytes = width * 4

      for (let y = 0; y < height; y++) {
        const srcOffset = (height - 1 - y) * rowBytes
        const dstOffset = y * rowBytes
        imageData.data.set(
          pixels.subarray(srcOffset, srcOffset + rowBytes),
          dstOffset,
        )
      }
      ctx.putImageData(imageData, 0, 0)

      const dataUrl = canvas.toDataURL('image/jpeg', RAW_CAPTURE_QUALITY)

      // The camera image is aligned with this view, and it is this frame's image: no lag to correct.
      const t = cameraView.transform
      _position.set(t.position.x, t.position.y, t.position.z)
      _quaternion.set(t.orientation.x, t.orientation.y, t.orientation.z, t.orientation.w)
      const record: FrameRecord = {
        id: nextFrameId++,
        time: now,
        width,
        height,
        pose: framePoseFromView(_position, _quaternion, cameraView.projectionMatrix, width, height),
        depth: null,
      }
      remember(record)
      latestRawFrameRef.current = { base64: dataUrl.split(',')[1], record }
    } catch (err) {
      if (Math.random() < 0.01) {
        console.warn('[XRCamera] Frame extraction error:', err)
      }
    }
  })

  // --- getUserMedia frame capture ---
  const captureFallbackFrame = useCallback(
    (quality: number, maxSize: number | undefined): CapturedFrame | null => {
      const video = videoRef.current
      if (!video || !fallbackReadyRef.current) return null
      if (video.readyState < 2 || !video.videoWidth) return null

      const longSide = Math.max(video.videoWidth, video.videoHeight)
      const scale = maxSize && longSide > maxSize ? maxSize / longSide : 1
      const width = Math.round(video.videoWidth * scale)
      const height = Math.round(video.videoHeight * scale)

      // One canvas per output size, so alternating sizes does not reallocate on every capture.
      const key = `${width}x${height}`
      let canvas = canvasesRef.current.get(key)
      if (!canvas) {
        canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        canvasesRef.current.set(key, canvas)
      }
      const ctx = canvas.getContext('2d')
      if (!ctx) return null

      const readTime = performance.now()
      ctx.drawImage(video, 0, 0, width, height)
      const dataUrl = canvas.toDataURL('image/jpeg', quality)

      // Where was the head when this frame was exposed?
      let pose: FramePose | null = null
      const calibration = calibrationRef.current
      if (calibration) {
        const shown = videoFrameRef.current
        const captureAge = shown?.captureTime !== undefined ? readTime - shown.captureTime : -1
        const poseTime =
          shown?.captureTime !== undefined && captureAge >= 0 && captureAge < CAPTURE_TIME_MAX_AGE_MS
            ? shown.captureTime - CAPTURE_TIME_TO_POSE_MS
            : readTime - DRAW_TO_POSE_MS
        if (poseHistoryRef.current.sample(poseTime, _position, _quaternion)) {
          pose = framePoseFromViewer(calibration, _position, _quaternion, width, height)
        }
      }

      const record: FrameRecord = { id: nextFrameId++, time: readTime, width, height, pose, depth: null }
      remember(record)
      return { base64: dataUrl.split(',')[1], record }
    },
    [remember],
  )

  // --- Public captureFrame ---
  const captureFrame = useCallback(
    (options: CaptureOptions = {}): CapturedFrame | null => {
      if (modeRef.current === 'raw') {
        return latestRawFrameRef.current
      }
      return captureFallbackFrame(options.quality ?? 0.7, options.maxSize)
    },
    [captureFallbackFrame],
  )

  const getFrame = useCallback((id: number) => recordsRef.current.get(id) ?? null, [])

  return { state, captureFrame, getFrame }
}
