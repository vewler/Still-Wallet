/**
 * Draws the homepage phone and laptop as real 3D models that turn toward the mouse (scripts/devices.py makes the files).
 * The body is a WebGL canvas. The screen stays HTML: every frame it gets the matrix that puts it on the model's display, so its text stays sharp.
 * Without WebGL and on touch none of this loads and the still picture stays.
 */
export type DeviceName = 'phone' | 'laptop'
type Point = readonly [number, number, number]
type Model = {
  /** Biggest coordinate in the file, in cm. */
  size: number
  /** Camera distance in cm. */
  distance: number
  /** What the picture shows from left to right at the point the device turns around, in cm. */
  frame: number
  /** Top left, top right and bottom left corner of the display. */
  screen: readonly [Point, Point, Point]
  /** Size of the screen's HTML in px. */
  html: readonly [number, number]
  /** How far the light in the files goes, in degrees sideways and up or down. */
  light: readonly [number, number]
  /** How much of that it turns. The laptop turns fewer degrees than the phone: it's deep, so the same turn looks far bigger on it. */
  turn: number
}

const models: Record<DeviceName, Model> = {
  phone: { size: 7.4807, distance: 75, frame: 7.579, screen: [[-3.3462, 7.2512, 0], [3.3462, 7.2512, 0], [-3.3462, -7.2512, 0]], html: [390, 845.1], light: [16.1, 9.2], turn: .95 },
  laptop: {
    size: 20.1015, distance: 225, frame: 41.8, html: [1280, 832], light: [14, 8], turn: .619,
    screen: [[-6.1945, 17.1219, -14.4033], [19.3756, 12.6955, -1.5481], [-8.3325, -1.4569, -16.5479]],
  },
}
/** Extra canvas on every side, as a part of the width, so a turned device is never cut off. */
const margin = .1

const bodyVertex = `#version 300 es
in vec3 position; in vec2 spot; uniform mat3 turn; uniform vec3 view; uniform float size; centroid out vec2 uv;
void main() {
  vec3 p = turn * (position * size); float w = 1. - p.z / view.z;
  uv = spot; gl_Position = vec4(p.xy * view.xy, 3.154 * w - 2.908, w);
}`
const bodyFragment = `#version 300 es
precision highp float; uniform sampler2D skin, light; uniform vec4 lean; centroid in vec2 uv; out vec4 color;
vec3 linear(vec3 c) { return mix(c / 12.92, pow((c + .055) / 1.055, vec3(2.4)), step(.04045, c)); }
vec3 change(vec2 cell) { return texture(light, (clamp(uv, .002, .998) + cell) * .5).rgb - 128. / 255.; }
void main() {
  vec3 c = texture(skin, uv).rgb;
  c += 2. * (lean.x * change(vec2(0, 0)) + lean.y * change(vec2(1, 0)) + lean.z * change(vec2(0, 1)) + lean.w * change(vec2(1, 1)));
  color = vec4(linear(clamp(c, 0., 1.)), 1);
}`
/** Shrinks the bigger drawing to the canvas. Every pixel is a soft average of the ones around it, mixed as light, so thin bright edges stay even lines. */
const shrinkVertex = `#version 300 es
void main() { gl_Position = vec4(gl_VertexID == 1 ? 3 : -1, gl_VertexID == 2 ? 3 : -1, 0, 1); }`
const shrinkFragment = `#version 300 es
precision highp float; uniform sampler2D drawing; uniform vec2 ratio; out vec4 color;
void main() {
  vec2 at = gl_FragCoord.xy * ratio; vec4 sum = vec4(0); float all = 0.;
  for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) {
    vec2 spot = floor(at) + vec2(x, y), far = max(.85 - abs(spot + .5 - at) / ratio, 0.); float part = far.x * far.y;
    sum += texelFetch(drawing, ivec2(spot), 0) * part; all += part;
  }
  sum /= all;
  vec3 c = mix(sum.rgb * 12.92, 1.055 * pow(sum.rgb, vec3(1. / 2.4)) - .055, step(.0031308, sum.rgb));
  color = vec4(c, max(sum.a, max(c.r, max(c.g, c.b))));
}`
async function readModel(name: DeviceName) {
  const response = await fetch(`/brand/${name}-model.gz`)
  if (!response.ok) throw new Error('Model unavailable')
  let data = await response.arrayBuffer()
  const head = new Uint8Array(data, 0, 2)
  // Some servers already unpack .gz files on the way
  if (head[0] === 0x1f && head[1] === 0x8b) data = await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
  const [corners, count] = new Uint32Array(data, 0, 2)
  const steps = new Uint16Array(data, 8)
  // Saved column by column, each number as the step from the one before
  const points = new Uint16Array(corners * 5)
  for (let column = 0, at = 0; column < 5; column++) for (let row = 0, value = 0; row < corners; row++) points[row * 5 + column] = value = value + steps[at++] & 0xffff
  const triangles = new Uint16Array(count)
  for (let index = 0, value = 0; index < count; index++) triangles[index] = value = value + steps[corners * 5 + index] & 0xffff
  return { points, triangles }
}

async function readImage(path: string) {
  const response = await fetch(path)
  if (!response.ok) throw new Error('Image unavailable')
  return createImageBitmap(await response.blob(), { premultiplyAlpha: 'premultiply', colorSpaceConversion: 'none' })
}

/** Loads the model into `host` and keeps it turned toward the mouse. Returns what takes it out again. */
export async function showDevice(name: DeviceName, host: HTMLElement, screen: HTMLElement, signal: AbortSignal) {
  const model = models[name]
  const [mesh, skin, light] = await Promise.all([readModel(name), readImage(`/brand/${name}-skin.webp`), readImage(`/brand/${name}-light.webp`)])
  if (signal.aborted) return

  const canvas = document.createElement('canvas')
  const gl = canvas.getContext('webgl2', { antialias: false, depth: false, alpha: true, premultipliedAlpha: true })
  if (!gl) return
  const program = (vertex: string, fragment: string) => {
    const result = gl.createProgram()
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl.createShader(type)!
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      gl.attachShader(result, shader)
    }
    gl.bindAttribLocation(result, 0, 'position')
    gl.bindAttribLocation(result, 1, 'spot')
    gl.linkProgram(result)
    if (!gl.getProgramParameter(result, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(result) || 'Shader failed')
    return { use: () => gl.useProgram(result), at: (uniform: string) => gl.getUniformLocation(result, uniform) }
  }
  const sharper = gl.getExtension('EXT_texture_filter_anisotropic')
  const texture = (unit: number, image: ImageBitmap) => {
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture())
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image)
    gl.generateMipmap(gl.TEXTURE_2D)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    if (sharper) gl.texParameterf(gl.TEXTURE_2D, sharper.TEXTURE_MAX_ANISOTROPY_EXT, 8)
    image.close()
  }
  const buffer = (target: number, data: AllowSharedBufferSource) => { gl.bindBuffer(target, gl.createBuffer()); gl.bufferData(target, data, gl.STATIC_DRAW) }

  const body = program(bodyVertex, bodyFragment)
  const bodyShape = gl.createVertexArray()
  gl.bindVertexArray(bodyShape)
  buffer(gl.ARRAY_BUFFER, mesh.points)
  buffer(gl.ELEMENT_ARRAY_BUFFER, mesh.triangles)
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 3, gl.SHORT, true, 10, 0)
  gl.enableVertexAttribArray(1)
  gl.vertexAttribPointer(1, 2, gl.UNSIGNED_SHORT, true, 10, 6)
  texture(0, skin)
  texture(1, light)
  body.use()
  gl.uniform1i(body.at('light'), 1)
  gl.uniform1f(body.at('size'), model.size)
  const bodyAt = { turn: body.at('turn'), view: body.at('view'), lean: body.at('lean') }

  const shrink = program(shrinkVertex, shrinkFragment)
  shrink.use()
  gl.uniform1i(shrink.at('drawing'), 2)
  const ratioAt = shrink.at('ratio')
  const [drawn, smooth] = [gl.createFramebuffer(), gl.createFramebuffer()]
  const [colors, depths] = [gl.createRenderbuffer(), gl.createRenderbuffer()]
  const samples = Math.min(4, gl.getParameter(gl.MAX_SAMPLES) as number)
  let drawing: WebGLTexture | null = null
  const big = { width: 0, height: 0 }
  /** Room to draw in, bigger than the canvas. */
  const makeRoom = (wide: number, high: number) => {
    if (big.width === wide && big.height === high) return
    Object.assign(big, { width: wide, height: high })
    gl.bindFramebuffer(gl.FRAMEBUFFER, drawn)
    gl.bindRenderbuffer(gl.RENDERBUFFER, colors)
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.SRGB8_ALPHA8, wide, high)
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, colors)
    gl.bindRenderbuffer(gl.RENDERBUFFER, depths)
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.DEPTH_COMPONENT24, wide, high)
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depths)
    gl.deleteTexture(drawing)
    drawing = gl.createTexture()
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, drawing)
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.SRGB8_ALPHA8, wide, high)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.bindFramebuffer(gl.FRAMEBUFFER, smooth)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, drawing, 0)
  }

  let width = 0, height = 0, wide = 0, high = 0, visible = true, frame = 0, last = 0
  const now = { x: 0, y: 0 }, goal = { x: 0, y: 0 }

  const draw = () => {
    const x = now.x * model.turn, y = now.y * model.turn
    const yaw = x * model.light[0] * Math.PI / 180, pitch = y * model.light[1] * Math.PI / 180
    const [sy, cy, sx, cx] = [Math.sin(yaw), Math.cos(yaw), Math.sin(pitch), Math.cos(pitch)]
    // Turn sideways, then up or down
    const turn = [cy, -sx * sy, -cx * sy, 0, cx, -sx, sy, sx * cy, cx * cy]
    const view = [2 * width / (model.frame * wide), 2 * width / (model.frame * high), model.distance] as const
    gl.bindFramebuffer(gl.FRAMEBUFFER, drawn)
    gl.viewport(0, 0, big.width, big.height)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    gl.enable(gl.DEPTH_TEST)
    body.use()
    gl.uniformMatrix3fv(bodyAt.turn, false, turn)
    gl.uniform3f(bodyAt.view, ...view)
    gl.uniform4f(bodyAt.lean, Math.max(x, 0), Math.max(-x, 0), Math.max(y, 0), Math.max(-y, 0))
    gl.bindVertexArray(bodyShape)
    gl.drawElements(gl.TRIANGLES, mesh.triangles.length, gl.UNSIGNED_SHORT, 0)
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, drawn)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, smooth)
    gl.blitFramebuffer(0, 0, big.width, big.height, 0, 0, big.width, big.height, gl.COLOR_BUFFER_BIT, gl.NEAREST)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, canvas.width, canvas.height)
    gl.disable(gl.DEPTH_TEST)
    shrink.use()
    gl.uniform2f(ratioAt, big.width / canvas.width, big.height / canvas.height)
    gl.drawArrays(gl.TRIANGLES, 0, 3)

    // The same turn and camera for the HTML screen: where its corner and one px right and down of it land on the page
    const spin = (p: Point) => [turn[0] * p[0] + turn[3] * p[1] + turn[6] * p[2], turn[1] * p[0] + turn[4] * p[1] + turn[7] * p[2], turn[2] * p[0] + turn[5] * p[1] + turn[8] * p[2]]
    const [corner, right, below] = model.screen.map(spin), scale = width / model.frame
    const column = (p: number[], end: number) => { const w = end - p[2] / model.distance; return [p[0] * scale + w * width / 2, w * height / 2 - p[1] * scale, w] }
    const across = column(right.map((value, index) => (value - corner[index]) / model.html[0]), 0)
    const down = column(below.map((value, index) => (value - corner[index]) / model.html[1]), 0)
    const start = column(corner, 1)
    const n = (value: number) => (value / start[2]).toFixed(9)
    screen.style.transform = `matrix3d(${n(across[0])}, ${n(across[1])}, 0, ${n(across[2])}, ${n(down[0])}, ${n(down[1])}, 0, ${n(down[2])}, 0, 0, 1, 0, ${n(start[0])}, ${n(start[1])}, 0, 1) scale(calc(1 / var(--z))) translate(-2px, -2px)`
  }
  const step = (time: number) => {
    const ease = 1 - Math.exp(-Math.min(time - last, 50) / 120)
    last = time
    now.x += (goal.x - now.x) * ease
    now.y += (goal.y - now.y) * ease
    const moving = Math.abs(goal.x - now.x) + Math.abs(goal.y - now.y) > .0005
    if (!moving) Object.assign(now, goal)
    draw()
    frame = moving && visible ? requestAnimationFrame(step) : 0
  }
  const wake = () => { if (!frame && visible) { last = performance.now(); frame = requestAnimationFrame(step) } }

  const fit = () => {
    width = host.clientWidth
    height = host.clientHeight
    if (!width || !height) return
    // One canvas pixel for one pixel of the display, so nothing gets resized again on the way. Drawn up to twice as big first, at most 6 million pixels.
    const room = 1 + 2 * margin, most = Math.sqrt(6e6 / (width * room * (height + 2 * margin * width)))
    const density = Math.min(devicePixelRatio, 3, most), more = Math.min(2, most / density)
    canvas.width = Math.round(width * room * density)
    canvas.height = Math.round((height + 2 * margin * width) * density)
    makeRoom(Math.round(canvas.width * more), Math.round(canvas.height * more))
    wide = canvas.width / density
    high = canvas.height / density
    canvas.style.cssText = `left: ${(width - wide) / 2}px; top: ${(height - high) / 2}px; width: ${wide}px; height: ${high}px`
    draw()
  }
  const move = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse') return
    goal.x = event.clientX / innerWidth * 2 - 1
    goal.y = 1 - event.clientY / innerHeight * 2
    wake()
  }
  const sizes = new ResizeObserver(fit)
  const sight = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; wake() }, { rootMargin: '100px' })
  const remove = () => {
    cancelAnimationFrame(frame)
    removeEventListener('pointermove', move)
    sizes.disconnect()
    sight.disconnect()
    canvas.remove()
    delete host.dataset.live
    screen.style.transform = ''
  }
  fit()
  screen.before(canvas)
  // Not a class: React writes those again when the picture under it finishes loading
  host.dataset.live = ''
  sizes.observe(host)
  sight.observe(host)
  addEventListener('pointermove', move, { passive: true })
  canvas.addEventListener('webglcontextlost', remove)
  signal.addEventListener('abort', () => { remove(); gl.getExtension('WEBGL_lose_context')?.loseContext() })
}
