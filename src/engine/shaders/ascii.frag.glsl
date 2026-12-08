// Pass 2 — Character mapping and glyph atlas compositing.
//
// The grid is an exact square-cell lattice described by uCellCount (cols,rows)
// and uGridRect (the grid rectangle in the shared vertex shader's vUv space,
// where vUv.y == 0 is the TOP of the canvas and grows downward). Pixels outside
// the grid rect are letterbox margins painted with the background colour.
//
// Every pixel inside a character cell derives the SAME character index as the
// dedicated char.frag pass (kept in sync — see SELECTION block below); the
// glyph mask is then read from the square-slot GlyphAtlas. One output cell maps
// 1:1 onto one square atlas slot, so glyphs keep their aspect at any DPR / scale.
//
// Character selection (dense-first charset):
//   intensity = clamp(mix(cellLuminance, edgeMagnitude, uEdgeWeight) * contrast)
//   charIndex = floor((1 - intensity) * (charCount - 1))
// Bright / high-edge cells therefore land on dense characters (@, #, W …),
// while dark / flat cells land on sparse ones (., ' ', …).
precision highp float;

uniform sampler2D uSource;     // original media (reserved)
uniform sampler2D uEdge;       // Pass 1 FBO: .r=magnitude, .g=angle, .b=luminance
uniform sampler2D uAtlas;     // pre-rendered square-slot glyph atlas
uniform vec2      uCellCount;  // (numCols, numRows) of the character grid
uniform vec4      uGridRect;   // (uvX, uvY top-inset, uvW, uvH) in vUv space
uniform vec2      uAtlasDims;  // (atlasCols, atlasRows) of the glyph atlas grid
uniform float     uEdgeWeight; // [0,1] — 0 = pure luminance, 1 = pure edge
uniform float     uContrast;   // luminance contrast multiplier
uniform vec3      uFgColor;    // foreground character colour
uniform vec3      uBgColor;    // background colour
uniform float     uCharCount;  // total characters in the atlas

in  vec2 vUv;
out vec4 fragColor;

// ── SELECTION (must stay identical to char.frag.glsl) ────────────────────────
// The charset / atlas are ordered DENSE -> SPARSE (index 0 = '@', last = ' ').
// Bright luminance and strong edge structure both mean "more glyph ink", so
// higher intensity must select a DENSER character = a LOWER index; invert the
// ramp after the contrast clamp.
float selectCharIndex(float edgeMag, float cellLum) {
  float intensity = mix(cellLum, edgeMag, uEdgeWeight);
  intensity = clamp(intensity * uContrast, 0.0, 1.0);
  return floor((1.0 - intensity) * (uCharCount - 1.0));
}

void main() {
  // uGridRect = (left, bottom, width, height) in the quad's bottom-origin vUv
  // space (vUv.y == 0 at the canvas bottom, == 1 at the top).
  vec2 gridUvBottom = (vUv - uGridRect.xy) / uGridRect.zw;

  // Letterbox margins around the centered square grid.
  if (any(lessThan(gridUvBottom, vec2(0.0))) || any(greaterThan(gridUvBottom, vec2(1.0)))) {
    fragColor = vec4(uBgColor, 1.0);
    return;
  }

  // Top-origin grid coordinates: (0,0) = grid top-left, y grows downward.
  vec2 gridUv = vec2(gridUvBottom.x, 1.0 - gridUvBottom.y);

  // Determine which cell this pixel lives in and its position within that cell.
  vec2 cellIndex = floor(gridUv * uCellCount);
  vec2 inCellUv  = fract(gridUv * uCellCount);         // [0,1] offset, top-origin

  // Sample edge data at the cell centre using FULL-canvas bottom-origin UVs
  // (the EdgeFBO covers the whole canvas, not just the letterboxed grid).
  vec2 centerTop    = (cellIndex + 0.5) / uCellCount;
  vec2 centerBottom = vec2(centerTop.x, 1.0 - centerTop.y);
  vec2 edgeUv = uGridRect.xy + centerBottom * uGridRect.zw;
  vec4 edgeData = texture(uEdge, edgeUv);
  float edgeMag  = edgeData.r; // already clamped in Pass 1
  float cellLum  = edgeData.b;

  float charIndex = selectCharIndex(edgeMag, cellLum);

  // Locate the square glyph slot in the atlas grid. The atlas canvas is exactly
  // uAtlasDims slots wide/tall with square slots and flipY=false (canvas-top
  // maps to texture v=0); combined with the top-origin inCellUv this places
  // each glyph upright inside its cell.
  vec2 atlasCell = vec2(
    mod(charIndex, uAtlasDims.x),
    floor(charIndex / uAtlasDims.x)
  );
  vec2 atlasUv = (atlasCell + inCellUv) / uAtlasDims;

  // Atlas is white-on-black; the red channel gives the glyph coverage mask.
  float glyphMask = texture(uAtlas, atlasUv).r;

  // Composite foreground over background using glyph mask as alpha.
  vec3 color = mix(uBgColor, uFgColor, glyphMask);
  fragColor  = vec4(color, 1.0);
}
