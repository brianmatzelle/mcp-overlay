/**
 * DetectionOverlay3D — draws YOLO bounding boxes on the objects they belong to.
 *
 * Each detection is a box in a camera image. The frame it came from carries the camera's pose in
 * world space and a distance lookup (see useXRCamera), so every box is put where its object is in
 * the room: along the camera ray through the box, at the object's measured distance. Boxes stay
 * fixed in the room until the next detection result replaces them.
 *
 * Without a camera pose (no calibration on the camera track) the old behaviour remains: a plane
 * that follows the head, with offsets tuned by hand for Quest 3.
 */

import { useEffect, useRef, useMemo } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import { useXR } from '@react-three/xr'
import { Text } from '@react-three/drei'
import * as THREE from 'three'
import type { Detection } from '../hooks/useDetection'
import type { FrameRecord } from '../hooks/useXRCamera.ts'
import { imagePlaneQuaternion, pixelToWorld } from '../passthrough/cameraModel.ts'
import { measureBoxes } from '../passthrough/placement.ts'

/**
 * Box decorations (line width, corner accents, label) are sized for a box seen from this distance.
 * A box placed farther away is scaled up by distance / BASE_DISTANCE, so it looks the same size.
 */
const BASE_DISTANCE = 0.18

/** Head-locked plane used when the camera has no calibration — offsets tuned by hand for Quest 3 */
const UNCALIBRATED_CONFIG = {
  distance: 0.6,
  xOffset: 0.04,
  yOffset: -0.130,
  planeHeight: 0.2,
}

/** How often the placed boxes are summarised on the console, for remote debugging (ms) */
const LOG_INTERVAL_MS = 5000

/** Where the stats line sits relative to the head when boxes are placed in the room */
const STATS_OFFSET = { distance: 0.6, y: -0.19, fontSize: 0.014 }

const CLASS_COLORS: Record<string, string> = {
  person: '#ff9f1c',
  car: '#ff6b6b',
  truck: '#ff6b6b',
  bus: '#ff6b6b',
  bicycle: '#4ecdc4',
  motorcycle: '#4ecdc4',
  dog: '#ffe66d',
  cat: '#ffe66d',
  bird: '#ffe66d',
  laptop: '#a855f7',
  cell_phone: '#a855f7',
  tv: '#a855f7',
  cup: '#22c55e',
  bottle: '#22c55e',
  chair: '#f59e0b',
  couch: '#f59e0b',
  bed: '#f59e0b',
  book: '#8b5cf6',
  clock: '#ec4899',
  default: '#39ff14',
}

function getClassColor(className: string): string {
  return CLASS_COLORS[className.toLowerCase()] || CLASS_COLORS.default
}

function CornerAccents({ width, height, color }: { width: number; height: number; color: string }) {
  const size = 0.008
  const thickness = 0.0008
  const corners = [
    { x: -width / 2, y: height / 2, rotH: 0, rotV: 0 },
    { x: width / 2, y: height / 2, rotH: 0, rotV: Math.PI },
    { x: -width / 2, y: -height / 2, rotH: Math.PI, rotV: 0 },
    { x: width / 2, y: -height / 2, rotH: Math.PI, rotV: Math.PI },
  ]

  return (
    <>
      {corners.map((corner, i) => (
        <group key={i} position={[corner.x, corner.y, 0.0002]}>
          <mesh position={[corner.rotV ? -size / 2 : size / 2, 0, 0]}>
            <planeGeometry args={[size, thickness * 2]} />
            <meshBasicMaterial color={color} />
          </mesh>
          <mesh position={[0, corner.rotH ? size / 2 : -size / 2, 0]}>
            <planeGeometry args={[thickness * 2, size]} />
            <meshBasicMaterial color={color} />
          </mesh>
        </group>
      ))}
    </>
  )
}

/** A bounding box drawn around its own origin. Sizes are in BASE_DISTANCE units (see above). */
function BoxFrame({ width, height, color, label }: { width: number; height: number; color: string; label: string }) {
  const lineWidth = 0.00035

  return (
    <>
      <mesh position={[0, height / 2 - lineWidth / 2, 0]}>
        <planeGeometry args={[width, lineWidth]} />
        <meshBasicMaterial color={color} />
      </mesh>
      <mesh position={[0, -height / 2 + lineWidth / 2, 0]}>
        <planeGeometry args={[width, lineWidth]} />
        <meshBasicMaterial color={color} />
      </mesh>
      <mesh position={[-width / 2 + lineWidth / 2, 0, 0]}>
        <planeGeometry args={[lineWidth, height]} />
        <meshBasicMaterial color={color} />
      </mesh>
      <mesh position={[width / 2 - lineWidth / 2, 0, 0]}>
        <planeGeometry args={[lineWidth, height]} />
        <meshBasicMaterial color={color} />
      </mesh>

      <CornerAccents width={width} height={height} color={color} />

      <mesh position={[-width / 2 + 0.025, height / 2 + 0.006, 0.001]}>
        <planeGeometry args={[0.045, 0.010]} />
        <meshBasicMaterial color="#000000" transparent opacity={0.75} />
      </mesh>
      <Text
        position={[-width / 2 + 0.025, height / 2 + 0.006, 0.002]}
        fontSize={0.006}
        color={color}
        anchorX="center"
        anchorY="middle"
        maxWidth={0.1}
      >
        {label}
      </Text>
    </>
  )
}

const detectionLabel = (det: Detection) => `${det.class} ${Math.round(det.confidence * 100)}%`

interface PlacedBox {
  detection: Detection
  /** Distance from the camera, metres; `measured` is false when the depth map had nothing for the box */
  depth: number
  measured: boolean
  /** Centre of the box in world space */
  position: THREE.Vector3
  /** Faces the camera the frame was taken with */
  quaternion: THREE.Quaternion
  scale: number
  /** Box size before scaling (BASE_DISTANCE units) */
  width: number
  height: number
}

/**
 * Put each detection where its object is in the room. Returns null when the frame has no camera pose.
 */
function placeDetections(
  detections: Detection[],
  imageSize: { width: number; height: number },
  frame: FrameRecord | null,
): PlacedBox[] | null {
  const measured = measureBoxes(detections.map((d) => d.bbox), imageSize, frame)
  if (!measured) return null
  const { pose, sx, sy, depths } = measured

  const quaternion = imagePlaneQuaternion(pose, new THREE.Quaternion())
  return detections.map((detection, i) => {
    const { bbox } = detection
    const depth = depths[i]
    const u = ((bbox.x1 + bbox.x2) / 2) * sx
    const v = ((bbox.y1 + bbox.y2) / 2) * sy
    return {
      detection,
      depth,
      measured: measured.measured[i],
      position: pixelToWorld(pose, u, v, depth, new THREE.Vector3()),
      quaternion,
      scale: depth / BASE_DISTANCE,
      width: (((bbox.x2 - bbox.x1) * sx) / pose.fx) * BASE_DISTANCE,
      height: (((bbox.y2 - bbox.y1) * sy) / pose.fy) * BASE_DISTANCE,
    }
  })
}

interface DetectionOverlay3DProps {
  detections: Detection[]
  imageSize: { width: number; height: number } | null
  /** The camera frame the detections were found in */
  frame: FrameRecord | null
  fps: number
  latency: number
}

const _cameraPosition = new THREE.Vector3()
const _cameraQuat = new THREE.Quaternion()
const _offset = new THREE.Vector3()

export function DetectionOverlay3D({ detections, imageSize, frame, fps, latency }: DetectionOverlay3DProps) {
  const session = useXR((s) => s.session)
  const isPresenting = !!session
  const { camera } = useThree()
  /** Head-locked group: the whole plane without calibration, only the stats line with it */
  const hudRef = useRef<THREE.Group>(null)

  const placed = useMemo(
    () => (imageSize ? placeDetections(detections, imageSize, frame) : null),
    [detections, imageSize, frame],
  )

  // Now and then, say on the console where the boxes were put (readable over adb, see CLAUDE.md).
  const lastLogRef = useRef(0)
  useEffect(() => {
    if (!placed || placed.length === 0) return
    const now = performance.now()
    if (now - lastLogRef.current < LOG_INTERVAL_MS) return
    lastLogRef.current = now
    console.log(
      '[Detection] placed: ' +
        placed.map((b) => `${b.detection.class} ${b.depth.toFixed(2)} m${b.measured ? '' : ' (no depth)'}`).join(', '),
    )
  }, [placed])

  const uncalibratedPlane = useMemo(() => {
    const aspectRatio = imageSize ? imageSize.width / imageSize.height : 1.35
    const height = UNCALIBRATED_CONFIG.planeHeight
    return { width: height * aspectRatio, height }
  }, [imageSize])

  useFrame(() => {
    if (!hudRef.current || !isPresenting) return

    camera.getWorldPosition(_cameraPosition)
    camera.getWorldQuaternion(_cameraQuat)

    if (placed) {
      _offset.set(0, STATS_OFFSET.y, -STATS_OFFSET.distance)
      hudRef.current.scale.setScalar(1)
    } else {
      _offset.set(UNCALIBRATED_CONFIG.xOffset, UNCALIBRATED_CONFIG.yOffset, -UNCALIBRATED_CONFIG.distance)
      hudRef.current.scale.setScalar(UNCALIBRATED_CONFIG.distance / BASE_DISTANCE)
    }
    hudRef.current.position.copy(_cameraPosition).add(_offset.applyQuaternion(_cameraQuat))
    hudRef.current.quaternion.copy(_cameraQuat)
  })

  if (!isPresenting || !imageSize || detections.length === 0) return null

  const stats = `YOLO: ${detections.length} obj | ${fps} fps | ${latency}ms`

  if (placed) {
    return (
      <>
        {placed.map((box) => (
          <group
            key={`det-${box.detection.id}-${box.detection.class}`}
            position={box.position}
            quaternion={box.quaternion}
            scale={box.scale}
          >
            <BoxFrame
              width={box.width}
              height={box.height}
              color={getClassColor(box.detection.class)}
              label={detectionLabel(box.detection)}
            />
          </group>
        ))}

        <group ref={hudRef}>
          <Text fontSize={STATS_OFFSET.fontSize} color="#39ff14" anchorX="center" anchorY="middle">
            {frame?.depth ? stats : `${stats} | no depth`}
          </Text>
        </group>
      </>
    )
  }

  // No camera pose: head-locked plane with hand-tuned offsets
  const { width: planeWidth, height: planeHeight } = uncalibratedPlane
  return (
    <group ref={hudRef}>
      {detections.map((det) => {
        const { bbox } = det
        const x1 = (bbox.x1 / imageSize.width - 0.5) * planeWidth
        const x2 = (bbox.x2 / imageSize.width - 0.5) * planeWidth
        const y1 = (0.5 - bbox.y1 / imageSize.height) * planeHeight
        const y2 = (0.5 - bbox.y2 / imageSize.height) * planeHeight
        return (
          <group key={`det-${det.id}-${det.class}`} position={[(x1 + x2) / 2, (y1 + y2) / 2, 0.002]}>
            <BoxFrame
              width={Math.abs(x2 - x1)}
              height={Math.abs(y1 - y2)}
              color={getClassColor(det.class)}
              label={detectionLabel(det)}
            />
          </group>
        )
      })}

      {/* Debug stats */}
      <Text
        position={[0, -planeHeight / 2 - 0.008, 0.001]}
        fontSize={0.005}
        color="#39ff14"
        anchorX="center"
        anchorY="middle"
      >
        {`${stats} | uncalibrated`}
      </Text>
    </group>
  )
}
