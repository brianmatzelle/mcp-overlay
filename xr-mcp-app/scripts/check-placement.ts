// Usage: node scripts/check-placement.ts <captureDir>
//
// End-to-end check of overlay placement on a real capture, without a headset.
// Needs, in the capture directory (see tools/quest-probe): capture.json and detections.json
// (YOLO results for each back-camera frame at 640 px, keyed "<sample>|<camera label>").
//
// Detections found in the right camera's image are placed in the room exactly as the app does
// (camera pose from the calibration, distance from the depth map). The placed boxes are then
// projected into the LEFT camera, 6 cm away, and compared with what YOLO found there. They only
// agree if both the ray and the distance are right: with a wrong distance the boxes slide sideways.
import fs from 'node:fs'
import path from 'node:path'
import { Matrix4, Quaternion, Vector3 } from 'three'
import { framePoseFromViewer, makeCameraCalibration, pixelToWorld, worldToPixel } from '../src/passthrough/cameraModel.ts'
import { buildDepthGrid } from '../src/passthrough/depthGrid.ts'
import { DEFAULT_DEPTH, measureBoxes } from '../src/passthrough/placement.ts'

const dir = process.argv[2]
if (!dir) { console.error('usage: node scripts/check-placement.ts <captureDir>'); process.exit(2) }
const capture = JSON.parse(fs.readFileSync(path.join(dir, 'capture.json'), 'utf8'))
const detections = JSON.parse(fs.readFileSync(path.join(dir, 'detections.json'), 'utf8'))

const SOURCE = 'camera 2, facing back' // the camera the app uses
const OTHER = 'camera 1, facing back'
const SIZE = 640 // detection image size

const calibOf = (label: string) => {
  const s = capture.cameras.find((c: { label: string }) => c.label === label).settings
  return makeCameraCalibration(s.lensCalibration, s.lensRotation, s.lensTranslation, s.width, s.height)!
}
const source = calibOf(SOURCE)
const other = calibOf(OTHER)

type Box = { x1: number; y1: number; x2: number; y2: number }
type Det = { class: string; confidence: number; bbox: Box }
const centre = (b: Box) => [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2]
const out: unknown[] = []
const errors: number[] = []
const errorsDefault: number[] = []

capture.samples.forEach((sample: Record<string, never>, si: number) => {
  const src = detections[`${si}|${SOURCE}`]
  const oth = detections[`${si}|${OTHER}`]
  if (!src || !oth || !sample.viewer) return

  const vp = new Vector3()
  const vq = new Quaternion()
  new Matrix4().fromArray((sample.viewer as { matrix: number[] }).matrix).decompose(vp, vq, new Vector3())
  const pose = framePoseFromViewer(source, vp, vq, SIZE, SIZE)
  const otherPose = framePoseFromViewer(other, vp, vq, SIZE, SIZE)

  // The app reads the depth map of the eye on the camera's side.
  const side = source.translation.x >= 0 ? 'right' : 'left'
  const depths = sample.depth as Record<string, never>[]
  const dd = depths.find((d) => d.eye === side && d.rgb24) ?? depths.find((d) => d.rgb24)
  const grid = dd
    ? buildDepthGrid({
        pixels: new Uint8Array(Buffer.from(dd.rgb24 as string, 'base64')), bytesPerPixel: 3,
        width: dd.width, height: dd.height, depthNear: dd.depthNear,
        viewMatrix: dd.transformMatrix, projectionMatrix: dd.projectionMatrix,
      }, pose)
    : null

  const dets: Det[] = src.detections
  const measured = measureBoxes(dets.map((d) => d.bbox), src.image_size, { pose, depth: grid })!
  const px = { u: 0, v: 0, depth: 0 }
  const project = (b: Box, depth: number): Box => {
    const us: number[] = []
    const vs: number[] = []
    for (const [u, v] of [[b.x1, b.y1], [b.x2, b.y1], [b.x2, b.y2], [b.x1, b.y2]]) {
      worldToPixel(otherPose, pixelToWorld(pose, u * measured.sx, v * measured.sy, depth, new Vector3()), px)
      us.push(px.u); vs.push(px.v)
    }
    return { x1: Math.min(...us), y1: Math.min(...vs), x2: Math.max(...us), y2: Math.max(...vs) }
  }

  const rows = dets.map((det, i) => {
    const placed = project(det.bbox, measured.depths[i])
    const atDefault = project(det.bbox, DEFAULT_DEPTH)
    // nearest detection of the same class in the other camera
    const [cx, cy] = centre(placed)
    let match: Det | null = null
    let best = Infinity
    for (const o of oth.detections as Det[]) {
      if (o.class !== det.class) continue
      const [ox, oy] = centre(o.bbox)
      const e = Math.hypot(ox - cx, oy - cy)
      if (e < best) { best = e; match = o }
    }
    let line = `  ${det.class.padEnd(10)} ${(measured.depths[i]).toFixed(2)} m${measured.measured[i] ? '' : ' (stand-in)'}`
    if (match && best < 60) {
      const [ox, oy] = centre(match.bbox)
      const [dx, dy] = centre(atDefault)
      const eDefault = Math.hypot(ox - dx, oy - dy)
      errors.push(best); errorsDefault.push(eDefault)
      line += `   centre off by ${best.toFixed(1)} px in the other camera (${eDefault.toFixed(1)} px if placed at the default ${DEFAULT_DEPTH} m)`
    } else {
      line += '   (no matching detection in the other camera)'
    }
    console.log(line)
    return { class: det.class, depth: measured.depths[i], measured: measured.measured[i], placed, matched: match?.bbox ?? null }
  })
  console.log(`sample ${si}: ${rows.length} detections, depth grid ${grid ? Array.from(grid.data).filter((z) => z > 0).length + ' cells' : 'missing'}`)
  out.push({ sample: si, other: OTHER, size: SIZE, boxes: rows, otherDetections: oth.detections })
})

fs.writeFileSync(path.join(dir, 'placement.json'), JSON.stringify(out))
const median = (a: number[]) => [...a].sort((x, y) => x - y)[(a.length - 1) >> 1]
if (errors.length) {
  console.log(`\n${errors.length} matched objects: median centre error ${median(errors).toFixed(1)} px, worst ${Math.max(...errors).toFixed(1)} px ` +
    `(of ${SIZE}); at a fixed ${DEFAULT_DEPTH} m it would be median ${median(errorsDefault).toFixed(1)} px, worst ${Math.max(...errorsDefault).toFixed(1)} px`)
  console.log('For scale: YOLO itself places the same object a few pixels differently in the two images.')
}
