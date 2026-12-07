/**
 * Short history of viewer poses, so that a camera frame can be paired with where the head was
 * when the frame was exposed rather than where it is when the frame is read.
 *
 * Times are performance.now() values taken in the XR frame callback.
 */

import { Quaternion, Vector3 } from 'three'

const _qa = new Quaternion()
const _qb = new Quaternion()

export class PoseHistory {
  private readonly capacity: number
  private readonly times: Float64Array
  private readonly values: Float64Array // 7 per entry: position xyz, quaternion xyzw
  private head = 0 // index the next entry is written to
  private count = 0

  /** 120 entries is about 1.3 s at 90 Hz. */
  constructor(capacity = 120) {
    this.capacity = capacity
    this.times = new Float64Array(capacity)
    this.values = new Float64Array(capacity * 7)
  }

  get length() {
    return this.count
  }

  clear() {
    this.head = 0
    this.count = 0
  }

  push(time: number, position: { x: number; y: number; z: number }, q: { x: number; y: number; z: number; w: number }) {
    const o = this.head * 7
    this.times[this.head] = time
    this.values[o] = position.x
    this.values[o + 1] = position.y
    this.values[o + 2] = position.z
    this.values[o + 3] = q.x
    this.values[o + 4] = q.y
    this.values[o + 5] = q.z
    this.values[o + 6] = q.w
    this.head = (this.head + 1) % this.capacity
    if (this.count < this.capacity) this.count++
  }

  /** Index in the ring of the i-th oldest entry. */
  private at(i: number) {
    return (this.head - this.count + i + this.capacity) % this.capacity
  }

  /**
   * Pose at `time`, interpolated between the two nearest entries and clamped to the ends of the history.
   * Returns false if there is no history yet.
   */
  sample(time: number, outPosition: Vector3, outQuaternion: Quaternion): boolean {
    if (this.count === 0) return false
    // Find the first entry at or after `time`, scanning back from the newest (lookups are recent).
    let hi = this.count - 1
    while (hi > 0 && this.times[this.at(hi - 1)] >= time) hi--
    const b = this.at(hi)
    if (hi === 0 || this.times[b] <= time) {
      // Before the oldest entry, or after the newest: clamp.
      const o = b * 7
      outPosition.set(this.values[o], this.values[o + 1], this.values[o + 2])
      outQuaternion.set(this.values[o + 3], this.values[o + 4], this.values[o + 5], this.values[o + 6])
      return true
    }
    const a = this.at(hi - 1)
    const span = this.times[b] - this.times[a]
    const k = span > 0 ? (time - this.times[a]) / span : 0
    const oa = a * 7
    const ob = b * 7
    outPosition.set(
      this.values[oa] + (this.values[ob] - this.values[oa]) * k,
      this.values[oa + 1] + (this.values[ob + 1] - this.values[oa + 1]) * k,
      this.values[oa + 2] + (this.values[ob + 2] - this.values[oa + 2]) * k,
    )
    _qa.set(this.values[oa + 3], this.values[oa + 4], this.values[oa + 5], this.values[oa + 6])
    _qb.set(this.values[ob + 3], this.values[ob + 4], this.values[ob + 5], this.values[ob + 6])
    outQuaternion.slerpQuaternions(_qa, _qb, k)
    return true
  }
}
