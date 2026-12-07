/**
 * Reads a WebXR depth map back to the CPU.
 *
 * On Quest only the GPU flavour of depth sensing is granted: the depth map is an opaque
 * texture array, one layer per eye. To get numbers out, one layer is drawn through a shader
 * that packs each value into three colour bytes, and the result is read with readPixels.
 *
 * This runs raw WebGL on three.js's context in the middle of its frame, so every piece of GL
 * state it touches is saved first and put back afterwards; three caches GL state and would
 * otherwise draw the scene with the wrong framebuffer or program.
 */

import type { DepthReadback } from './depthGrid.ts'

/** What Quest Browser returns from getDepthInformation; fields beyond the base spec are optional. */
interface DepthInfo {
  readonly texture: WebGLTexture
  readonly width: number
  readonly height: number
  readonly isValid?: boolean
  readonly textureType?: 'texture-2d' | 'texture-array'
  readonly imageIndex?: number
  readonly depthNear?: number
  readonly projectionMatrix?: Float32Array
  readonly transform?: XRRigidTransform
}

const VERTEX_SHADER = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`

/** Packs the depth value, as a 24-bit fraction, big-endian into r, g, b. */
const DEPTH_PACK_SHADER = `#version 300 es
precision highp float; precision highp int; precision highp sampler2DArray;
uniform sampler2DArray uTex; uniform int uLayer; out vec4 o;
void main() {
  float d = texelFetch(uTex, ivec3(ivec2(gl_FragCoord.xy), uLayer), 0).r;
  float v = clamp(d, 0.0, 1.0) * 16777215.0;
  float b0 = floor(v / 65536.0); float b1 = floor((v - b0 * 65536.0) / 256.0); float b2 = v - b0 * 65536.0 - b1 * 256.0;
  o = vec4(b0 / 255.0, b1 / 255.0, b2 / 255.0, 1.0);
}`

const CAPABILITIES = ['DEPTH_TEST', 'STENCIL_TEST', 'BLEND', 'SCISSOR_TEST', 'CULL_FACE'] as const

export class DepthReader {
  private readonly gl: WebGL2RenderingContext
  private program: WebGLProgram | null = null
  private uTex: WebGLUniformLocation | null = null
  private uLayer: WebGLUniformLocation | null = null
  private vao: WebGLVertexArrayObject | null = null
  private framebuffer: WebGLFramebuffer | null = null
  private target: WebGLTexture | null = null
  private targetWidth = 0
  private targetHeight = 0
  private pixels = new Uint8Array(0)
  private readonly viewMatrix = new Float32Array(16)
  private readonly projectionMatrix = new Float32Array(16)

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl
  }

  private compile(type: number, source: string): WebGLShader {
    const gl = this.gl
    const shader = gl.createShader(type)!
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error('depth shader: ' + gl.getShaderInfoLog(shader))
    }
    return shader
  }

  private ensureProgram() {
    if (this.program) return
    const gl = this.gl
    const program = gl.createProgram()!
    gl.attachShader(program, this.compile(gl.VERTEX_SHADER, VERTEX_SHADER))
    gl.attachShader(program, this.compile(gl.FRAGMENT_SHADER, DEPTH_PACK_SHADER))
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error('depth program: ' + gl.getProgramInfoLog(program))
    }
    this.program = program
    this.uTex = gl.getUniformLocation(program, 'uTex')
    this.uLayer = gl.getUniformLocation(program, 'uLayer')
    this.vao = gl.createVertexArray()
    this.framebuffer = gl.createFramebuffer()
  }

  /**
   * Read the depth map for `view`. Must be called inside an XR frame callback, with the frame's own view.
   * Returns null when there is no usable depth this frame. The returned buffers are reused by the next call.
   */
  read(binding: XRWebGLBinding, view: XRView, fallbackDepthNear: number): DepthReadback | null {
    const info = binding.getDepthInformation(view) as unknown as DepthInfo | null | undefined
    if (!info || !info.texture || info.isValid === false) return null
    // A plain 2D depth texture has not been seen on Quest and the shader does not handle it.
    if (info.textureType !== undefined && info.textureType !== 'texture-array') return null
    const w = info.width
    const h = info.height
    if (!(w > 0 && h > 0)) return null

    const gl = this.gl
    this.ensureProgram()

    // --- save everything touched below
    const prevDrawFb = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null
    const prevReadFb = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null
    const prevProgram = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null
    const prevVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null
    const prevPackBuffer = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING) as WebGLBuffer | null
    const prevActiveTexture = gl.getParameter(gl.ACTIVE_TEXTURE) as number
    const prevViewport = gl.getParameter(gl.VIEWPORT) as Int32Array
    const prevColorMask = gl.getParameter(gl.COLOR_WRITEMASK) as boolean[]
    const prevCaps = CAPABILITIES.map((c) => gl.isEnabled(gl[c]))
    gl.activeTexture(gl.TEXTURE0)
    const prevTexture2D = gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null
    const prevTextureArray = gl.getParameter(gl.TEXTURE_BINDING_2D_ARRAY) as WebGLTexture | null

    try {
      if (!this.target || this.targetWidth !== w || this.targetHeight !== h) {
        if (this.target) gl.deleteTexture(this.target)
        this.target = gl.createTexture()
        gl.bindTexture(gl.TEXTURE_2D, this.target)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
        this.targetWidth = w
        this.targetHeight = h
        this.pixels = new Uint8Array(w * h * 4)
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.target, 0)
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null

      gl.viewport(0, 0, w, h)
      for (const c of CAPABILITIES) gl.disable(gl[c])
      gl.colorMask(true, true, true, true)
      gl.useProgram(this.program)
      gl.bindVertexArray(this.vao)
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, info.texture)
      gl.uniform1i(this.uTex, 0)
      gl.uniform1i(this.uLayer, info.imageIndex ?? 0)
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, this.pixels)
    } finally {
      // --- put it all back
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, prevTextureArray)
      gl.bindTexture(gl.TEXTURE_2D, prevTexture2D)
      gl.activeTexture(prevActiveTexture)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, prevPackBuffer)
      gl.bindVertexArray(prevVao)
      gl.useProgram(prevProgram)
      gl.colorMask(prevColorMask[0], prevColorMask[1], prevColorMask[2], prevColorMask[3])
      CAPABILITIES.forEach((c, i) => (prevCaps[i] ? gl.enable(gl[c]) : gl.disable(gl[c])))
      gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3])
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prevDrawFb)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevReadFb)
    }

    // On Quest the depth map shares the view's pose and projection; prefer its own if it reports them.
    this.viewMatrix.set((info.transform ?? view.transform).matrix)
    this.projectionMatrix.set(info.projectionMatrix ?? view.projectionMatrix)
    return {
      pixels: this.pixels,
      bytesPerPixel: 4,
      width: w,
      height: h,
      depthNear: info.depthNear ?? fallbackDepthNear,
      viewMatrix: this.viewMatrix,
      projectionMatrix: this.projectionMatrix,
    }
  }

  dispose() {
    const gl = this.gl
    if (this.target) gl.deleteTexture(this.target)
    if (this.framebuffer) gl.deleteFramebuffer(this.framebuffer)
    if (this.vao) gl.deleteVertexArray(this.vao)
    if (this.program) gl.deleteProgram(this.program)
    this.target = this.framebuffer = this.vao = this.program = null
  }
}
