import { beforeEach, describe, expect, it } from 'vitest'
import { installCanvasDoubles, fakeCanvas } from './helpers/canvas'
import { buildReliefGeometry, computeRelief, type ReliefData, type ReliefOptions } from '~/utils/relief'
import type { Outline } from '~/utils/raster'
import type { TraceSource } from '~/utils/trace'

beforeEach(installCanvasDoubles)

const FULL = { x: 0, y: 0, w: 1, h: 1 }
const squareOutline = (w: number, h: number, x0: number, y0: number, x1: number, y1: number): Outline => ({
  polygons: [{ exterior: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], holes: [] }],
  width: w, height: h,
})
const opts = (over: Partial<ReliefOptions> = {}): ReliefOptions => ({
  resolution: 48, inflate: false, roundness: 0.6, detail: 0.35, source: 'luminance',
  invert: false, smooth: 0, contrast: 1, layers: 6, cutout: true, ...over,
})

describe('computeRelief cutout tonal range', () => {
  it('stretches the subject shading over the full height range instead of sharing it with the page', () => {
    const W = 48
    // Bright page around a dark subject whose own shading runs 40..160.
    const img = fakeCanvas(W, W, (x, y) => {
      if (x >= 16 && x <= 32 && y >= 16 && y <= 32) {
        const v = Math.round(40 + ((x - 16) / 16) * 120)
        return [v, v, v]
      }
      return [245, 245, 245]
    }) as unknown as TraceSource
    const outline = squareOutline(W, W, 16, 16, 33, 33)

    const cut = computeRelief(img, opts({ cutout: true }), FULL, outline)
    const noCut = computeRelief(img, opts({ cutout: false }), FULL, outline)
    const subjectRange = (d: ReliefData) => {
      const vals: number[] = []
      for (let y = 16; y <= 32; y++) for (let x = 16; x <= 32; x++) vals.push(d.heights[y * W + x]!)
      return Math.max(...vals) - Math.min(...vals)
    }
    // The cutout keeps the subject's own contrast; counting the page compresses it to a third.
    expect(subjectRange(cut)).toBeGreaterThan(0.9)
    expect(subjectRange(noCut)).toBeLessThan(0.5)
    // The page itself carries no height and is outside the mask: the model is the subject only.
    for (let i = 0; i < cut.heights.length; i++) if (!cut.mask![i]) expect(cut.heights[i]).toBe(0)
    for (let i = 0; i < cut.heights.length; i++) if (cut.mask![i]) expect(cut.heights[i]).toBeGreaterThan(0)
  })

  it('leaves the non-cutout relief covering the whole grid with no mask', () => {
    const W = 24
    const img = fakeCanvas(W, W, (x, y) => [40 + x * 4, 40 + x * 4, 40 + x * 4]) as unknown as TraceSource
    const d = computeRelief(img, opts({ resolution: W, cutout: false }), FULL, squareOutline(W, W, 4, 4, 20, 20))
    expect(d.mask).toBeNull()
    expect(d.bbox).toEqual({ minX: 0, minY: 0, maxX: W - 1, maxY: W - 1 })
  })

  it('builds the non-inflated cutout without point-only edge flakes or non-manifold wall seams', () => {
    const n = 16
    const img = fakeCanvas(n, n, () => [150, 150, 150]) as unknown as TraceSource
    let seed = 2024
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
    for (const trial of [1, 2, 3, 4, 5, 6, 7, 8]) {
      seed = 555 + trial * 91
      const mask = new Uint8Array(n * n)
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) mask[y * n + x] = rnd() > 0.45 ? 1 : 0
      mask[0] = 1
      const d = computeRelief(img, opts({ resolution: n, inflate: false }), FULL, pixelOutline(mask, n))
      const a = audit(d, 4)
      expect(a.openEdges, `trial ${trial} open edges`).toBe(0)
      expect(a.nonManifold, `trial ${trial} non-manifold seams`).toBe(0)
      expect(a.degenerate, `trial ${trial} degenerate triangles`).toBe(0)
    }
  })
})

/** Watertightness / orientation probe shared by the relief cases. */
function audit(d: ReliefData, baseMm = 0) {
  const geo = buildReliefGeometry(d, { widthMm: 40, baseMm, reliefMm: 10 })
  const pos = geo.getAttribute('position'), idx = geo.getIndex()!, nor = geo.getAttribute('normal')
  const N = d.width * d.height
  const key = (vi: number) => `${pos.getX(vi).toFixed(6)},${pos.getY(vi).toFixed(6)},${pos.getZ(vi).toFixed(6)}`
  const edges = new Map<string, number>()
  let degenerate = 0, inward = 0, flippedTop = 0, flippedBottom = 0
  for (let t = 0; t < idx.count / 3; t++) {
    const a = idx.getX(t * 3), b = idx.getX(t * 3 + 1), c = idx.getX(t * 3 + 2)
    const pa = [pos.getX(a), pos.getY(a), pos.getZ(a)], pb = [pos.getX(b), pos.getY(b), pos.getZ(b)], pc = [pos.getX(c), pos.getY(c), pos.getZ(c)]
    const ux = pb[0]! - pa[0]!, uy = pb[1]! - pa[1]!, uz = pb[2]! - pa[2]!
    const vx = pc[0]! - pa[0]!, vy = pc[1]! - pa[1]!, vz = pc[2]! - pa[2]!
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
    const l = Math.hypot(nx, ny, nz)
    if (l < 1e-9) { degenerate++; continue }
    const nnx = (nor.getX(a) + nor.getX(b) + nor.getX(c)) / 3
    const nny = (nor.getY(a) + nor.getY(b) + nor.getY(c)) / 3
    const nnz = (nor.getZ(a) + nor.getZ(b) + nor.getZ(c)) / 3
    if ((nx / l) * nnx + (ny / l) * nny + (nz / l) * nnz < 0) inward++
    if (a < N && b < N && c < N && nz <= 0) flippedTop++
    if (a >= N && b >= N && c >= N && a < 2 * N && b < 2 * N && c < 2 * N && nz >= 0) flippedBottom++
    for (const [e1, e2] of [[a, b], [b, c], [c, a]] as const) {
      const k1 = key(e1), k2 = key(e2)
      const u = k1 < k2 ? `${k1}|${k2}` : `${k2}|${k1}`
      edges.set(u, (edges.get(u) ?? 0) + 1)
    }
  }
  // A true hole is an edge a single face uses; a closed pinch (4 faces) is not an opening.
  let openEdges = 0, nonManifold = 0
  for (const count of edges.values()) {
    if (count === 1) openEdges++
    if (count >= 4) nonManifold++
  }
  let mirrorBad = 0
  for (let i = 0; i < N; i++) {
    if (!d.mask![i]) continue
    if (Math.abs(pos.getZ(i) + pos.getZ(N + i)) > 1e-9) mirrorBad++
    if (Math.abs(pos.getX(i) - pos.getX(N + i)) > 1e-9 || Math.abs(pos.getY(i) - pos.getY(N + i)) > 1e-9) mirrorBad++
  }
  return { triangles: idx.count / 3, degenerate, inward, flippedTop, flippedBottom, openEdges, nonManifold, mirrorBad }
}

/** A jagged mask as the tracer's pixel staircase would produce, rendered as unit-square polygons. */
function pixelOutline(mask: Uint8Array, n: number): Outline {
  const polygons: Outline['polygons'] = []
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    if (!mask[y * n + x]) continue
    polygons.push({ exterior: [[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1]], holes: [] })
  }
  return { polygons, width: n, height: n }
}

describe('inflate geometry', () => {
  it('mirrors front and back exactly through the mid-plane', () => {
    const n = 24
    const img = fakeCanvas(n, n, () => [150, 150, 150]) as unknown as TraceSource
    const d = computeRelief(img, opts({ resolution: n, inflate: true }), FULL, squareOutline(n, n, 4, 4, 20, 20))
    expect(d.mirror).toBe(true)
    expect(audit(d).mirrorBad).toBe(0)
  })

  it('builds a watertight, outward-facing solid with no non-manifold wall seams on jagged masks', () => {
    const n = 16
    const img = fakeCanvas(n, n, () => [150, 150, 150]) as unknown as TraceSource
    let seed = 2024
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
    for (const trial of [1, 2, 3, 4, 5]) {
      seed = 101 + trial * 73
      const mask = new Uint8Array(n * n)
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) mask[y * n + x] = rnd() > 0.45 ? 1 : 0
      mask[0] = 1
      const d = computeRelief(img, opts({ resolution: n, inflate: true, detail: 0.4 }), FULL, pixelOutline(mask, n))
      const a = audit(d)
      expect(a.openEdges, `trial ${trial} open edges`).toBe(0)
      expect(a.nonManifold, `trial ${trial} non-manifold seams`).toBe(0)
      expect(a.inward, `trial ${trial} inward normals`).toBe(0)
      expect(a.flippedTop, `trial ${trial} flipped top faces`).toBe(0)
      expect(a.flippedBottom, `trial ${trial} flipped bottom faces`).toBe(0)
      expect(a.degenerate, `trial ${trial} degenerate triangles`).toBe(0)
    }
  })

  it('closes the seam where two solid regions used to meet only at a corner', () => {
    const n = 14
    const img = fakeCanvas(n, n, () => [150, 150, 150]) as unknown as TraceSource
    const mask = new Uint8Array(n * n)
    for (let y = 1; y < 7; y++) for (let x = 1; x < 7; x++) mask[y * n + x] = 1
    for (let y = 7; y < 13; y++) for (let x = 7; x < 13; x++) mask[y * n + x] = 1
    const d = computeRelief(img, opts({ resolution: n, inflate: true }), FULL, pixelOutline(mask, n))
    const a = audit(d)
    expect(a.openEdges).toBe(0)
    expect(a.nonManifold).toBe(0)
    expect(a.mirrorBad).toBe(0)
  })

  it('is deterministic across repeated runs on the same jagged input', () => {
    const n = 16
    const img = fakeCanvas(n, n, (x, y) => [80 + ((x * 13 + y * 7) % 120), 60, 60]) as unknown as TraceSource
    let seed = 777
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
    const mask = new Uint8Array(n * n)
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) mask[y * n + x] = rnd() > 0.4 ? 1 : 0
    const outline = pixelOutline(mask, n)
    const a = computeRelief(img, opts({ resolution: n, inflate: true, detail: 0.5 }), FULL, outline)
    const b = computeRelief(img, opts({ resolution: n, inflate: true, detail: 0.5 }), FULL, outline)
    expect(Array.from(a.heights)).toEqual(Array.from(b.heights))
    expect(Array.from(a.mask!)).toEqual(Array.from(b.mask!))
  })
})
