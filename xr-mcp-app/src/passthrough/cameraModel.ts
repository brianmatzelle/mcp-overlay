/**
 * Pinhole model of a Quest passthrough camera, from the calibration that getUserMedia exposes.
 *
 * On Quest, `track.getSettings()` carries three non-standard fields:
 *   lensCalibration  [fx, fy, cx, cy, skew] in pixels at the track's resolution
 *   lensTranslation  camera position in the headset frame, metres
 *   lensRotation     headset -> camera rotation, as a quaternion
 * The headset frame is WebXR `viewer` space (x right, y up, z backward). The camera frame is
 * x right, y down, z along the optical axis. With R the rotation matrix of lensRotation:
 *   p_camera = R (p_viewer - t)        p_viewer = R^T p_camera + t
 * These conventions were measured on the headset; see "Camera calibration" in the root CLAUDE.md.
 *
 * No React and no DOM beyond MediaStreamTrack, so the maths can be checked in Node
 * (scripts/check-passthrough.ts).
 */

import { Quaternion, Vector3 } from 'three'

export interface CameraCalibration {
  fx: number
  fy: number
  cx: number
  cy: number
  /** Resolution the intrinsics refer to */
  width: number
  height: number
  /** Viewer -> camera rotation (lensRotation as reported) */
  rotation: Quaternion
  /** Camera position in viewer space, metres (lensTranslation as reported) */
  translation: Vector3
}

/** Where an image was taken from: a pinhole camera placed in world space. */
export interface FramePose {
  /** Camera centre, world space */
  position: Vector3
  /** Camera -> world rotation. Camera axes: x right, y down, z along the optical axis */
  quaternion: Quaternion
  /** Intrinsics in pixels of the image this pose belongs to */
  fx: number
  fy: number
  cx: number
  cy: number
  width: number
  height: number
}

interface PointLike {
  x: number
  y: number
  z: number
  w?: number
}

interface QuestTrackSettings extends MediaTrackSettings {
  lensCalibration?: ArrayLike<number>
  lensRotation?: PointLike
  lensTranslation?: PointLike
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** Build a calibration from raw field values. Returns null if anything is missing or implausible. */
export function makeCameraCalibration(
  lensCalibration: ArrayLike<number> | null | undefined,
  lensRotation: PointLike | null | undefined,
  lensTranslation: PointLike | null | undefined,
  width: number | undefined,
  height: number | undefined,
): CameraCalibration | null {
  if (!lensCalibration || lensCalibration.length < 4 || !lensRotation || !lensTranslation) return null
  if (!isNum(width) || !isNum(height) || width <= 0 || height <= 0) return null
  const [fx, fy, cx, cy] = Array.from(lensCalibration)
  if (![fx, fy, cx, cy].every(isNum) || fx <= 0 || fy <= 0) return null
  const { x, y, z, w } = lensRotation
  if (![x, y, z, w].every(isNum)) return null
  const rotation = new Quaternion(x, y, z, w)
  // A zero quaternion would mean the field is present but not filled in.
  if (rotation.lengthSq() < 0.5) return null
  rotation.normalize()
  if (![lensTranslation.x, lensTranslation.y, lensTranslation.z].every(isNum)) return null
  const translation = new Vector3(lensTranslation.x, lensTranslation.y, lensTranslation.z)
  return { fx, fy, cx, cy, width, height, rotation, translation }
}

/** Read the calibration off a camera track. Null on anything that is not a Quest passthrough camera. */
export function readCameraCalibration(track: MediaStreamTrack): CameraCalibration | null {
  const s = track.getSettings() as QuestTrackSettings
  // lensRotation / lensTranslation are DOMPointReadOnly: read the members, don't serialise them.
  return makeCameraCalibration(s.lensCalibration, s.lensRotation, s.lensTranslation, s.width, s.height)
}

/**
 * Pose of the camera in world space, given where the viewer was when the image was exposed.
 * `imageWidth`/`imageHeight` are the size of the image the pose is for (it may be a scaled copy of the track).
 */
export function framePoseFromViewer(
  calib: CameraCalibration,
  viewerPosition: Vector3,
  viewerQuaternion: Quaternion,
  imageWidth: number = calib.width,
  imageHeight: number = calib.height,
): FramePose {
  const sx = imageWidth / calib.width
  const sy = imageHeight / calib.height
  return {
    // world = viewer . (R^T p_camera + t)
    position: calib.translation.clone().applyQuaternion(viewerQuaternion).add(viewerPosition),
    quaternion: viewerQuaternion.clone().multiply(calib.rotation.clone().invert()),
    fx: calib.fx * sx,
    fy: calib.fy * sy,
    cx: calib.cx * sx,
    cy: calib.cy * sy,
    width: imageWidth,
    height: imageHeight,
  }
}

/** 180 degrees about x: turns an XRView's axes (x right, y up, z backward) into camera axes. */
const VIEW_TO_CAMERA = new Quaternion(1, 0, 0, 0)

/**
 * Pose for an image that is aligned with an XRView (WebXR Raw Camera Access).
 * `projection` is the view's column-major projection matrix.
 */
export function framePoseFromView(
  viewPosition: Vector3,
  viewQuaternion: Quaternion,
  projection: ArrayLike<number>,
  imageWidth: number,
  imageHeight: number,
): FramePose {
  return {
    position: viewPosition.clone(),
    quaternion: viewQuaternion.clone().multiply(VIEW_TO_CAMERA),
    fx: (projection[0] * imageWidth) / 2,
    fy: (projection[5] * imageHeight) / 2,
    cx: ((1 - projection[8]) * imageWidth) / 2,
    cy: ((1 + projection[9]) * imageHeight) / 2,
    width: imageWidth,
    height: imageHeight,
  }
}

/** World point on the ray through pixel (u, v), at `depth` metres along the optical axis. */
export function pixelToWorld(pose: FramePose, u: number, v: number, depth: number, out: Vector3): Vector3 {
  return out
    .set(((u - pose.cx) / pose.fx) * depth, ((v - pose.cy) / pose.fy) * depth, depth)
    .applyQuaternion(pose.quaternion)
    .add(pose.position)
}

const _inv = new Quaternion()
const _p = new Vector3()

/** Project a world point into the image. `depth` <= 0 means the point is behind the camera. */
export function worldToPixel(pose: FramePose, point: Vector3, out: { u: number; v: number; depth: number }) {
  _p.copy(point).sub(pose.position).applyQuaternion(_inv.copy(pose.quaternion).invert())
  out.depth = _p.z
  out.u = (pose.fx * _p.x) / _p.z + pose.cx
  out.v = (pose.fy * _p.y) / _p.z + pose.cy
  return out
}

/**
 * Rotation for something drawn flat on the image plane and seen from the camera:
 * local x = image right, local y = image up, local z = towards the camera.
 */
export function imagePlaneQuaternion(pose: FramePose, out: Quaternion): Quaternion {
  return out.copy(pose.quaternion).multiply(VIEW_TO_CAMERA)
}
