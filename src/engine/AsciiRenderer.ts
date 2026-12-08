// AsciiRenderer — three-pass WebGL2 rendering pipeline.
//
// Pass 1 (EdgeFBO):  edge.frag.glsl  — Sobel edge + luminance into an FBO.
// Pass 2 (Screen):   ascii.frag.glsl — cell selection + square-slot glyph atlas
//                    compositing to the visible canvas (exact square grid,
//                    centered with sub-cell letterbox margins).
// Pass 3 (CharFBO):  char.frag.glsl  — one texel per grid cell encoding the
//                    selected charset index; read back on copy/export to build
//                    the authoritative text matrix.
//
// Export fidelity model:
//   * The grid geometry (GridGeometry) is the single source of truth for
//     columns/rows and square-cell layout.
//   * Copied text is the CharFBO matrix (exact chars the shader selected).
//   * PNG export re-renders that matrix with Canvas2D at an integer
//     `cols*cellPx x rows*cellPx` size using the CURRENT config (charset,
//     font size/family, colours), so cells are exactly square, glyphs are
//     vector-crisp, DPR/zoom-independent and settings are always fresh.
//
// Three.js manages context/FBOs; RawShaderMaterial keeps full GLSL control.

import * as THREE from 'three';
import { GlyphAtlas } from './GlyphAtlas';
import { computeGrid, exportCellPixelSize, fontSpec } from './grid';
import type { GridGeometry } from './grid';
import type { RendererConfig } from './types';

import commonVertSrc from './shaders/common.vert.glsl';
import edgeFragSrc   from './shaders/edge.frag.glsl';
import asciiFragSrc  from './shaders/ascii.frag.glsl';
import charFragSrc   from './shaders/char.frag.glsl';

/** Public snapshot used by the optional in-page debug handle / probes. */
export interface AuraGridSnapshot {
  grid: GridGeometry;
  config: RendererConfig;
  /** Top-to-bottom, left-to-right matrix of characters actually selected. */
  matrix: string[][];
  /** The exact plain-text representation returned by generateAsciiText(). */
  text: string;
}

function dedupeChars(charset: string): string[] {
  return [...new Set([...charset])];
}

export class AsciiRenderer {
  private readonly renderer:  THREE.WebGLRenderer;
  private readonly camera:    THREE.OrthographicCamera;
  private readonly geometry:  THREE.PlaneGeometry;

  // Pass 1
  private edgeFBO:  THREE.WebGLRenderTarget;
  private edgeMat:  THREE.RawShaderMaterial;
  private edgeScene: THREE.Scene;

  // Pass 2
  private asciiMat: THREE.RawShaderMaterial;
  private asciiScene: THREE.Scene;

  // Pass 3 — character index readback
  private charFBO:  THREE.WebGLRenderTarget;
  private charMat:  THREE.RawShaderMaterial;
  private charScene: THREE.Scene;

  // Atlas
  private atlas:    GlyphAtlas;
  private atlasTex: THREE.CanvasTexture;

  // State
  private config:    RendererConfig;
  private charsetChars: string[];
  private grid:      GridGeometry;
  private cssWidth:  number;
  private cssHeight: number;
  private animId:    number | null = null;
  private sourceTex: THREE.Texture | null = null;
  private disposed   = false;

  // Reused readback buffer (reallocated only when the grid changes)
  private charBuffer: Uint8Array | null = null;

  // Reused PNG export canvas + serialized export chain (bounded memory)
  private exportCanvas: HTMLCanvasElement | null = null;
  private exportCtx:    CanvasRenderingContext2D | null = null;
  private exportChain:  Promise<unknown> = Promise.resolve();

  // Coalesce atlas rebuilds while sliders drag / text is typed
  private atlasRebuildTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(canvas: HTMLCanvasElement, config: RendererConfig) {
    this.config = { ...config };
    this.charsetChars = dedupeChars(config.charset);

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias:            false,
      alpha:                false,
      powerPreference:     'high-performance',
      preserveDrawingBuffer: true, // defensive: also allows direct canvas capture
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(canvas.clientWidth || canvas.width || 1,
                          canvas.clientHeight || canvas.height || 1, false);

    const size = this.renderer.getSize(new THREE.Vector2());
    this.cssWidth  = Math.max(1, Math.floor(size.x));
    this.cssHeight = Math.max(1, Math.floor(size.y));
    this.grid = computeGrid(this.cssWidth, this.cssHeight, this.config.cellSize);

    // Orthographic camera looking straight at the quad — no perspective needed
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    // Full-screen quad: PlaneGeometry(2,2) spans NDC [-1,1] in both axes
    this.geometry = new THREE.PlaneGeometry(2, 2);

    // Glyph atlas — built once per charset/font/cell ratio, uploaded as texture
    this.atlas    = this.buildAtlas();
    this.atlasTex = this.buildAtlasTex();

    // Pass 1 target at the actual device-pixel resolution of the canvas
    const dbSize = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    this.edgeFBO = this.makeEdgeFBO(dbSize.x, dbSize.y);
    this.edgeMat = this.makeEdgeMat(dbSize.x, dbSize.y);

    // Pass 2 + Pass 3 materials/targets
    this.asciiMat = this.makeAsciiMat();
    this.charFBO = new THREE.WebGLRenderTarget(this.grid.cols, this.grid.rows, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format:    THREE.RGBAFormat,
      type:      THREE.UnsignedByteType,
      depthBuffer: true,
    });
    this.charMat = this.makeCharMat();

    // Scene graphs — one mesh per pass, all sharing the unit quad geometry
    const edgeMesh  = new THREE.Mesh(this.geometry, this.edgeMat);
    this.edgeScene  = new THREE.Scene();
    this.edgeScene.add(edgeMesh);

    const asciiMesh = new THREE.Mesh(this.geometry, this.asciiMat);
    this.asciiScene = new THREE.Scene();
    this.asciiScene.add(asciiMesh);

    const charMesh  = new THREE.Mesh(this.geometry, this.charMat);
    this.charScene  = new THREE.Scene();
    this.charScene.add(charMesh);
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  setSourceTexture(tex: THREE.Texture): void {
    this.sourceTex = tex;
    this.edgeMat.uniforms['uSource'].value  = tex;
    this.asciiMat.uniforms['uSource'].value = tex;
  }

  updateConfig(patch: Partial<RendererConfig>): void {
    Object.assign(this.config, patch);

    if (patch.edgeWeight !== undefined) {
      this.asciiMat.uniforms['uEdgeWeight'].value = patch.edgeWeight;
      this.charMat.uniforms['uEdgeWeight'].value  = patch.edgeWeight;
    }

    if (patch.contrast !== undefined) {
      this.asciiMat.uniforms['uContrast'].value = patch.contrast;
      this.charMat.uniforms['uContrast'].value  = patch.contrast;
    }

    if (patch.fgColor !== undefined)
      (this.asciiMat.uniforms['uFgColor'].value as THREE.Color).set(patch.fgColor);

    if (patch.bgColor !== undefined)
      (this.asciiMat.uniforms['uBgColor'].value as THREE.Color).set(patch.bgColor);

    // Charset changes alter the index range immediately for the readback pass
    // (and the screen uniform); the atlas texture itself is rebuilt coalesced.
    if (patch.charset !== undefined) {
      this.charsetChars = dedupeChars(patch.charset);
      const n = this.charsetChars.length;
      this.asciiMat.uniforms['uCharCount'].value = n;
      this.charMat.uniforms['uCharCount'].value  = n;
    }

    // Cell size changes must reshape the grid RIGHT AWAY — no resize event
    // required. This fixes the old bug where the Cell slider only updated the
    // CPU-side config while the GPU grid kept its old counts.
    if (patch.cellSize !== undefined) this.applyGrid();

    // Charset / font / cell-ratio changes require an atlas rebuild. Coalesce
    // rapid slider/typing updates; export paths read `this.config` directly so
    // PNG/text output always uses the latest settings even mid-debounce.
    const needsAtlas = patch.charset !== undefined
      || patch.fontSize   !== undefined
      || patch.fontFamily !== undefined
      || patch.cellSize   !== undefined;
    if (needsAtlas) this.scheduleAtlasRebuild();
  }

  resize(cssWidth: number, cssHeight: number): void {
    this.cssWidth  = Math.max(1, Math.floor(cssWidth));
    this.cssHeight = Math.max(1, Math.floor(cssHeight));

    this.renderer.setSize(this.cssWidth, this.cssHeight, false);

    // Actual pixel dimensions after DPR scaling
    const w = this.renderer.domElement.width;
    const h = this.renderer.domElement.height;

    this.edgeFBO.setSize(w, h);
    this.edgeMat.uniforms['uTexelSize'].value.set(1 / w, 1 / h);

    this.applyGrid();
  }

  render(): void {
    if (!this.sourceTex || this.disposed) return;

    // Pass 1: edge detection to FBO
    this.renderer.setRenderTarget(this.edgeFBO);
    this.renderer.render(this.edgeScene, this.camera);

    // Pass 2: ASCII compositing to screen
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.asciiScene, this.camera);

    // Pass 3: per-cell character indices to the tiny readback FBO
    this.renderer.setRenderTarget(this.charFBO);
    this.renderer.render(this.charScene, this.camera);
    this.renderer.setRenderTarget(null);
  }

  /**
   * Start the animation loop.
   * @param onTick  Called every frame before rendering (for GIF/Math source tick).
   * @param onFps   Called once per second with the rolling FPS value.
   */
  startLoop(onTick?: () => void, onFps?: (fps: number) => void): void {
    let frames = 0;
    let t0 = performance.now();

    const loop = () => {
      onTick?.();
      this.render();
      frames++;
      const now = performance.now();
      if (now - t0 >= 1000) {
        onFps?.(Math.round(frames * 1000 / (now - t0)));
        frames = 0;
        t0 = now;
      }
      this.animId = requestAnimationFrame(loop);
    };
    this.animId = requestAnimationFrame(loop);
  }

  stopLoop(): void {
    if (this.animId !== null) {
      cancelAnimationFrame(this.animId);
      this.animId = null;
    }
  }

  /**
   * Return the exact top-to-bottom character matrix currently selected by the
   * GPU pipeline (CharFBO readback). Row/column counts always equal
   * grid.rows / grid.cols, i.e. the visible grid.
   */
  getCharMatrix(): string[][] {
    if (!this.sourceTex || this.disposed) return [];

    const { cols, rows } = this.grid;
    const expectedBytes = cols * rows * 4;
    if (!this.charBuffer || this.charBuffer.length !== expectedBytes) {
      this.charBuffer = new Uint8Array(expectedBytes);
    }
    const buf = this.charBuffer;
    this.renderer.readRenderTargetPixels(this.charFBO, 0, 0, cols, rows, buf);

    const chars = this.charsetChars;
    const last = chars.length - 1;
    const matrix: string[][] = new Array(rows);

    for (let r = 0; r < rows; r++) {
      // readPixels origin is the bottom-left of the FBO; the shader writes grid
      // row 0 (top) into the top GL row, which appears at buffer row rows-1.
      const bufferRow = rows - 1 - r;
      const line = new Array<string>(cols);
      const rowOffset = bufferRow * cols * 4;
      for (let c = 0; c < cols; c++) {
        const encoded = buf[rowOffset + c * 4]; // red byte ≈ charset index
        const idx = Math.max(0, Math.min(last, encoded));
        line[c] = chars[idx] ?? ' ';
      }
      matrix[r] = line;
    }
    return matrix;
  }

  /**
   * The clipboard payload: one line per grid row, exactly `cols` code points
   * per line (trailing spaces preserved — they are valid charset members).
   */
  generateAsciiText(): string {
    return this.getCharMatrix().map((row) => row.join('')).join('\n');
  }

  /** Full snapshot for debugging / automated probes. */
  getGridSnapshot(): AuraGridSnapshot {
    const matrix = this.getCharMatrix();
    return {
      grid: { ...this.grid },
      config: { ...this.config },
      matrix,
      text: matrix.map((row) => row.join('')).join('\n'),
    };
  }

  /**
   * Render the current grid to a square-cell PNG and return its Blob.
   *
   * The PNG size is `cols*cellPx × rows*cellPx` with an integer `cellPx` chosen
   * so the long side is ~2048 px: cells are exactly square, the aspect ratio
   * is exactly cols/rows, and output resolution is independent of the device
   * pixel ratio or the on-screen canvas zoom. Glyphs are drawn by the browser's
   * vector text rasterizer (crisp edges) using the live charset/font/colours.
   *
   * A single reused export canvas + serialized chain keeps repeated exports
   * allocation-bounded and prevents concurrent redraw races.
   */
  exportPng(): Promise<Blob | null> {
    const job = this.exportChain.then(() => this.drawGridPng());
    this.exportChain = job.then(() => undefined, () => undefined);
    return job;
  }

  dispose(): void {
    this.disposed = true;
    this.stopLoop();
    if (this.atlasRebuildTimer !== null) {
      clearTimeout(this.atlasRebuildTimer);
      this.atlasRebuildTimer = null;
    }
    this.edgeFBO.dispose();
    this.charFBO.dispose();
    this.edgeMat.dispose();
    this.asciiMat.dispose();
    this.charMat.dispose();
    this.atlasTex.dispose();
    this.geometry.dispose();
    this.renderer.dispose();
    this.exportCanvas = null;
    this.exportCtx = null;
    this.charBuffer = null;
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private buildAtlas(): GlyphAtlas {
    return new GlyphAtlas({
      charset:    this.config.charset,
      fontSize:   this.config.fontSize,
      fontFamily: this.config.fontFamily,
      cellSize:   this.config.cellSize,
    });
  }

  private buildAtlasTex(): THREE.CanvasTexture {
    const tex = new THREE.CanvasTexture(this.atlas.canvas);
    // Square slots are laid out top-origin on the canvas and the shader uses
    // top-origin UV math, so do NOT let Three flip the upload.
    tex.flipY = false;
    // High-resolution slots are minified on screen; linear filtering gives
    // smooth anti-aliased glyph edges (no mipmaps → no extra blur/banding).
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
  }

  private scheduleAtlasRebuild(): void {
    if (this.atlasRebuildTimer !== null) clearTimeout(this.atlasRebuildTimer);
    this.atlasRebuildTimer = setTimeout(() => {
      this.atlasRebuildTimer = null;
      if (!this.disposed) this.rebuildAtlas();
    }, 80);
  }

  /** Recompute grid counts/rect and resize the char readback target. */
  private applyGrid(): void {
    this.grid = computeGrid(this.cssWidth, this.cssHeight, this.config.cellSize);

    const rect = this.asciiMat.uniforms['uGridRect'].value as THREE.Vector4;
    rect.set(this.grid.uvX, this.grid.uvY, this.grid.uvW, this.grid.uvH);
    (this.asciiMat.uniforms['uCellCount'].value as THREE.Vector2).set(this.grid.cols, this.grid.rows);

    (this.charMat.uniforms['uGridRect'].value as THREE.Vector4).copy(rect);
    (this.charMat.uniforms['uCellCount'].value as THREE.Vector2).set(this.grid.cols, this.grid.rows);

    this.charFBO.setSize(this.grid.cols, this.grid.rows);
    this.charBuffer = null; // force reallocation to the new byte size
  }

  private makeEdgeFBO(w: number, h: number): THREE.WebGLRenderTarget {
    return new THREE.WebGLRenderTarget(Math.max(1, Math.floor(w)), Math.max(1, Math.floor(h)), {
      type:      THREE.HalfFloatType,
      format:    THREE.RGBAFormat,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
    });
  }

  private makeEdgeMat(w: number, h: number): THREE.RawShaderMaterial {
    return new THREE.RawShaderMaterial({
      glslVersion:    THREE.GLSL3,
      vertexShader:   commonVertSrc,
      fragmentShader: edgeFragSrc,
      uniforms: {
        uSource:    { value: null },
        uTexelSize: { value: new THREE.Vector2(1 / Math.max(1, w), 1 / Math.max(1, h)) },
      },
    });
  }

  private makeAsciiMat(): THREE.RawShaderMaterial {
    const { metrics } = this.atlas;
    return new THREE.RawShaderMaterial({
      glslVersion:    THREE.GLSL3,
      vertexShader:   commonVertSrc,
      fragmentShader: asciiFragSrc,
      uniforms: {
        uSource:     { value: null },
        uEdge:       { value: this.edgeFBO.texture },
        uAtlas:      { value: this.atlasTex },
        uCellCount:  { value: new THREE.Vector2(this.grid.cols, this.grid.rows) },
        uGridRect:   { value: new THREE.Vector4(this.grid.uvX, this.grid.uvY, this.grid.uvW, this.grid.uvH) },
        uAtlasDims:  { value: new THREE.Vector2(metrics.cols, metrics.rows) },
        uEdgeWeight:  { value: this.config.edgeWeight },
        uContrast:    { value: this.config.contrast },
        uFgColor:    { value: new THREE.Color(this.config.fgColor) },
        uBgColor:    { value: new THREE.Color(this.config.bgColor) },
        uCharCount:  { value: metrics.charCount },
      },
    });
  }

  private makeCharMat(): THREE.RawShaderMaterial {
    return new THREE.RawShaderMaterial({
      glslVersion:    THREE.GLSL3,
      vertexShader:   commonVertSrc,
      fragmentShader: charFragSrc,
      uniforms: {
        uEdge:       { value: this.edgeFBO.texture },
        uCellCount:  { value: new THREE.Vector2(this.grid.cols, this.grid.rows) },
        uGridRect:   { value: new THREE.Vector4(this.grid.uvX, this.grid.uvY, this.grid.uvW, this.grid.uvH) },
        uEdgeWeight: { value: this.config.edgeWeight },
        uContrast:   { value: this.config.contrast },
        uCharCount:  { value: this.charsetChars.length },
      },
    });
  }

  private rebuildAtlas(): void {
    this.atlasTex.dispose();
    this.atlas    = this.buildAtlas();
    this.atlasTex = this.buildAtlasTex();

    const u = this.asciiMat.uniforms;
    u['uAtlas'].value     = this.atlasTex;
    u['uAtlasDims'].value.set(this.atlas.metrics.cols, this.atlas.metrics.rows);
    u['uCharCount'].value = this.atlas.metrics.charCount;
    // charsetChars was already updated synchronously in updateConfig; keep in sync.
    this.charsetChars = dedupeChars(this.config.charset);
    this.charMat.uniforms['uCharCount'].value = this.charsetChars.length;
  }

  /** Canvas2D square-cell PNG render of the current matrix. */
  private drawGridPng(): Promise<Blob | null> {
    const matrix = this.getCharMatrix();
    if (matrix.length === 0 || matrix[0].length === 0) return Promise.resolve(null);

    const rows  = matrix.length;
    const cols  = matrix[0].length;
    const cellPx = exportCellPixelSize(cols, rows);
    const width  = cols * cellPx;
    const height = rows * cellPx;

    if (!this.exportCanvas) {
      this.exportCanvas = document.createElement('canvas');
      this.exportCtx = this.exportCanvas.getContext('2d');
    }
    const canvas = this.exportCanvas;
    const ctx    = this.exportCtx;
    if (!canvas || !ctx) return Promise.resolve(null);

    if (canvas.width !== width)  canvas.width  = width;
    if (canvas.height !== height) canvas.height = height;

    // Resizing resets state; set everything explicitly each export.
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = this.config.bgColor;
    ctx.fillRect(0, 0, width, height);

    const scale = cellPx / Math.max(1, this.config.cellSize);
    ctx.font = fontSpec(this.config.fontSize, this.config.fontFamily, scale);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = this.config.fgColor;

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const ch = matrix[r][c];
        if (ch === ' ' || ch.length === 0) continue;
        const cx = (c + 0.5) * cellPx;
        const cy = (r + 0.5) * cellPx;
        // Mirror the atlas slot clipping so oversized glyphs never cross cells.
        ctx.save();
        ctx.beginPath();
        ctx.rect(c * cellPx, r * cellPx, cellPx, cellPx);
        ctx.clip();
        ctx.fillText(ch, cx, cy);
        ctx.restore();
      }
    }

    return new Promise<Blob | null>((resolve) => {
      canvas.toBlob((blob) => resolve(blob), 'image/png');
    });
  }
}
