/**
 * A minimal, dependency-free 2D canvas for the Node test environment. The repo's raster code
 * only needs a handful of operations — flat fills, Path2D-style polygon fills (even-odd so
 * counters are holes), `drawImage` with nearest/box sampling and `getImageData`/`putImageData`
 * with the two composite modes the print texture uses. Real browsers and the trace worker keep
 * their native canvas; this double exists so pixel-level unit tests run under `vitest` (node).
 */

export class FakeImageData {
  readonly width: number
  readonly height: number
  readonly data: Uint8ClampedArray
  constructor(width: number, height: number, data?: Uint8ClampedArray) {
    this.width = width
    this.height = height
    this.data = data ?? new Uint8ClampedArray(width * height * 4)
  }
}

type Seg = { x: number; y: number }[]

/** Even-odd point-in-polygon over a closed ring, tested against pixel centres like a scanline. */
function pointInRing(x: number, y: number, ring: Seg): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]!, b = ring[j]!
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside
  }
  return inside
}

export class FakeContext2D {
  imageSmoothingEnabled = true
  imageSmoothingQuality: ImageSmoothingQuality = 'low'
  globalCompositeOperation: GlobalCompositeOperation = 'source-over'
  fillStyle: string | CanvasGradient | CanvasPattern = '#000'
  willReadFrequently = false
  private subpaths: Seg[] = []
  private path: Seg = []
  constructor(public readonly canvas: FakeCanvas) {}

  beginPath(): void { this.subpaths = []; this.path = [] }
  moveTo(x: number, y: number): void {
    if (this.path.length) this.subpaths.push(this.path)
    this.path = [{ x, y }]
  }
  lineTo(x: number, y: number): void { this.path.push({ x, y }) }
  closePath(): void {
    if (this.path.length) { this.subpaths.push(this.path); this.path = [] }
  }

  /** Fill the current path. Supports subpaths (even-odd only) and solid rgb/hex fills. */
  fill(rule?: CanvasFillRule): void {
    const rings = [...this.subpaths]
    if (this.path.length >= 3) rings.push(this.path)
    const out = this.canvas.data
    const { width: w, height: h } = this.canvas
    const [r, g, b, a] = parseColor(this.fillStyle)
    const evenOdd = rule !== 'nonzero'
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let crossings = 0
        for (const ring of rings) if (pointInRing(x + 0.5, y + 0.5, ring)) crossings++
        const covered = evenOdd ? crossings % 2 === 1 : crossings > 0
        if (!covered) continue
        const p = (y * w + x) * 4
        blend(out, p, r, g, b, a, this.globalCompositeOperation)
      }
    }
  }

  fillRect(x: number, y: number, rw: number, rh: number): void {
    const [r, g, b, a] = parseColor(this.fillStyle)
    const { width: w, height: h, data } = this.canvas
    const x0 = Math.max(0, Math.ceil(x)), y0 = Math.max(0, Math.ceil(y))
    const x1 = Math.min(w, x + rw), y1 = Math.min(h, y + rh)
    for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) {
      blend(data, (yy * w + xx) * 4, r, g, b, a, this.globalCompositeOperation)
    }
  }

  getImageData(sx: number, sy: number, sw: number, sh: number): FakeImageData {
    const { width: w, data } = this.canvas
    const out = new Uint8ClampedArray(sw * sh * 4)
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      const sp = ((sy + y) * w + (sx + x)) * 4, dp = (y * sw + x) * 4
      out[dp] = data[sp]!; out[dp + 1] = data[sp + 1]!; out[dp + 2] = data[sp + 2]!; out[dp + 3] = data[sp + 3]!
    }
    return new FakeImageData(sw, sh, out)
  }

  putImageData(img: FakeImageData, dx: number, dy: number): void {
    const { width: w, data } = this.canvas
    for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
      const tx = dx + x, ty = dy + y
      if (tx < 0 || ty < 0 || tx >= w || ty >= this.canvas.height) continue
      const sp = (y * img.width + x) * 4, dp = (ty * w + tx) * 4
      data[dp] = img.data[sp]!; data[dp + 1] = img.data[sp + 1]!
      data[dp + 2] = img.data[sp + 2]!; data[dp + 3] = img.data[sp + 3]!
    }
  }

  /** Box-sampled draw; the production code draws whole-canvas blits, never partial source rects. */
  drawImage(src: FakeCanvas, dx: number, dy: number): void
  drawImage(src: FakeCanvas, sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number): void
  drawImage(src: FakeCanvas, ...args: number[]): void {
    let sx = 0, sy = 0, sw = src.width, sh = src.height, dx: number, dy: number, dw: number, dh: number
    if (args.length === 2) { dx = args[0]!; dy = args[1]!; dw = src.width; dh = src.height }
    else { [sx, sy, sw, sh, dx, dy, dw, dh] = args as [number, number, number, number, number, number, number, number] }
    const dst = this.canvas.data, { width: w, height: h } = this.canvas
    for (let y = 0; y < dh; y++) {
      const ty = Math.round(dy + y)
      if (ty < 0 || ty >= h) continue
      const srcY = Math.min(sh - 1, Math.max(0, Math.floor(((y + 0.5) / dh) * sh + sy)))
      for (let x = 0; x < dw; x++) {
        const tx = Math.round(dx + x)
        if (tx < 0 || tx >= w) continue
        const srcX = Math.min(sw - 1, Math.max(0, Math.floor(((x + 0.5) / dw) * sw + sx)))
        const sp = (srcY * src.width + srcX) * 4, dp = (ty * w + tx) * 4
        const sr = src.data[sp]!, sg = src.data[sp + 1]!, sb = src.data[sp + 2]!, sa = src.data[sp + 3]!
        blend(dst, dp, sr, sg, sb, sa / 255, this.globalCompositeOperation)
      }
    }
  }

  // The production code never calls these on the raster paths; stubs keep the double honest.
  save(): void {}
  restore(): void {}
  translate(): void {}
  scale(): void {}
  rotate(): void {}
  transform(): void {}
  setTransform(): void {}
  resetTransform(): void {}
  rect(x: number, y: number, rw: number, rh: number): void {
    this.moveTo(x, y)
    this.lineTo(x + rw, y); this.lineTo(x + rw, y + rh); this.lineTo(x, y + rh)
    this.closePath()
  }
  arc(): void {}
  createImageData(w: number, h: number): FakeImageData { return new FakeImageData(w, h) }
  createLinearGradient(): CanvasGradient { return { addColorStop() {} } }
}

/** A moveTo starts a new subpath; fill reads them all. */

function blend(dst: Uint8ClampedArray, p: number, r: number, g: number, b: number, alpha: number, op: GlobalCompositeOperation): void {
  if (op === 'destination-over') {
    // Stamp under: the new colour shows only through transparent destination.
    const da = dst[p + 3]! / 255
    const w0 = 1 - da
    if (w0 <= 0) return
    dst[p] = Math.round(dst[p]! * da + r * alpha * w0)
    dst[p + 1] = Math.round(dst[p + 1]! * da + g * alpha * w0)
    dst[p + 2] = Math.round(dst[p + 2]! * da + b * alpha * w0)
    dst[p + 3] = Math.round((da + alpha * w0) * 255)
    return
  }
  // source-over
  const da = dst[p + 3]! / 255
  const outA = alpha + da * (1 - alpha)
  if (outA <= 0) return
  dst[p] = Math.round((r * alpha + dst[p]! * da * (1 - alpha)) / outA)
  dst[p + 1] = Math.round((g * alpha + dst[p + 1]! * da * (1 - alpha)) / outA)
  dst[p + 2] = Math.round((b * alpha + dst[p + 2]! * da * (1 - alpha)) / outA)
  dst[p + 3] = Math.round(outA * 255)
}

function parseColor(style: string | CanvasGradient | CanvasPattern): [number, number, number, number] {
  if (typeof style !== 'string') return [128, 128, 128, 1]
  let m = style.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i)
  if (m) return [parseInt(m[1]!, 16), parseInt(m[2]!, 16), parseInt(m[3]!, 16), 1]
  m = style.match(/^rgba?\(([^)]+)\)$/)
  if (m) {
    const parts = m[1]!.split(',').map(s => parseFloat(s.trim()))
    return [parts[0]!, parts[1]!, parts[2]!, parts[3] === undefined ? 1 : parts[3]]
  }
  return [128, 128, 128, 1]
}

export class FakeCanvas {
  private _width: number
  private _height: number
  data: Uint8ClampedArray
  constructor(width: number, height: number) {
    this._width = width
    this._height = height
    this.data = new Uint8ClampedArray(width * height * 4)
  }
  get width(): number { return this._width }
  set width(v: number) { if (v !== this._width) { this._width = v; this.data = new Uint8ClampedArray(v * this._height * 4) } }
  get height(): number { return this._height }
  set height(v: number) { if (v !== this._height) { this._height = v; this.data = new Uint8ClampedArray(this._width * v * 4) } }
  private ctx: FakeContext2D | null = null
  getContext(): FakeContext2D {
    // domCanvas sets width/height after construction; reuse the context but never its path.
    if (!this.ctx) this.ctx = new FakeContext2D(this)
    return this.ctx
  }
}

/** Install the canvas globals the raster modules look for in Node; returns an uninstall hook. */
export function installCanvasDoubles(): () => void {
  const g = globalThis as Record<string, unknown>
  const prevDocument = g.document
  const prevImageData = g.ImageData
  g.document = { createElement: (tag: string) => (tag === 'canvas' ? new FakeCanvas(300, 150) : {}) }
  g.ImageData = FakeImageData
  return () => {
    if (prevDocument === undefined) delete g.document; else g.document = prevDocument
    if (prevImageData === undefined) delete g.ImageData; else g.ImageData = prevImageData
  }
}

/** A canvas pre-filled with a per-pixel colour function (opaque unless alpha is given). */
export function fakeCanvas(w: number, h: number, fn: (x: number, y: number) => [number, number, number, number?]): FakeCanvas {
  const c = new FakeCanvas(w, h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [r, g, b, a = 255] = fn(x, y)
    const p = (y * w + x) * 4
    c.data[p] = r; c.data[p + 1] = g; c.data[p + 2] = b; c.data[p + 3] = a
  }
  return c
}
