import { describe, expect, it } from 'vitest'
import { distanceToEdge, gaussianBlur, pathPolygons, solidCellMask, srgbToLinear } from '~/utils/raster'

describe('raster primitives', () => {
  it('srgbToLinear maps the ends to themselves and darkens the middle', () => {
    expect(srgbToLinear(0)).toBe(0)
    expect(srgbToLinear(1)).toBeCloseTo(1, 6)
    expect(srgbToLinear(0.5)).toBeCloseTo(0.214, 3)
  })

  it('gaussianBlur keeps a flat field flat and spreads a spike without losing mass', () => {
    const flat = new Float32Array(16 * 16).fill(0.4)
    gaussianBlur(flat, 16, 16, 2)
    for (const v of flat) expect(v).toBeCloseTo(0.4, 5)

    const spike = new Float32Array(31 * 31)
    spike[15 * 31 + 15] = 1
    gaussianBlur(spike, 31, 31, 2)
    const sum = spike.reduce((s, v) => s + v, 0)
    expect(sum).toBeCloseTo(1, 4)
    expect(spike[15 * 31 + 15]!).toBeLessThan(1)
    expect(spike[15 * 31 + 16]!).toBeGreaterThan(0)
  })

  it('distanceToEdge measures to the nearest outside pixel or border', () => {
    const w = 9, h = 9
    const mask = new Uint8Array(w * h).fill(1)
    mask[4 * w + 0] = 0
    const d = distanceToEdge(mask, w, h)
    expect(d[4 * w + 0]).toBe(0)
    expect(d[4 * w + 1]).toBeCloseTo(1, 5)
    // The centre is four pixels from the outside pixel on its row and one past the border.
    expect(d[4 * w + 4]).toBeCloseTo(4, 5)
  })

  it('pathPolygons closes every ring and scales its points', () => {
    const calls: string[] = []
    const sink = {
      moveTo: (x: number, y: number) => calls.push(`M${x},${y}`),
      lineTo: (x: number, y: number) => calls.push(`L${x},${y}`),
      closePath: () => calls.push('Z'),
    }
    pathPolygons(sink, [{ exterior: [[0, 0], [2, 0], [2, 2]], holes: [[[1, 1], [1, 2], [2, 1]]] }], 2, 3)
    expect(calls).toEqual(['M0,0', 'L4,0', 'L4,6', 'Z', 'M2,3', 'L2,6', 'L4,3', 'Z'])
  })

  it('solidCellMask drops point-only pixels and breaks diagonal cell contacts', () => {
    // A solid 3x3 block maps to four solid cells, so every point is retained.
    const block = new Uint8Array(3 * 3).fill(1)
    expect(Array.from(solidCellMask(block, 3, 3))).toEqual(Array.from(block))
    // Two diagonal pixels alone never form a cell: the result is empty, no edge flake.
    expect(solidCellMask(new Uint8Array([1, 0, 0, 1]), 2, 2).every(v => v === 0)).toBe(true)
    // Two cells touching only at a corner are separated so no four-wall pinch survives.
    // Cells SW (pixels (0,1)(1,1)(0,2)(1,2)) and NE ((1,0)(2,0)(1,1)(2,1)) on a 3x3 grid.
    const pinch = new Uint8Array(3 * 3)
    for (const [x, y] of [[0, 1], [1, 1], [0, 2], [1, 2], [1, 0], [2, 0], [2, 1]]) pinch[y * 3 + x] = 1
    const cleaned = solidCellMask(pinch, 3, 3)
    // Only one of the two diagonally-touching cells survives.
    const cells = (cx: number, cy: number) =>
      cleaned[cy * 3 + cx]! && cleaned[cy * 3 + cx + 1]! && cleaned[(cy + 1) * 3 + cx]! && cleaned[(cy + 1) * 3 + cx + 1]!
    expect(cells(0, 1) + cells(1, 0)).toBe(1)
    // No surviving point sits outside a solid cell (every kept point corners a real cell).
    for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) {
      if (!cleaned[y * 3 + x]) continue
      const near = [[x - 1, y - 1], [x, y - 1], [x - 1, y], [x, y]].some(([cx, cy]) =>
        cx >= 0 && cy >= 0 && cx < 2 && cy < 2 && cells(cx, cy))
      expect(near).toBe(true)
    }
  })
})
