// Pass 3 — Character-index readback pass.
//
// Rendered into a tiny `cols x rows` RGBA8 render target (one texel per grid
// cell). The fragment shader runs the SAME selection math as ascii.frag.glsl
// and encodes the chosen charset index in the red channel (index / 255).
// AsciiRenderer reads this target back once per copy/export to build the
// authoritative text matrix — so copied text is always the exact grid the
// screen shader selected, never a re-derived luminance approximation.
//
// Orientation: with the shared quad UV convention (vUv.y == 0 at the canvas
// top), the top grid row lands in the top GL row of the FBO, which readPixels
// reports LAST (GL origin is bottom-left). AsciiRenderer reverses readback rows
// when assembling the top-to-bottom matrix.

precision highp float;

uniform sampler2D uEdge;       // Pass 1 FBO
uniform vec2      uCellCount;  // (cols, rows) — equals the CharFBO size
uniform vec4      uGridRect;   // grid rect in full-canvas vUv space
uniform float     uEdgeWeight;
uniform float     uContrast;
uniform float     uCharCount;

in  vec2 vUv;
out vec4 fragColor;

// ── SELECTION (must stay identical to ascii.frag.glsl) ──────────────────────
// Dense-first charset: high intensity -> low index (denser glyph).
float selectCharIndex(float edgeMag, float cellLum) {
  float intensity = mix(cellLum, edgeMag, uEdgeWeight);
  intensity = clamp(intensity * uContrast, 0.0, 1.0);
  return floor((1.0 - intensity) * (uCharCount - 1.0));
}

void main() {
  // The target is exactly uCellCount texels and vUv is bottom-origin over it.
  // Convert to top-origin grid coordinates so cellIndex.y=0 is the top row.
  vec2 gridUvTop = vec2(vUv.x, 1.0 - vUv.y);
  vec2 cellIndex = floor(gridUvTop * uCellCount);

  // Cell centre in top-origin grid space, then back to bottom-origin full-canvas
  // vUv for sampling the EdgeFBO through the letterbox rect.
  vec2 centerTop    = (cellIndex + 0.5) / uCellCount;
  vec2 centerBottom  = vec2(centerTop.x, 1.0 - centerTop.y);
  vec2 edgeUv = uGridRect.xy + centerBottom * uGridRect.zw;

  vec4 edgeData = texture(uEdge, edgeUv);
  float charIndex = selectCharIndex(edgeData.r, edgeData.b);

  // RGBA8 UNORM encode; decode side uses Math.round(redByte).
  // The top grid row lands in the FBO's top GL row, which readPixels reports
  // last; AsciiRenderer reverses buffer rows when assembling the matrix.
  fragColor = vec4(charIndex / 255.0, 0.0, 0.0, 1.0);
}
