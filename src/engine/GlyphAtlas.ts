// GlyphAtlas — renders all characters in a charset onto a single HTMLCanvasElement
// (white-on-black) so they can be uploaded once as a WebGL texture. The canvas is
// not appended to the DOM.
//
// Layout (corrected): every character owns an EXACTLY SQUARE `slotPx x slotPx`
// slot, packed left-to-right / top-to-bottom in a `cols x rows` grid whose
// canvas is exactly `cols*slotPx × rows*slotPx` (no power-of-two padding and no
// mismatched packing strides). Index 0 = charset[0] (densest), index N-1 =
// charset[N-1] (sparest).
//
// The slot represents one square grid cell of `cellSize` CSS pixels, so the
// glyph is rasterized at `fontSize * (slotPx / cellSize)` atlas pixels — the
// same uniform scale the Canvas2D PNG exporter uses. The glyph is centered in
// its slot and clipped to the slot rect so an oversized configured font can
// never bleed into a neighbouring character's sampling region. The shader maps
// one output cell 1:1 (square → square) onto one atlas slot, which is what keeps
// glyph aspect ratio correct at any DPR or canvas scale.

import type { GlyphMetrics } from './types';
import { drawCellGlyph } from './grid';

export interface GlyphAtlasConfig {
  /** Characters sorted dense-to-sparse. */
  charset: string;
  /** Configured font size in CSS px. */
  fontSize: number;
  /** CSS font family (may be a family list / generic keyword). */
  fontFamily: string;
  /** Square grid cell side in CSS px. */
  cellSize: number;
  /** Atlas texels per square slot (supersampling resolution). */
  slotPx?: number;
}

/** Default atlas slot resolution — high enough for crisp minification down to
 *  the largest on-screen device cell (24 CSS px * DPR 2 = 48 device px). */
export const DEFAULT_ATLAS_SLOT_PX = 128;

export class GlyphAtlas {
  readonly canvas: HTMLCanvasElement;
  readonly metrics: GlyphMetrics;
  readonly slotPx: number;

  constructor(config: GlyphAtlasConfig) {
    const { charset, fontSize, fontFamily, cellSize } = config;

    // Deduplicate while preserving order; code-point safe (Unicode ramps such
    // as the Ghost preset's block elements survive [...spread]).
    const chars = [...new Set([...charset])];
    const charCount = chars.length || 1;

    const slotPx = config.slotPx ?? DEFAULT_ATLAS_SLOT_PX;
    const cols   = Math.max(1, Math.ceil(Math.sqrt(charCount)));
    const rows   = Math.max(1, Math.ceil(charCount / cols));
    const atlasW = cols * slotPx;
    const atlasH = rows * slotPx;

    const canvas = document.createElement('canvas');
    canvas.width  = atlasW;
    canvas.height = atlasH;

    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('[GlyphAtlas] 2D canvas context unavailable');

    // White glyph mask on opaque black — the shader reads the red channel as
    // coverage and composites fg over bg.
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, atlasW, atlasH);

    // Atlas texels per CSS cell pixel.
    const scale = slotPx / Math.max(1, cellSize);

    chars.forEach((ch, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const sx = col * slotPx;
      const sy = row * slotPx;
      const cx = sx + slotPx / 2;
      const cy = sy + slotPx / 2;

      ctx.save();
      // Clip to this slot so overflow from a large font stays inside its cell.
      ctx.beginPath();
      ctx.rect(sx, sy, slotPx, slotPx);
      ctx.clip();
      drawCellGlyph(ctx, ch, cx, cy, slotPx, fontSize, fontFamily, '#ffffff', scale);
      ctx.restore();
    });

    this.canvas  = canvas;
    this.slotPx = slotPx;
    this.metrics = {
      cols,
      rows,
      slotPx,
      atlasWidth: atlasW,
      atlasHeight: atlasH,
      charCount,
    };
  }
}
