/**
 * useCameraFrameSender — sends camera frames to Garvis server at ~1fps.
 * Pattern: garvis/xr-client/src/hooks/useDetection.ts (interval-based capture loop).
 *
 * Each frame goes out with its id. The server echoes the id of the frame a vision tool used,
 * so the result can be placed from where that frame was taken (useXRCamera().getFrame(id)).
 */

import { useRef, useEffect } from 'react'
import { useXR } from '@react-three/xr'
import type { GarvisClient } from '../voice/garvis-client'
import type { CapturedFrame, CaptureOptions } from './useXRCamera.ts'

interface UseCameraFrameSenderOptions {
  /** Frames per second to send (default 1) */
  fps?: number
}

export function useCameraFrameSender(
  captureFrame: (options?: CaptureOptions) => CapturedFrame | null,
  client: GarvisClient | null,
  isConnected: boolean,
  options: UseCameraFrameSenderOptions = {},
) {
  const { fps = 1 } = options

  const session = useXR((state) => state.session)
  const inXR = !!session
  const intervalRef = useRef<number | null>(null)

  // Keep latest refs so the interval callback always uses current values
  const captureFrameRef = useRef(captureFrame)
  captureFrameRef.current = captureFrame
  const clientRef = useRef(client)
  clientRef.current = client

  useEffect(() => {
    // Depend on stable booleans, not object references
    if (!inXR || !isConnected) {
      if (intervalRef.current) {
        clearInterval(intervalRef.current)
        intervalRef.current = null
      }
      return
    }

    console.log('[CameraFrameSender] Starting frame capture interval')
    const intervalMs = 1000 / Math.max(0.1, fps)

    intervalRef.current = window.setInterval(() => {
      const c = clientRef.current
      if (!c || !c.isConnected()) return

      const captured = captureFrameRef.current({ quality: 0.6 })
      if (captured) {
        c.sendControl('camera_frame', { frame: captured.base64, frame_id: captured.record.id })
      }
    }, intervalMs)

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current)
        intervalRef.current = null
      }
    }
  }, [inXR, isConnected, fps])
}
