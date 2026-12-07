// Usage: node scripts/check-passthrough.ts [captureDir]
//
// Checks the passthrough-camera maths in src/passthrough without a headset.
//   1. Self-consistency on made-up numbers (always runs).
//   2. With a capture directory from tools/quest-probe (run `reference.py <captureDir>` there first):
//      the TypeScript must reproduce the numpy reference, which is the version that was checked
//      against real camera images.
// Needs Node 22.18+ (runs TypeScript directly).
import fs from 'node:fs'
import path from 'node:path'
import { Matrix4, Quaternion, Vector3 } from 'three'
import {
  framePoseFromView,
  framePoseFromViewer,
  imagePlaneQuaternion,
  makeCameraCalibration,
  pixelToWorld,
  worldToPixel,
} from '../src/passthrough/cameraModel.ts'
import { boxDepth, buildDepthGrid } from '../src/passthrough/depthGrid.ts'
import { PoseHistory } from '../src/passthrough/poseHistory.ts'

let failures = 0
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`)
  if (!ok) failures++
}
const near = (a: number, b: number, eps: number) => Math.abs(a - b) <= eps

// ---------------------------------------------------------------- 1. self-consistency
{
  // Shaped like the right camera of a Quest 3 (rounded: the exact numbers differ per headset).
  const calib = makeCameraCalibration(
    [864.5, 864.5, 633.6, 636.2, 0],
    { x: -0.9956, y: -0.0005, z: -0.0009, w: 0.0939 },
    { x: 0.031, y: -0.017, z: -0.061 },
    1280,
    1280,
  )!
  check('calibration parses', calib !== null && near(calib.fx, 864.5, 1e-9))
  check('missing fields give null', makeCameraCalibration(undefined, undefined, undefined, 1280, 1280) === null)
  check('zero quaternion gives null', makeCameraCalibration([1, 1, 0, 0], { x: 0, y: 0, z: 0, w: 0 }, { x: 0, y: 0, z: 0 }, 1, 1) === null)

  // Head at the origin looking down -z: the optical axis must point forward and about 11 degrees down.
  const pose = framePoseFromViewer(calib, new Vector3(), new Quaternion())
  const axis = pixelToWorld(pose, pose.cx, pose.cy, 1, new Vector3()).sub(pose.position)
  const pitch = (Math.atan2(axis.y, -axis.z) * 180) / Math.PI
  check('optical axis is forward and pitched ~11 deg down', axis.z < -0.9 && near(pitch, -10.8, 0.5), `pitch ${pitch.toFixed(2)} deg`)
  check('camera sits right of and in front of the viewer origin', pose.position.x > 0.02 && pose.position.z < -0.05)
  const right = pixelToWorld(pose, pose.cx + 100, pose.cy, 1, new Vector3()).sub(pose.position).sub(axis)
  const down = pixelToWorld(pose, pose.cx, pose.cy + 100, 1, new Vector3()).sub(pose.position).sub(axis)
  check('image right is world right, image down is world down', right.x > 0.1 && down.y < -0.1)

  // Round trip through an arbitrary head pose, on a half-size copy of the image.
  const headQ = new Quaternion().setFromAxisAngle(new Vector3(0.3, 0.9, 0.1).normalize(), 0.8)
  const half = framePoseFromViewer(calib, new Vector3(0.4, 1.6, -0.2), headQ, 640, 640)
  const world = pixelToWorld(half, 123.4, 456.7, 2.5, new Vector3())
  const back = worldToPixel(half, world, { u: 0, v: 0, depth: 0 })
  check('pixel -> world -> pixel round trip', near(back.u, 123.4, 1e-6) && near(back.v, 456.7, 1e-6) && near(back.depth, 2.5, 1e-9))
  const full = framePoseFromViewer(calib, new Vector3(0.4, 1.6, -0.2), headQ)
  const same = pixelToWorld(full, 246.8, 913.4, 2.5, new Vector3())
  check('a scaled image gives the same rays', same.distanceTo(world) < 1e-9)

  // Image-plane orientation: +x right, +y up, +z back towards the camera.
  const q = imagePlaneQuaternion(pose, new Quaternion())
  const zBack = new Vector3(0, 0, 1).applyQuaternion(q)
  const yUp = new Vector3(0, 1, 0).applyQuaternion(q)
  check('image-plane frame faces the camera', zBack.dot(axis.clone().normalize()) < -0.999 && yUp.dot(down.clone().normalize()) < -0.999)

  // Raw-camera-access pose: a symmetric 90 degree view maps its corners to the image corners.
  const proj = new Matrix4().makePerspective(-0.1, 0.1, 0.1, -0.1, 0.1, 100).elements
  const viewPose = framePoseFromView(new Vector3(1, 2, 3), headQ, proj, 800, 800)
  const corner = new Vector3(-1, 1, -1).applyQuaternion(headQ).add(new Vector3(1, 2, 3)) // up-left, 1 m ahead
  const cpx = worldToPixel(viewPose, corner, { u: 0, v: 0, depth: 0 })
  check('view-aligned pose: top-left corner lands on pixel (0, 0)', near(cpx.u, 0, 1e-6) && near(cpx.v, 0, 1e-6) && near(cpx.depth, 1, 1e-9))

  // Pose history: interpolation and clamping.
  const hist = new PoseHistory(4)
  const p = new Vector3()
  const hq = new Quaternion()
  check('empty history has no pose', hist.sample(0, p, hq) === false)
  for (let i = 0; i < 6; i++) {
    hist.push(100 + i * 10, { x: i, y: 0, z: 0 }, new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), i * 0.1))
  } // capacity 4: holds times 120..150
  hist.sample(135, p, hq)
  const angle = 2 * Math.acos(Math.min(1, Math.abs(hq.w)))
  check('history interpolates between entries', near(p.x, 3.5, 1e-9) && near(angle, 0.35, 1e-9))
  hist.sample(500, p, hq)
  check('history clamps to the newest entry', near(p.x, 5, 1e-12))
  hist.sample(0, p, hq)
  check('history clamps to the oldest entry it still holds', near(p.x, 2, 1e-12))
  hist.sample(140, p, hq)
  check('history returns an exact entry', near(p.x, 4, 1e-12))

  // Depth grid on a synthetic wall 2 m in front of an eye that coincides with a forward-looking camera.
  const w = 64
  const depthNear = 0.1
  const d = 1 - depthNear / 2 // depth-buffer value for z = 2 m
  const v24 = Math.round(d * 16777215)
  const pixels = new Uint8Array(w * w * 4)
  for (let i = 0; i < w * w; i++) pixels.set([v24 >> 16, (v24 >> 8) & 255, v24 & 255, 255], i * 4)
  const eyeProj = new Matrix4().makePerspective(-0.1, 0.1, 0.1, -0.1, 0.1, 100).elements // 90 degree view
  const cam = framePoseFromView(new Vector3(), new Quaternion(), eyeProj, 640, 640)
  const grid = buildDepthGrid(
    { pixels, bytesPerPixel: 4, width: w, height: w, depthNear, viewMatrix: new Matrix4().elements, projectionMatrix: eyeProj },
    cam, 16, 1,
  )
  const known = Array.from(grid.data).filter((z) => z > 0)
  check('synthetic wall: every cell sees 2 m', known.length === 256 && known.every((z) => near(z, 2, 1e-4)), `${known.length} cells`)
  check('boxDepth returns the wall distance', near(boxDepth(grid, cam, 100, 100, 300, 300) ?? 0, 2, 1e-4))
  check('boxDepth is null on an empty grid', boxDepth({ size: 16, data: new Float32Array(256) }, cam, 100, 100, 300, 300) === null)
}

// ---------------------------------------------------------------- 2. against the numpy reference
const dir = process.argv[2]
if (!dir) {
  console.log('\n(no capture directory given: skipped the comparison with the numpy reference)')
} else {
  const capture = JSON.parse(fs.readFileSync(path.join(dir, 'capture.json'), 'utf8'))
  const reference = JSON.parse(fs.readFileSync(path.join(dir, 'reference.json'), 'utf8'))
  let worstPoint = 0
  let worstCell = 0
  let cellsCompared = 0
  let cellsMismatched = 0
  for (const c of reference.cases) {
    const sample = capture.samples[c.sample]
    const settings = capture.cameras.find((x: { label: string }) => x.label === c.camera).settings
    const calib = makeCameraCalibration(settings.lensCalibration, settings.lensRotation, settings.lensTranslation, settings.width, settings.height)!
    const viewer = new Matrix4().fromArray(sample.viewer.matrix)
    const vp = new Vector3()
    const vq = new Quaternion()
    viewer.decompose(vp, vq, new Vector3())
    const pose = framePoseFromViewer(calib, vp, vq)

    c.pixels.forEach(([u, v, z]: number[], i: number) => {
      const got = pixelToWorld(pose, u, v, z, new Vector3())
      worstPoint = Math.max(worstPoint, got.distanceTo(new Vector3(...(c.world[i] as [number, number, number]))))
    })

    const depths = (sample.depth ?? []).filter((dd: { rgb24?: string }) => dd.rgb24)
    depths.forEach((dd: Record<string, never>, gi: number) => {
      const grid = buildDepthGrid(
        {
          pixels: new Uint8Array(Buffer.from(dd.rgb24 as string, 'base64')),
          bytesPerPixel: 3,
          width: dd.width,
          height: dd.height,
          depthNear: dd.depthNear,
          viewMatrix: dd.transformMatrix,
          projectionMatrix: dd.projectionMatrix,
        },
        pose, reference.grid, reference.stride,
      )
      const want: number[] = c.grids[gi].data
      for (let k = 0; k < want.length; k++) {
        cellsCompared++
        // A texel that projects onto a cell border can fall either side in float32 vs float64.
        if ((want[k] > 0) !== (grid.data[k] > 0)) { cellsMismatched++; continue }
        const err = Math.abs(want[k] - grid.data[k])
        if (err > 1e-3) cellsMismatched++
        else worstCell = Math.max(worstCell, err)
      }
    })
  }
  console.log()
  check(`pixel -> world matches numpy over ${reference.cases.length} sample/camera cases`, worstPoint < 1e-5, `worst ${(worstPoint * 1000).toExponential(2)} mm`)
  check(`depth grids match numpy`, cellsCompared > 0 && cellsMismatched / cellsCompared < 0.002,
    `${cellsCompared} cells, ${cellsMismatched} differ, worst agreeing error ${(worstCell * 1000).toFixed(3)} mm`)
}

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) FAILED`)
process.exit(failures === 0 ? 0 : 1)
