import { expect, it } from "vitest";
import * as THREE from "three";

import {
  compositeLayer,
  compositeLayers,
  resolveLayerBlend,
} from "@/lib/layer-compositing";

it("uses distinct explicit factor sets instead of collapsing modes onto additive", () => {
  const normal = resolveLayerBlend("normal");
  const add = resolveLayerBlend("add");
  const screen = resolveLayerBlend("screen");
  const multiply = resolveLayerBlend("multiply");

  expect(normal.blending).toBe(THREE.CustomBlending);
  expect(add.blendDst).toBe(THREE.OneFactor);
  expect(screen.blendSrc).toBe(THREE.OneFactor);
  expect(screen.blendDst).toBe(THREE.OneMinusSrcColorFactor);
  expect(multiply.blendSrc).toBe(THREE.DstColorFactor);

  expect(add).not.toEqual(screen);
  expect(multiply).not.toEqual(normal);
});

it("keeps a premultiplied source-over alpha equation for every mode", () => {
  for (const blendMode of ["normal", "add", "screen", "multiply"] as const) {
    const blend = resolveLayerBlend(blendMode);
    expect(blend.blendSrcAlpha).toBe(THREE.OneFactor);
    expect(blend.blendDstAlpha).toBe(THREE.OneMinusSrcAlphaFactor);
  }
});

it("provides factors that are valid without the premultiplied material pipeline", () => {
  // Three's built-in MultiplyBlending errors for straight-alpha ShaderMaterials;
  // the explicit custom factors must not rely on that built-in branch.
  const multiply = resolveLayerBlend("multiply");
  expect(multiply.blending).toBe(THREE.CustomBlending);
  expect(multiply.blendSrc).toBe(THREE.DstColorFactor);
  expect(multiply.blendDst).toBe(THREE.OneMinusSrcAlphaFactor);
});

it("lets a partially opaque normal layer show the lower layer through", () => {
  const composited = compositeLayers([
    { blendMode: "normal", color: { r: 0, g: 0, b: 1, a: 1 } },
    { blendMode: "normal", color: { r: 1, g: 0, b: 0, a: 0.5 } },
  ]);
  expect(composited.r).toBeCloseTo(0.5);
  expect(composited.g).toBeCloseTo(0);
  expect(composited.b).toBeCloseTo(0.5);
  expect(composited.a).toBeCloseTo(1);
});

it("leaves transparent generator coverage fully revealing lower layers", () => {
  const composited = compositeLayers([
    { blendMode: "normal", color: { r: 0, g: 1, b: 0, a: 1 } },
    { blendMode: "normal", color: { r: 1, g: 1, b: 1, a: 0 } },
  ]);
  expect(composited).toEqual({ r: 0, g: 1, b: 0, a: 1 });
});

it("adds light without replacing the backdrop color", () => {
  const composited = compositeLayer(
    { r: 0.2, g: 0.1, b: 0, a: 1 },
    { blendMode: "add", color: { r: 0.4, g: 0.4, b: 0.4, a: 0.5 } },
  );
  expect(composited.r).toBeCloseTo(0.4);
  expect(composited.g).toBeCloseTo(0.3);
  expect(composited.b).toBeCloseTo(0.2);
});

it("darkens the backdrop with multiply while honoring coverage", () => {
  const composited = compositeLayer(
    { r: 0.8, g: 0.8, b: 0.8, a: 1 },
    { blendMode: "multiply", color: { r: 0.5, g: 0.5, b: 0.5, a: 0.5 } },
  );
  expect(composited.r).toBeCloseTo(0.6);
  expect(composited.g).toBeCloseTo(0.6);
  expect(composited.b).toBeCloseTo(0.6);
});

it("screens source light using 1-(1-src)(1-dst) over the backdrop", () => {
  const composited = compositeLayer(
    { r: 0.3, g: 0.2, b: 0.4, a: 0.5 },
    { blendMode: "screen", color: { r: 0.9, g: 0.5, b: 0.2, a: 0.6 } },
  );
  // src + dst*(1-src), with src already premultiplied by its coverage.
  expect(composited.r).toBeCloseTo(0.9 * 0.6 + 0.3 * (1 - 0.9 * 0.6));
  expect(composited.g).toBeCloseTo(0.5 * 0.6 + 0.2 * (1 - 0.5 * 0.6));
  expect(composited.a).toBeCloseTo(0.5 + 0.6 * 0.5);
});

it("keeps screen distinct from normal even on an opaque backdrop", () => {
  const screen = compositeLayer(
    { r: 0.3, g: 0.2, b: 0.4, a: 1 },
    { blendMode: "screen", color: { r: 0.9, g: 0.5, b: 0.2, a: 0.6 } },
  );
  const normal = compositeLayer(
    { r: 0.3, g: 0.2, b: 0.4, a: 1 },
    { blendMode: "normal", color: { r: 0.9, g: 0.5, b: 0.2, a: 0.6 } },
  );
  // Screen brightens toward 1-(1-src)(1-dst), which is lighter than source-over.
  expect(screen.r).toBeGreaterThan(normal.r);
});

it("stacks more than two layers into one bounded, coherent color", () => {
  const composited = compositeLayers([
    { blendMode: "normal", color: { r: 0.1, g: 0.2, b: 0.3, a: 1 } },
    { blendMode: "screen", color: { r: 0.9, g: 0.1, b: 0.1, a: 0.4 } },
    { blendMode: "add", color: { r: 0.1, g: 0.2, b: 0.3, a: 0.6 } },
  ]);
  for (const channel of ["r", "g", "b", "a"] as const) {
    expect(composited[channel]).toBeGreaterThanOrEqual(0);
    expect(composited[channel]).toBeLessThanOrEqual(1);
  }
  // The blue base layer survives the warm layers above instead of being erased.
  expect(composited.b).toBeGreaterThan(0.4);
  expect(composited.b).toBeCloseTo(0.508, 2);
});
