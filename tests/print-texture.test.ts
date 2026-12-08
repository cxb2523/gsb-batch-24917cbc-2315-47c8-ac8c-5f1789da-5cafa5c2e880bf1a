import { beforeEach, describe, expect, it } from 'vitest'
import { installCanvasDoubles, fakeCanvas, FakeCanvas } from './helpers/canvas'
import { buildPrintTexture } from '~/utils/printTexture'
import type { TraceResult } from '~/utils/trace'

beforeEach(installCanvasDoubles)

function squareTrace(w: number, h: number, x0: number, y0: number, x1: number, y1: number): TraceResult {
  return {
    polygons: [{ exterior: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], holes: [] }],
    hasTile: false, width: w, height: h,
    bbox: { minX: x0, minY: y0, maxX: x1, maxY: y1 },
    resolvedMode: 'color', threshold: 0.5, background: [255, 255, 255], coverage: 0.5,
    crop: { x: 0, y: 0, w: 1, h: 1 }, strokeWidth: 10, vertexCount: 4, palette: 2,
  }
}

const rgba = (c: FakeCanvas, x: number, y: number) => {
  const p = (y * c.width + x) * 4
  return [c.data[p]!, c.data[p + 1]!, c.data[p + 2]!, c.data[p + 3]!]
}
const redish = (v: number[]) => v[0]! > 150 && v[1]! < 90 && v[2]! < 90 && v[3] === 255
const blueish = (v: number[]) => v[2]! > 150 && v[0]! < 90 && v[3] === 255

describe('buildPrintTexture silhouette padding', () => {
  it('pads the ring just outside the outline with the subject colour, not the page', () => {
    const w = 40
    const src = fakeCanvas(w, w, (x, y) =>
      x >= 12 && x <= 27 && y >= 12 && y <= 27 ? [220, 30, 30] : [255, 255, 255])
    const out = buildPrintTexture(src as unknown as HTMLImageElement, squareTrace(w, w, 12, 12, 28, 28)) as unknown as FakeCanvas
    // The whole texture is opaque (no transparent seam) and carries no page white anywhere.
    for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) expect(rgba(out, x, y)[3]).toBe(255)
    // A pixel a couple of steps outside the traced edge must already be interior colour.
    expect(redish(rgba(out, 10, 20))).toBe(true)
    expect(redish(rgba(out, 20, 10))).toBe(true)
  })

  it('keeps the subject colour when the subject is cropped against every canvas border', () => {
    const w = 40
    const src = fakeCanvas(w, w, (x, y) => (x >= 4 && y >= 4 ? [220, 30, 30] : [255, 255, 255]))
    const out = buildPrintTexture(src as unknown as HTMLImageElement, squareTrace(w, w, 4, 4, w, w)) as unknown as FakeCanvas
    // The L-shaped page strip along the left and top edges must be filled with subject red,
    // including the very corner — the case the radius-limited ring stamping left white.
    for (let y = 0; y < w; y++) for (let x = 0; x < 4; x++) expect(redish(rgba(out, x, y))).toBe(true)
    for (let y = 0; y < 4; y++) for (let x = 0; x < w; x++) expect(redish(rgba(out, x, y))).toBe(true)
    expect(redish(rgba(out, 0, 0))).toBe(true)
    expect(redish(rgba(out, w - 1, w - 1))).toBe(true)
  })

  it('never bleeds a busy, non-uniform background into the padded ring', () => {
    const w = 40
    const src = fakeCanvas(w, w, (x, y) => {
      if (x >= 14 && x <= 26 && y >= 14 && y <= 26) return [30, 90, 220]
      return [(x * 7) % 256, (y * 11) % 256, ((x + y) * 13) % 256]
    })
    const out = buildPrintTexture(src as unknown as HTMLImageElement, squareTrace(w, w, 14, 14, 27, 27)) as unknown as FakeCanvas
    // Points just outside the outline inherit the blue subject, never a background neighbour.
    expect(blueish(rgba(out, 12, 20))).toBe(true)
    expect(blueish(rgba(out, 20, 12))).toBe(true)
    // Every outside pixel is opaque (a white/transparent fringe would read alpha 0 or 255-white).
    for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) expect(rgba(out, x, y)[3]).toBe(255)
  })

  it('extends each outside pixel with its nearest subject colour instead of a flat average fill', () => {
    const w = 120
    const x0 = 45, x1 = 75, y0 = 45, y1 = 75
    // A red half and a blue half inside the silhouette, a wide white margin around it.
    const src = fakeCanvas(w, w, (x, y) => {
      if (x >= x0 && x <= x1 && y >= y0 && y <= y1) return x < 60 ? [220, 30, 30] : [30, 90, 220]
      return [255, 255, 255]
    })
    const trace = squareTrace(w, w, x0, y0, x1 + 1, y1 + 1)
    const out = buildPrintTexture(src as unknown as HTMLImageElement, trace) as unknown as FakeCanvas
    // Points far outside the outline — beyond the reach of any fixed-radius ring stamp — must
    // still carry the nearest subject colour. A flat average would blend red and blue into purple.
    const farLeft = rgba(out, 5, 60), farRight = rgba(out, w - 6, 60)
    expect(redish(farLeft)).toBe(true)
    expect(blueish(farRight)).toBe(true)
  })

  it('produces identical output on repeated runs', () => {
    const w = 32
    const src = fakeCanvas(w, w, (x, y) => (x >= 10 && x <= 22 && y >= 10 && y <= 22 ? [200, 40, 40] : [250, 250, 250]))
    const trace = squareTrace(w, w, 10, 10, 23, 23)
    const a = buildPrintTexture(src as unknown as HTMLImageElement, trace) as unknown as FakeCanvas
    const b = buildPrintTexture(src as unknown as HTMLImageElement, trace) as unknown as FakeCanvas
    expect(Array.from(a.data)).toEqual(Array.from(b.data))
  })
})
