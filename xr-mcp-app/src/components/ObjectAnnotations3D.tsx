/**
 * ObjectAnnotations3D — renders enriched object annotations in XR space.
 *
 * When the camera frame the tool looked at is known and has a camera pose (see useXRCamera),
 * each object gets a card floating just above the object itself: the card is placed along the
 * camera ray through the top of the object's bounding box, at the object's measured distance,
 * and turns to face the viewer.
 *
 * Without that, the older layouts remain: a small map of the image at the gaze anchor
 * (`worldPosition`), or a head-locked plane with offsets tuned by hand for Quest 3.
 */

import { useEffect, useRef, useMemo } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import { useXR } from '@react-three/xr'
import { Text } from '@react-three/drei'
import * as THREE from 'three'
import { colors, typography, opacity, radii, createRoundedRectGeometry } from '../design-system.ts'
import type { FrameRecord } from '../hooks/useXRCamera.ts'
import { pixelToWorld } from '../passthrough/cameraModel.ts'
import { measureBoxes } from '../passthrough/placement.ts'

// Head-locked plane used when the frame has no camera pose — tuned by hand for Quest 3
// (same values as garvis XRCameraFeed)
const OVERLAY_CONFIG = {
  distance: 0.6,
  xOffset: 0.04,
  yOffset: -0.130,
  planeHeight: 0.2,
  baseDistance: 0.18,
}

/** Card size (same units as the card geometry: metres at scale 1) */
const CARD_WIDTH = 0.08
const CARD_HEIGHT = 0.045

/**
 * A card placed on an object is scaled by distance / CARD_BASE_DISTANCE, so it always looks as big
 * as a CARD_WIDTH-wide card held this far away (about 9 degrees wide).
 */
const CARD_BASE_DISTANCE = 0.5
/** Gap between the top of the object's box and the bottom of its card, in card units */
const CARD_GAP = 0.012

interface ObjectBBox {
  x1: number
  y1: number
  x2: number
  y2: number
}

interface ObjectIdentification {
  name: string
  brand: string | null
  model: string | null
  color: string
  category: string
  description: string
}

interface ObjectEnrichment {
  summary: string
  price_estimate: {
    range_low: string
    range_high: string
    currency: string
    note: string
  }
  specs: Record<string, string>
  search_query: string
}

interface DetectedObject {
  id: number
  class: string
  confidence: number
  bbox: ObjectBBox
  identification: ObjectIdentification
  enrichment: ObjectEnrichment
}

interface VisionResearchResult {
  success: boolean
  count: number
  image_size: { width: number; height: number }
  objects: DetectedObject[]
}

interface ObjectAnnotations3DProps {
  /** Raw JSON string from tool result content[0].text */
  contentText: string | null
  /** The camera frame the tool looked at. With a camera pose, cards are placed on the objects themselves */
  frame?: FrameRecord | null
  /** Fixed world-space anchor position, used when `frame` has no pose (overrides camera-follow) */
  worldPosition?: THREE.Vector3
}

/** Convert pixel coords to plane coords (origin center, Y up) */
function pixelToPlane(
  px: number,
  py: number,
  imageWidth: number,
  imageHeight: number,
  planeWidth: number,
  planeHeight: number,
) {
  const nx = px / imageWidth
  const ny = py / imageHeight
  const x = (nx - 0.5) * planeWidth
  const y = (0.5 - ny) * planeHeight
  return { x, y }
}

/** Single annotation card for one detected object */
function AnnotationCard({
  obj,
  imageSize,
  planeWidth,
  planeHeight,
}: {
  obj: DetectedObject
  imageSize: { width: number; height: number }
  planeWidth: number
  planeHeight: number
}) {
  const { bbox } = obj

  // Card anchor: center of bounding box
  const bboxCenterX = (bbox.x1 + bbox.x2) / 2
  const bboxCenterY = (bbox.y1 + bbox.y2) / 2
  const bboxTopY = bbox.y1

  const anchor = pixelToPlane(bboxCenterX, bboxCenterY, imageSize.width, imageSize.height, planeWidth, planeHeight)
  const top = pixelToPlane(bboxCenterX, bboxTopY, imageSize.width, imageSize.height, planeWidth, planeHeight)

  // Card positioned above the bbox
  const cardOffsetY = 0.025
  const cardX = anchor.x
  const cardY = top.y + cardOffsetY

  return (
    <group position={[cardX, cardY, 0.003]}>
      <CardFace obj={obj} />

      {/* Connector line from card to bbox center */}
      <ConnectorLine
        fromX={0}
        fromY={-CARD_HEIGHT / 2}
        toX={0}
        toY={anchor.y - cardY}
      />
    </group>
  )
}

/** The card itself, centred on its own origin: name, brand, price */
function CardFace({ obj }: { obj: DetectedObject }) {
  const { identification, enrichment } = obj
  const cardWidth = CARD_WIDTH
  const cardHeight = CARD_HEIGHT

  const name = identification?.name || obj.class
  const brand = identification?.brand
  const priceLow = enrichment?.price_estimate?.range_low
  const priceHigh = enrichment?.price_estimate?.range_high
  const priceText = priceLow && priceHigh ? `${priceLow} - ${priceHigh}` : priceLow || priceHigh || ''

  const cardGeometry = useMemo(
    () => createRoundedRectGeometry(cardWidth, cardHeight, radii.sm),
    [cardWidth, cardHeight],
  )

  return (
    <>
      {/* Card background */}
      <mesh geometry={cardGeometry}>
        <meshBasicMaterial color={colors.bg.primary} transparent opacity={opacity.strong} />
      </mesh>

      {/* Accent bar at top */}
      <mesh position={[0, cardHeight / 2 - 0.001, 0.001]}>
        <planeGeometry args={[cardWidth - 0.004, 0.002]} />
        <meshBasicMaterial color={colors.accent.primary} />
      </mesh>

      {/* Product name */}
      <Text
        position={[0, cardHeight / 2 - 0.010, 0.001]}
        fontSize={typography.fontSize.xs}
        color={colors.text.primary}
        anchorX="center"
        anchorY="middle"
        fontWeight="bold"
        maxWidth={cardWidth - 0.008}
      >
        {name.length > 28 ? name.slice(0, 26) + '...' : name}
      </Text>

      {/* Brand */}
      {brand && (
        <Text
          position={[0, cardHeight / 2 - 0.019, 0.001]}
          fontSize={typography.fontSize.xs * 0.85}
          color={colors.text.secondary}
          anchorX="center"
          anchorY="middle"
          maxWidth={cardWidth - 0.008}
        >
          {brand}
        </Text>
      )}

      {/* Price range */}
      {priceText && (
        <Text
          position={[0, -cardHeight / 2 + 0.008, 0.001]}
          fontSize={typography.fontSize.xs}
          color={colors.success.base}
          anchorX="center"
          anchorY="middle"
        >
          {priceText}
        </Text>
      )}
    </>
  )
}

interface PlacedCard {
  obj: DetectedObject
  /** Card centre in world space */
  position: THREE.Vector3
  scale: number
  /** From the bottom of the card down to the middle of the object, in card units */
  stemLength: number
}

/** Put each object's card just above the object in the room. Null when the frame has no camera pose. */
function placeCards(data: VisionResearchResult, frame: FrameRecord | null | undefined): PlacedCard[] | null {
  if (!data.image_size) return null
  const measured = measureBoxes(data.objects.map((o) => o.bbox), data.image_size, frame)
  if (!measured) return null
  const { pose, sx, sy, depths } = measured

  // "Up" in the image, as a direction in the room
  const imageUp = new THREE.Vector3(0, -1, 0).applyQuaternion(pose.quaternion)

  return data.objects.map((obj, i) => {
    const { bbox } = obj
    const depth = depths[i]
    const scale = depth / CARD_BASE_DISTANCE
    const u = ((bbox.x1 + bbox.x2) / 2) * sx
    const top = pixelToWorld(pose, u, bbox.y1 * sy, depth, new THREE.Vector3())
    const halfBoxHeight = ((((bbox.y2 - bbox.y1) / 2) * sy) / pose.fy) * depth
    return {
      obj,
      position: top.addScaledVector(imageUp, (CARD_GAP + CARD_HEIGHT / 2) * scale),
      scale,
      stemLength: CARD_GAP + halfBoxHeight / scale,
    }
  })
}

const _viewerPosition = new THREE.Vector3()

/** A card fixed above its object, always turned towards the viewer */
function WorldAnnotationCard({ card }: { card: PlacedCard }) {
  const { camera } = useThree()
  const groupRef = useRef<THREE.Group>(null)

  useFrame(() => {
    if (!groupRef.current) return
    camera.getWorldPosition(_viewerPosition)
    groupRef.current.lookAt(_viewerPosition)
  })

  const stemEnd = -CARD_HEIGHT / 2 - card.stemLength
  return (
    <group ref={groupRef} position={card.position} scale={card.scale}>
      <CardFace obj={card.obj} />
      {/* Stem from the card down to the middle of the object, ending in a dot */}
      <ConnectorLine fromX={0} fromY={-CARD_HEIGHT / 2} toX={0} toY={stemEnd} />
      <mesh position={[0, stemEnd, 0]}>
        <circleGeometry args={[0.0018, 16]} />
        <meshBasicMaterial color={colors.accent.primary} />
      </mesh>
    </group>
  )
}

/** Thin line connecting card to bbox */
function ConnectorLine({
  fromX,
  fromY,
  toX,
  toY,
}: {
  fromX: number
  fromY: number
  toX: number
  toY: number
}) {
  const dx = toX - fromX
  const dy = toY - fromY
  const length = Math.sqrt(dx * dx + dy * dy)
  if (length < 0.001) return null

  const midX = (fromX + toX) / 2
  const midY = (fromY + toY) / 2
  const angle = Math.atan2(dy, dx)

  return (
    <mesh position={[midX, midY, -0.001]} rotation={[0, 0, angle]}>
      <planeGeometry args={[length, 0.0005]} />
      <meshBasicMaterial color={colors.accent.primary} transparent opacity={opacity.semi} />
    </mesh>
  )
}

export function ObjectAnnotations3D({ contentText, frame, worldPosition }: ObjectAnnotations3DProps) {
  const session = useXR((s) => s.session)
  const isPresenting = !!session
  const { camera } = useThree()
  const groupRef = useRef<THREE.Group>(null)

  // Parse data
  const data = useMemo<VisionResearchResult | null>(() => {
    if (!contentText) return null
    try {
      return JSON.parse(contentText)
    } catch {
      return null
    }
  }, [contentText])

  // With a camera pose for the frame: one card per object, placed in the room
  const placedCards = useMemo(
    () => (data?.success && data.objects.length > 0 ? placeCards(data, frame) : null),
    [data, frame],
  )

  // One console line per result, to see on the headset which placement was used
  useEffect(() => {
    if (!data?.success || data.objects.length === 0) return
    if (placedCards) {
      const list = placedCards.map((c) => `${c.obj.identification?.name || c.obj.class} ${(c.scale * CARD_BASE_DISTANCE).toFixed(2)} m`)
      console.log(`[Annotations] placed above the objects: ${list.join(', ')}${frame?.depth ? '' : ' (no depth map: distances are stand-ins)'}`)
    } else {
      console.log(`[Annotations] ${data.objects.length} objects, but no camera pose for that frame: using the gaze anchor`)
    }
  }, [data, placedCards, frame])

  // Calculate plane dimensions from image aspect ratio
  const planeDimensions = useMemo(() => {
    if (data?.image_size) {
      const aspectRatio = data.image_size.width / data.image_size.height
      const height = OVERLAY_CONFIG.planeHeight
      return { width: height * aspectRatio, height }
    }
    return { width: 0.27, height: 0.2 }
  }, [data?.image_size])

  // Position the plane layouts: world-anchored or camera-follow (cards placed in the room position themselves)
  useFrame(() => {
    if (!groupRef.current || !isPresenting) return

    const cameraPosition = new THREE.Vector3()
    camera.getWorldPosition(cameraPosition)

    if (worldPosition) {
      // Gaze-anchored: fixed world position, billboard toward camera
      groupRef.current.position.lerp(worldPosition, 0.15)
      groupRef.current.lookAt(cameraPosition)
      groupRef.current.scale.setScalar(1)
      return
    }

    // Camera-follow modes (existing behavior)
    const cameraQuat = new THREE.Quaternion()
    camera.getWorldQuaternion(cameraQuat)

    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(cameraQuat).normalize()

    // No camera pose and no gaze anchor: heuristic offsets, tuned by hand for the Quest 3 camera
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(cameraQuat).normalize()
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(cameraQuat).normalize()

    const position = cameraPosition
      .clone()
      .add(forward.multiplyScalar(OVERLAY_CONFIG.distance))
      .add(right.multiplyScalar(OVERLAY_CONFIG.xOffset))
      .add(up.multiplyScalar(OVERLAY_CONFIG.yOffset))

    groupRef.current.position.copy(position)
    groupRef.current.quaternion.copy(cameraQuat)

    const scale = OVERLAY_CONFIG.distance / OVERLAY_CONFIG.baseDistance
    groupRef.current.scale.setScalar(scale)
  })

  if (!isPresenting || !data || !data.success || data.objects.length === 0) return null

  if (placedCards) {
    return (
      <>
        {placedCards.map((card) => (
          <WorldAnnotationCard key={`obj-${card.obj.id}-${card.obj.bbox.x1}-${card.obj.bbox.y1}`} card={card} />
        ))}
      </>
    )
  }

  return (
    <group ref={groupRef}>
      {data.objects.map((obj) => (
        <AnnotationCard
          key={`obj-${obj.id}-${obj.bbox.x1}-${obj.bbox.y1}`}
          obj={obj}
          imageSize={data.image_size}
          planeWidth={planeDimensions.width}
          planeHeight={planeDimensions.height}
        />
      ))}

      {/* Result count badge */}
      <Text
        position={[0, -OVERLAY_CONFIG.planeHeight / 2 - 0.015, 0.001]}
        fontSize={typography.fontSize.xs}
        color={colors.text.tertiary}
        anchorX="center"
        anchorY="middle"
      >
        {`${data.count} object${data.count !== 1 ? 's' : ''} detected`}
      </Text>
    </group>
  )
}
