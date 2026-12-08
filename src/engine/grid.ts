/**
 * GridGeometry — the single source of truth for the character grid layout.
 *
 * The grid is a rectangle of EXACTLY SQUARE cells of side `cellSize` CSS
 * pixels. It is centered inside the canvas, leaving only sub-cell-sized
 * background margins (letterboxing). The same geometry drives:
 *   - the WebGL screen shader (uCellCount + uGridRect),
 *   - the tiny CharFBO readback used to build the authoritative text matrix,
 *   - the Canvas2D PNG exporter (which renders `cols * cellPx` x `rows * cellPx`).
 *
 * Shader UV convention: THREE.PlaneGeometry emits uv with v=0 at the
 * bottom-left and v=1 at the top-right (note it stores `position.y = -y` while
 * emitting `uv.y = 1 - iy/gridY`, which together yield the standard GL
 * orientation). So uGridRect is expressed as (left, BOTTOM, width, height) in
 * bottom-origin vUv space; the shaders convert to top-origin coordinates for
 * row indexing and atlas placement.
 */

import type { RendererConfig } from './types';

export interface GridGeometry {
  /** Container CSS pixel width the renderer was sized to. */
  cssWidth: number;
  /** Container CSS pixel height the renderer was sized to. */
  cssHeight: number;
  /** Square cell side in CSS pixels (integer). */
  cellSize: number;
  /** Number of grid columns. */
  cols: number;
  /** Number of grid rows. */
  rows: number;
  /** Grid rectangle in CSS pixels, top-left origin. */
  x: number;
  y: number;
  /** Grid pixel size: always cols*cellSize / rows*cellSize. */
  width: number;
  height: number;
  /**
   * Grid rectangle in bottom-origin shader vUv space:
   * (uvX, uvY) = (left edge, BOTTOM edge), (uvW, uvH) = size.
   */
  uvX: number;
  uvY: number;
  uvW: number;
  uvH: number;
}

export function computeGrid(cssWidth: number, cssHeight: number, cellSize: number): GridGeometry {
  const cell = Math.max(1, Math.round(Number.isFinite(cellSize) ? cellSize : 1));
  const cw = Math.max(1, Math.floor(cssWidth));
  const ch = Math.max(1, Math.floor(cssHeight));

  const cols = Math.max(1, Math.floor(cw / cell));
  const rows = Math.max(1, Math.floor(ch / cell));
  const width  = cols * cell;
  const height = rows * cell;

  // Center the exact square grid; the leftover is split as background margins.
  const x = Math.floor((cw - width) / 2);
  const y = Math.floor((ch - height) / 2);

  return {
    cssWidth: cw,
    cssHeight: ch,
    cellSize: cell,
    cols,
    rows,
    x,
    y,
    width,
    height,
    uvX: x / cw,
    // vUv is bottom-origin: the grid's CSS bottom edge (top-origin y+height)
    // maps to v = 1 - (y + height) / ch.
    uvY: 1 - (y + height) / ch,
    uvW: width / cw,
    uvH: height / ch,
  };
}

/**
 * Draw one character centered in a square cell on a 2D context.
 *
 * `scale` converts CSS pixels (the configured fontSize/cellSize space) into
 * canvas pixels (atlas texels or export PNG pixels). The font is scaled
 * UNIFORMLY so glyph aspect ratio is never distorted. Callers that pack many
 * cells into one canvas may clip to the cell rectangle beforehand to keep
 * oversized glyphs from bleeding into neighbouring cells.
 */
export function drawCellGlyph(
  ctx: CanvasRenderingContext2D,
  ch: string,
  centerX: number,
  centerY: number,
  cellPx: number,
  fontCssPx: number,
  fontFamily: string,
  color: string,
  scale: number,
): void {
  if (ch.length === 0 || ch === ' ') return;

  const fontPx = Math.max(1, fontCssPx * scale);
  ctx.font = `${fontPx}px ${fontFamily}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = color;
  ctx.fillText(ch, centerX, centerY);
  // cellPx is only used to keep the signature explicit for future metric tweaks.
  void cellPx;
}

/**
 * Pick the PNG export cell resolution so the longest PNG side stays around
 * `targetLongSide` pixels while every cell remains an exact square integer.
 */
export function exportCellPixelSize(cols: number, rows: number, targetLongSide = 2048): number {
  const largest = Math.max(1, cols, rows);
  return Math.max(8, Math.floor(targetLongSide / largest));
}

/** Build the font spec shared by atlas rasterization and PNG export. */
export function fontSpec(fontCssPx: number, fontFamily: string, scale: number): string {
  return `${Math.max(1, fontCssPx * scale)}px ${fontFamily}`;
}

/** Convenience: current grid geometry from a renderer config + CSS size. */
export function gridForConfig(cssWidth: number, cssHeight: number, config: RendererConfig): GridGeometry {
  return computeGrid(cssWidth, cssHeight, config.cellSize);
}
