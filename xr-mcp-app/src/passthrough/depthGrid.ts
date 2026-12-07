/**
 * Distance lookup for camera pixels, built from a WebXR depth map.
 *
 * A camera image alone gives a direction for each pixel, not a distance. The headset's depth map
 * (one per eye, 320x320 on Quest) gives distances, but as seen from the eye, a few centimetres
 * from the camera. buildDepthGrid() moves the depth map into the camera's view: every depth texel
 * becomes a world point, is projected into the camera image, and the nearest one per coarse grid
 * cell is kept. boxDepth() then answers "how far away is the thing inside this bounding box".
 *
 * What a Quest depth texel means (measured, see "WebXR depth sensing on Quest" in the root CLAUDE.md):
 * the value d is a depth-buffer value, z = depthNear / (1 - d) metres in front of the eye;
 * texel row 0 is the bottom of the view; the map covers the view's own projection.
 */

import { Matrix4, Quaternion } from 'three'
import type { FramePose } from './cameraModel.ts'

export interface DepthReadback {
  /**
   * Texels, row 0 = bottom of the view. The depth-buffer value is packed big-endian into the first
   * three bytes of each texel (see DEPTH_PACK_SHADER in depthReader.ts).
   */
  pixels: Uint8Array
  /** 4 for a readPixels RGBA buffer */
  bytesPerPixel: number
  width: number
  height: number
  depthNear: number
  /** The depth view's pose: view -> world, column-major */
  viewMatrix: ArrayLike<number>
  /** The depth view's projection, column-major */
  projectionMatrix: ArrayLike<number>
}

export interface DepthGrid {
  /** Cells per side. Cell (gx, gy) covers image x in [gx, gx+1) * width / size, likewise for y from the top. */
  size: number
  /** Nearest depth seen in each cell, metres along the camera's optical axis; 0 = nothing seen. Row-major. */
  data: Float32Array
}

/** Depths outside this range are dropped: closer is the user's own face gasket or noise, farther is "no return". */
const MIN_DEPTH = 0.1
const MAX_DEPTH = 20

const _viewToCamera = new Matrix4()
const _worldToCamera = new Matrix4()
const _translate = new Matrix4()
const _q = new Quaternion()

export function buildDepthGrid(rb: DepthReadback, pose: FramePose, size = 48, stride = 2): DepthGrid {
  const data = new Float32Array(size * size)
  const { pixels, bytesPerPixel: bpp, width: w, height: h, depthNear } = rb
  const P = rb.projectionMatrix
  const p0 = P[0]
  const p5 = P[5]
  const p8 = P[8]
  const p9 = P[9]

  // view -> world -> camera in one matrix
  _worldToCamera
    .makeRotationFromQuaternion(_q.copy(pose.quaternion).invert())
    .multiply(_translate.makeTranslation(-pose.position.x, -pose.position.y, -pose.position.z))
  _viewToCamera.fromArray(rb.viewMatrix).premultiply(_worldToCamera)
  const e = _viewToCamera.elements

  const start = stride >> 1
  for (let j = start; j < h; j += stride) {
    const yn = ((j + 0.5) / h) * 2 - 1
    for (let i = start; i < w; i += stride) {
      const o = (j * w + i) * bpp
      const d = (pixels[o] * 65536 + pixels[o + 1] * 256 + pixels[o + 2]) / 16777215
      if (d <= 0 || d >= 1) continue
      const z = depthNear / (1 - d)
      if (z < MIN_DEPTH || z > MAX_DEPTH) continue
      // the texel's point in view space (x right, y up, z backward)
      const xn = ((i + 0.5) / w) * 2 - 1
      const xv = (z * (xn + p8)) / p0
      const yv = (z * (yn + p9)) / p5
      const zv = -z
      // ... in camera space (x right, y down, z forward)
      const zc = e[2] * xv + e[6] * yv + e[10] * zv + e[14]
      if (zc < MIN_DEPTH) continue
      const xc = e[0] * xv + e[4] * yv + e[8] * zv + e[12]
      const yc = e[1] * xv + e[5] * yv + e[9] * zv + e[13]
      const gx = Math.floor((((pose.fx * xc) / zc + pose.cx) / pose.width) * size)
      const gy = Math.floor((((pose.fy * yc) / zc + pose.cy) / pose.height) * size)
      if (gx < 0 || gx >= size || gy < 0 || gy >= size) continue
      const k = gy * size + gx
      if (data[k] === 0 || zc < data[k]) data[k] = zc
    }
  }
  return { size, data }
}

function collect(grid: DepthGrid, pose: FramePose, x1: number, y1: number, x2: number, y2: number, out: number[]) {
  const { size, data } = grid
  const clamp = (v: number) => Math.min(size - 1, Math.max(0, v))
  const gx1 = clamp(Math.floor((x1 / pose.width) * size))
  const gx2 = clamp(Math.floor((x2 / pose.width) * size))
  const gy1 = clamp(Math.floor((y1 / pose.height) * size))
  const gy2 = clamp(Math.floor((y2 / pose.height) * size))
  for (let gy = gy1; gy <= gy2; gy++) {
    for (let gx = gx1; gx <= gx2; gx++) {
      const z = data[gy * size + gx]
      if (z > 0) out.push(z)
    }
  }
}

const _depths: number[] = []

/**
 * Depth of whatever fills a pixel box (x1, y1)-(x2, y2) of the image `pose` belongs to: the median
 * over the middle of the box, where the object is more likely than its background. Null if the
 * depth map did not cover the box.
 */
export function boxDepth(grid: DepthGrid, pose: FramePose, x1: number, y1: number, x2: number, y2: number): number | null {
  const mx = (x2 - x1) * 0.2
  const my = (y2 - y1) * 0.2
  _depths.length = 0
  collect(grid, pose, x1 + mx, y1 + my, x2 - mx, y2 - my, _depths)
  if (_depths.length === 0) collect(grid, pose, x1, y1, x2, y2, _depths)
  if (_depths.length === 0) return null
  _depths.sort((a, b) => a - b)
  return _depths[(_depths.length - 1) >> 1]
}
