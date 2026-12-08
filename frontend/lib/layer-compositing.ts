import * as THREE from "three";

import type { TimelineTrack } from "@/lib/types";

export type LayerBlendSettings = {
  blending: THREE.Blending;
  blendSrc: THREE.BlendingSrcFactor;
  blendDst: THREE.BlendingDstFactor;
  blendSrcAlpha: THREE.BlendingSrcFactor;
  blendDstAlpha: THREE.BlendingDstFactor;
};

/**
 * Maps a timeline blend mode to explicit WebGL blend factors.
 *
 * Layer planes render into an offscreen target with premultiplied alpha, so
 * every mode uses CustomBlending with an explicit Porter-Duff alpha equation
 * (source-over on alpha). Screen is the fixed-function form
 * (ONE, ONE_MINUS_SRC_COLOR) and multiply keeps the source coverage while
 * darkening the destination, instead of silently relying on three's
 * premultiplied-only built-in blend branches.
 */
export function resolveLayerBlend(
  blendMode: TimelineTrack["blendMode"],
): LayerBlendSettings {
  const alphaOver = {
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
  };
  switch (blendMode) {
    case "add":
      return {
        blending: THREE.CustomBlending,
        blendSrc: THREE.OneFactor,
        blendDst: THREE.OneFactor,
        ...alphaOver,
      };
    case "screen":
      // Standard fixed-function screen: src + dst*(1-src). Distinct from
      // normal/add/multiply and independent of the premultiplied-alpha flag.
      return {
        blending: THREE.CustomBlending,
        blendSrc: THREE.OneFactor,
        blendDst: THREE.OneMinusSrcColorFactor,
        ...alphaOver,
      };
    case "multiply":
      return {
        blending: THREE.CustomBlending,
        blendSrc: THREE.DstColorFactor,
        blendDst: THREE.OneMinusSrcAlphaFactor,
        ...alphaOver,
      };
    case "normal":
    default:
      // Premultiplied source-over: layer RGB already carries its own coverage.
      return {
        blending: THREE.CustomBlending,
        blendSrc: THREE.OneFactor,
        blendDst: THREE.OneMinusSrcAlphaFactor,
        ...alphaOver,
      };
  }
}

export type CompositeLayer = {
  blendMode: TimelineTrack["blendMode"];
  /** Straight (non-premultiplied) RGBA channels in the 0..1 range. */
  color: { r: number; g: number; b: number; a: number };
};

export type CompositeColor = { r: number; g: number; b: number; a: number };

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * Composites one layer over an accumulated color using the same math as the
 * explicit WebGL factors, kept on the CPU so tests and browser probes can
 * compare the GPU result against a deterministic reference.
 */
export function compositeLayer(
  backdrop: CompositeColor,
  layer: CompositeLayer,
): CompositeColor {
  const sourceAlpha = clamp01(layer.color.a);
  const sourceRed = clamp01(layer.color.r);
  const sourceGreen = clamp01(layer.color.g);
  const sourceBlue = clamp01(layer.color.b);
  let red: number;
  let green: number;
  let blue: number;
  if (layer.blendMode === "add") {
    red = backdrop.r + sourceRed * sourceAlpha;
    green = backdrop.g + sourceGreen * sourceAlpha;
    blue = backdrop.b + sourceBlue * sourceAlpha;
  } else if (layer.blendMode === "screen") {
    // Mirrors gl.blendFunc(ONE, ONE_MINUS_SRC_COLOR): standard screen
    // 1-(1-src)(1-dst), expressed as src + dst*(1-src). Source coverage
    // scales the contribution through its premultiplied RGB.
    red = sourceRed * sourceAlpha + backdrop.r * (1 - sourceRed * sourceAlpha);
    green =
      sourceGreen * sourceAlpha +
      backdrop.g * (1 - sourceGreen * sourceAlpha);
    blue =
      sourceBlue * sourceAlpha + backdrop.b * (1 - sourceBlue * sourceAlpha);
  } else if (layer.blendMode === "multiply") {
    red = backdrop.r * (sourceRed * sourceAlpha) + backdrop.r * (1 - sourceAlpha);
    green =
      backdrop.g * (sourceGreen * sourceAlpha) + backdrop.g * (1 - sourceAlpha);
    blue =
      backdrop.b * (sourceBlue * sourceAlpha) + backdrop.b * (1 - sourceAlpha);
  } else {
    red = backdrop.r * (1 - sourceAlpha) + sourceRed * sourceAlpha;
    green = backdrop.g * (1 - sourceAlpha) + sourceGreen * sourceAlpha;
    blue = backdrop.b * (1 - sourceAlpha) + sourceBlue * sourceAlpha;
  }
  return {
    r: clamp01(red),
    g: clamp01(green),
    b: clamp01(blue),
    a: clamp01(backdrop.a + sourceAlpha * (1 - backdrop.a)),
  };
}

/** Folds ordered layers (bottom to top) into a single composited color. */
export function compositeLayers(layers: CompositeLayer[]): CompositeColor {
  return layers.reduce<CompositeColor>(
    (backdrop, layer) => compositeLayer(backdrop, layer),
    { r: 0, g: 0, b: 0, a: 0 },
  );
}
