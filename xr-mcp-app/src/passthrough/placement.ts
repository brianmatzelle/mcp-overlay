/**
 * How far away the things in a set of image boxes are, for placing overlays on them.
 * Shared by the live detection boxes and the research annotation cards.
 */

import type { FramePose } from './cameraModel.ts'
import { boxDepth, type DepthGrid } from './depthGrid.ts'

/** A box in image pixels, origin top-left */
export interface PixelBox {
  x1: number
  y1: number
  x2: number
  y2: number
}

/** The parts of a captured frame that placement needs (useXRCamera's FrameRecord has them) */
export interface FrameGeometry {
  pose: FramePose | null
  depth: DepthGrid | null
}

export interface BoxDepths {
  pose: FramePose
  /** Multiply box coordinates by these to get pixels of the image `pose` describes */
  sx: number
  sy: number
  /** One distance per box, metres along the camera's optical axis */
  depths: number[]
  /** False where the depth map had nothing for the box and a stand-in distance was used */
  measured: boolean[]
}

/** Distance used when nothing in the frame could be measured (metres) */
export const DEFAULT_DEPTH = 1.5

/**
 * Distance of each box's contents. Returns null when the frame has no camera pose, i.e. when
 * boxes cannot be placed in the room at all.
 *
 * `imageSize` is the size of the image the boxes refer to. It is normally the image the pose
 * describes; the scale factors cover a server that resizes.
 */
export function measureBoxes(
  boxes: PixelBox[],
  imageSize: { width: number; height: number },
  frame: FrameGeometry | null | undefined,
): BoxDepths | null {
  const pose = frame?.pose
  if (!pose || !(imageSize.width > 0 && imageSize.height > 0)) return null

  const sx = pose.width / imageSize.width
  const sy = pose.height / imageSize.height
  const grid = frame.depth

  const found = boxes.map((b) => (grid ? boxDepth(grid, pose, b.x1 * sx, b.y1 * sy, b.x2 * sx, b.y2 * sy) : null))

  // A box the depth map does not cover is most likely about as far away as the others.
  const known = found.filter((d): d is number => d !== null).sort((a, b) => a - b)
  const standIn = known.length > 0 ? known[(known.length - 1) >> 1] : DEFAULT_DEPTH

  return {
    pose,
    sx,
    sy,
    depths: found.map((d) => d ?? standIn),
    measured: found.map((d) => d !== null),
  }
}
