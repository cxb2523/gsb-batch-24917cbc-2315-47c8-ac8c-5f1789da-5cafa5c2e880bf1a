export const SCENE_LAYER_ORDER = ['edges', 'edgeLabels', 'nodes', 'labels', 'hovers', 'hoverNodes'] as const;

export type SceneLayerId = (typeof SCENE_LAYER_ORDER)[number];

const BACKDROP_PROPERTIES = [
  'background-color',
  'background-image',
  'background-size',
  'background-position',
  'background-repeat',
  'background-origin',
  'background-clip',
  'border',
  'border-radius',
  'box-sizing',
  'clip-path',
  'inset',
  'top',
  'right',
  'bottom',
  'left',
  'opacity',
  'transform',
  'mix-blend-mode',
] as const;

const FALLBACK_BACKGROUND = '#121a16';

export interface BackdropLayerStyle {
  [property: string]: string;
}

export interface SurfaceBackdrop {
  surface: BackdropLayerStyle;
  before: BackdropLayerStyle | null;
  after: BackdropLayerStyle | null;
  baseColor: string;
}

export interface SceneCaptureInput {
  backdrop: HTMLCanvasElement | null;
  scene: HTMLCanvasElement | null;
  pixelWidth: number;
  pixelHeight: number;
  baseColor: string;
}

export interface ExportReadinessState {
  isStreaming: boolean;
  isExpanding: boolean;
  arrivalsActive: boolean;
  ready: boolean;
  paused: boolean;
  sharedLayout: boolean;
  cameraAnimating: boolean;
}

export interface ExportReadiness {
  status: 'blocked' | 'waiting' | 'ready';
  reason: string;
}

/**
 * Decides whether an export may run right now. "blocked" means the graph is
 * still changing shape and must not be exported; "waiting" means only a
 * transient animation is in progress and the export can wait for it.
 */
export function evaluateExportReadiness(state: ExportReadinessState): ExportReadiness {
  if (state.isStreaming) {
    return { status: 'blocked', reason: 'The graph is still being built. Export once it finishes.' };
  }
  if (state.isExpanding) {
    return { status: 'blocked', reason: 'The graph is still adding new pages. Export once it finishes.' };
  }
  if (state.arrivalsActive) {
    return { status: 'waiting', reason: 'Waiting for newly added nodes to settle…' };
  }
  if (!state.sharedLayout && !state.ready && !state.paused) {
    return { status: 'waiting', reason: 'Waiting for the graph layout to settle…' };
  }
  if (state.cameraAnimating) {
    return { status: 'waiting', reason: 'Waiting for the view to settle…' };
  }
  return { status: 'ready', reason: '' };
}

function readLayerStyle(style: CSSStyleDeclaration): BackdropLayerStyle {
  const layer: BackdropLayerStyle = {};
  for (const property of BACKDROP_PROPERTIES) {
    layer[property] = style.getPropertyValue(property);
  }
  return layer;
}

function isPseudoElementVisible(style: CSSStyleDeclaration | null | undefined): boolean {
  if (!style) return false;
  const content = style.getPropertyValue('content');
  return content !== 'none' && content !== '' && content !== 'normal' &&
    style.getPropertyValue('display') !== 'none';
}

/**
 * Reads the graph surface's real CSS backdrop, including its ::before/::after
 * decoration layers, so an export can paint what the user actually sees.
 */
export function readSurfaceBackdrop(
  element: HTMLElement,
  getStyle?: (element: HTMLElement, pseudo?: '::before' | '::after') => CSSStyleDeclaration | null,
): SurfaceBackdrop {
  const resolveStyle = getStyle
    ?? (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? (target: HTMLElement, pseudo?: '::before' | '::after') => window.getComputedStyle(target, pseudo)
      : null);
  if (!resolveStyle) {
    return { surface: {}, before: null, after: null, baseColor: FALLBACK_BACKGROUND };
  }

  const surfaceStyle = resolveStyle(element);
  if (!surfaceStyle) {
    return { surface: {}, before: null, after: null, baseColor: FALLBACK_BACKGROUND };
  }
  const beforeStyle = resolveStyle(element, '::before');
  const afterStyle = resolveStyle(element, '::after');

  return {
    surface: readLayerStyle(surfaceStyle),
    before: isPseudoElementVisible(beforeStyle) ? readLayerStyle(beforeStyle!) : null,
    after: isPseudoElementVisible(afterStyle) ? readLayerStyle(afterStyle!) : null,
    baseColor: surfaceStyle.getPropertyValue('background-color') || FALLBACK_BACKGROUND,
  };
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toDeclarations(layer: BackdropLayerStyle): string {
  return Object.entries(layer)
    .filter(([, value]) => value && value !== 'none')
    .map(([property, value]) => `${property}:${value}`)
    .join(';');
}

export function buildBackdropSvg(backdrop: SurfaceBackdrop, width: number, height: number): string {
  const safeWidth = Math.max(1, Math.round(width));
  const safeHeight = Math.max(1, Math.round(height));
  const surfaceStyle = [
    'position:relative',
    `width:${safeWidth}px`,
    `height:${safeHeight}px`,
    'overflow:hidden',
    'isolation:isolate',
    toDeclarations(backdrop.surface),
  ].filter(Boolean).join(';');
  const beforeStyle = backdrop.before
    ? `position:absolute;pointer-events:none;${toDeclarations(backdrop.before)}`
    : '';
  const afterStyle = backdrop.after
    ? `position:absolute;pointer-events:none;${toDeclarations(backdrop.after)}`
    : '';
  const children = [
    backdrop.before ? `<div style="${escapeAttribute(beforeStyle)}"></div>` : '',
    backdrop.after ? `<div style="${escapeAttribute(afterStyle)}"></div>` : '',
  ].join('');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" width="${safeWidth}" height="${safeHeight}" viewBox="0 0 ${safeWidth} ${safeHeight}">`,
    `<foreignObject x="0" y="0" width="${safeWidth}" height="${safeHeight}">`,
    `<div xmlns="http://www.w3.org/1999/xhtml" style="${escapeAttribute(surfaceStyle)}">${children}</div>`,
    '</foreignObject>',
    '</svg>',
  ].join('');
}

function loadImage(source: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Could not render the graph background.'));
    image.src = source;
  });
}

/**
 * Composites the live Sigma layers in visual order onto a transparent canvas.
 * Must run synchronously inside Sigma's render callback: the WebGL layers use
 * preserveDrawingBuffer=false, so their pixels are only readable in the task
 * that drew them.
 */
export function drawSceneLayers(
  layers: Partial<Record<SceneLayerId, HTMLCanvasElement | undefined>>,
  width: number,
  height: number,
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Could not create a screenshot canvas.');
  for (const layerId of SCENE_LAYER_ORDER) {
    const layer = layers[layerId];
    if (layer && layer.width > 0 && layer.height > 0) {
      context.drawImage(layer, 0, 0, canvas.width, canvas.height);
    }
  }
  return canvas;
}

/**
 * Rasterizes the CSS backdrop at the canvas' device resolution. Returns null
 * when the browser cannot rasterize it (or the SVG would taint the canvas),
 * so callers fall back to the flat base color instead of failing the export.
 *
 * The SVG is embedded as a data URI rather than a blob URL: Chromium taints
 * a canvas when a blob-backed SVG is drawn into it, which would make the
 * composed PNG unencodable.
 */
export async function rasterizeBackdrop(
  element: HTMLElement,
  cssWidth: number,
  cssHeight: number,
  pixelWidth: number,
  pixelHeight: number,
): Promise<HTMLCanvasElement | null> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return null;
  const safeCssWidth = Math.max(1, Math.round(cssWidth));
  const safeCssHeight = Math.max(1, Math.round(cssHeight));

  try {
    const backdrop = readSurfaceBackdrop(element);
    const svg = buildBackdropSvg(backdrop, safeCssWidth, safeCssHeight);
    const image = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(pixelWidth));
    canvas.height = Math.max(1, Math.round(pixelHeight));
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    // Throws when the rasterized SVG tainted the canvas, so callers can fall back.
    context.getImageData(0, 0, 1, 1);
    return canvas;
  } catch {
    return null;
  }
}

export function composeSceneCapture({
  backdrop,
  scene,
  pixelWidth,
  pixelHeight,
  baseColor,
}: SceneCaptureInput): HTMLCanvasElement {
  const width = Math.max(1, Math.round(pixelWidth));
  const height = Math.max(1, Math.round(pixelHeight));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Could not create a screenshot canvas.');
  context.fillStyle = baseColor || FALLBACK_BACKGROUND;
  context.fillRect(0, 0, width, height);
  if (backdrop) context.drawImage(backdrop, 0, 0, width, height);
  if (scene) context.drawImage(scene, 0, 0, width, height);
  return canvas;
}

/** Frees the backing store of an intermediate canvas so exports do not accumulate GPU/memory usage. */
export function releaseCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  canvas.width = 1;
  canvas.height = 1;
}

export function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Could not create a screenshot.'));
      }, 'image/png');
    } catch {
      reject(new Error('Could not create a screenshot.'));
    }
  });
}

export function screenshotFileName(seedId: string): string {
  const sanitized = seedId
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  return `wikicrawl-${sanitized || 'graph'}.png`;
}

export interface DownloadEnvironment {
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  setTimeout?: (handler: () => void, timeout: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  appendLink?: (link: HTMLAnchorElement) => void;
  removeLink?: (link: HTMLAnchorElement) => void;
}

/**
 * Starts a PNG download and returns a cleanup callback. The callback revokes
 * the object URL early; without it the URL is revoked on a short timer so
 * repeated exports do not accumulate live blobs.
 */
export function triggerPngDownload(blob: Blob, fileName: string, environment?: DownloadEnvironment): () => void {
  const createObjectURL = environment?.createObjectURL ?? ((value: Blob) => URL.createObjectURL(value));
  const revokeObjectURL = environment?.revokeObjectURL ?? ((value: string) => URL.revokeObjectURL(value));
  const setTimer = environment?.setTimeout ?? ((handler: () => void, timeout: number) => window.setTimeout(handler, timeout));
  const clearTimer = environment?.clearTimeout ?? ((handle: unknown) => window.clearTimeout(handle as number));
  const objectUrl = createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = fileName;
  link.rel = 'noopener';
  const append = environment?.appendLink ?? ((value: HTMLAnchorElement) => document.body.appendChild(value));
  const remove = environment?.removeLink ?? ((value: HTMLAnchorElement) => value.remove());
  append(link);
  link.click();
  remove(link);
  let revoked = false;
  const revoke = () => {
    if (revoked) return;
    revoked = true;
    revokeObjectURL(objectUrl);
  };
  const timer = setTimer(revoke, 1500);
  return () => {
    clearTimer(timer);
    revoke();
  };
}
