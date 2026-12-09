// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildBackdropSvg, canvasToPng, composeSceneCapture, drawSceneLayers, evaluateExportReadiness, readSurfaceBackdrop, releaseCanvas, screenshotFileName, triggerPngDownload, type SurfaceBackdrop } from './graphCapture';

beforeEach(() => {
  installFakeCanvasContext();
});

// jsdom ships without a canvas backend, so tests install a minimal 2D context
// that records draws instead of rasterizing them.
interface FakeContext {
  fillStyle: string;
  fillRect: ReturnType<typeof vi.fn>;
  drawImage: ReturnType<typeof vi.fn>;
  getImageData: ReturnType<typeof vi.fn>;
}

const contexts = new WeakMap<HTMLCanvasElement, FakeContext>();

function installFakeCanvasContext(): void {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    let context = contexts.get(this);
    if (!context) {
      context = {
        fillStyle: '',
        fillRect: vi.fn(),
        drawImage: vi.fn(),
        getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4) })),
      };
      contexts.set(this, context);
    }
    return context as unknown as CanvasRenderingContext2D;
  });
}

function fakeContext(canvas: HTMLCanvasElement): FakeContext {
  return contexts.get(canvas)!;
}

function styleDeclaration(values: Record<string, string>): CSSStyleDeclaration {
  return {
    getPropertyValue: (property: string) => values[property] ?? '',
  } as unknown as CSSStyleDeclaration;
}

function makeCanvas(width = 4, height = 3): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

describe('evaluateExportReadiness', () => {
  const settled = {
    isStreaming: false,
    isExpanding: false,
    arrivalsActive: false,
    ready: true,
    paused: false,
    sharedLayout: false,
    cameraAnimating: false,
  };

  it('blocks while the graph is still being built or expanded', () => {
    expect(evaluateExportReadiness({ ...settled, isStreaming: true })).toMatchObject({ status: 'blocked' });
    expect(evaluateExportReadiness({ ...settled, isExpanding: true })).toMatchObject({ status: 'blocked' });
  });

  it('waits for transient animations instead of producing a partial image', () => {
    expect(evaluateExportReadiness({ ...settled, arrivalsActive: true })).toMatchObject({ status: 'waiting' });
    expect(evaluateExportReadiness({ ...settled, cameraAnimating: true })).toMatchObject({ status: 'waiting' });
    expect(evaluateExportReadiness({ ...settled, ready: false, paused: false })).toMatchObject({ status: 'waiting' });
  });

  it('allows a paused or shared layout to be captured as-is', () => {
    expect(evaluateExportReadiness({ ...settled, ready: false, paused: true })).toMatchObject({ status: 'ready' });
    expect(evaluateExportReadiness({ ...settled, ready: false, sharedLayout: true })).toMatchObject({ status: 'ready' });
  });

  it('is ready once nothing is moving', () => {
    expect(evaluateExportReadiness(settled)).toEqual({ status: 'ready', reason: '' });
  });
});

describe('readSurfaceBackdrop', () => {
  it('captures the surface background plus visible pseudo elements', () => {
    const element = document.createElement('div');
    const getStyle = (_: HTMLElement, pseudo?: string) => {
      if (pseudo === '::before') return styleDeclaration({ content: '""', display: 'block', 'background-image': 'linear-gradient(red, blue)' });
      if (pseudo === '::after') return styleDeclaration({ content: 'none', display: 'none' });
      return styleDeclaration({ 'background-color': 'rgb(18, 26, 22)', 'background-image': 'radial-gradient(#fff, #000)', 'background-size': 'auto, 52px 52px' });
    };
    const backdrop = readSurfaceBackdrop(element, getStyle);
    expect(backdrop.baseColor).toBe('rgb(18, 26, 22)');
    expect(backdrop.surface['background-image']).toBe('radial-gradient(#fff, #000)');
    expect(backdrop.before).toMatchObject({ 'background-image': 'linear-gradient(red, blue)' });
    expect(backdrop.after).toBeNull();
  });

  it('falls back safely when no style source is available', () => {
    const backdrop = readSurfaceBackdrop(document.createElement('div'), () => null);
    expect(backdrop.baseColor).toBe('#121a16');
    expect(backdrop.before).toBeNull();
  });
});

describe('buildBackdropSvg', () => {
  it('embeds the background and pseudo layers in a foreignObject', () => {
    const backdrop: SurfaceBackdrop = {
      surface: { 'background-color': 'rgb(18, 26, 22)', 'background-image': 'radial-gradient(#fff, #000)' },
      before: { 'background-image': 'linear-gradient(red, blue)' },
      after: null,
      baseColor: 'rgb(18, 26, 22)',
    };
    const svg = buildBackdropSvg(backdrop, 320, 200);
    expect(svg).toContain('width="320" height="200"');
    expect(svg).toContain('foreignObject');
    expect(svg).toContain('rgb(18, 26, 22)');
    expect(svg).toContain('linear-gradient(red, blue)');
  });

  it('escapes attribute-breaking characters', () => {
    const svg = buildBackdropSvg({ surface: { 'background-image': 'url("evil")' }, before: null, after: null, baseColor: '#000' }, 10, 10);
    expect(svg).not.toContain('style="background-image:url("evil");"');
    expect(svg).toContain('&quot;evil&quot;');
  });
});

describe('drawSceneLayers', () => {
  it('composites the given layers in visual order', () => {
    const edges = makeCanvas();
    const labels = makeCanvas();
    const scene = drawSceneLayers({ labels, edges }, 4, 3);
    expect(scene.width).toBe(4);
    expect(scene.height).toBe(3);
    expect(fakeContext(scene).drawImage).toHaveBeenNthCalledWith(1, edges, 0, 0, 4, 3);
    expect(fakeContext(scene).drawImage).toHaveBeenNthCalledWith(2, labels, 0, 0, 4, 3);
  });

  it('tolerates missing layers', () => {
    expect(() => drawSceneLayers({ edges: undefined }, 4, 3)).not.toThrow();
  });
});

describe('composeSceneCapture', () => {
  it('paints the backdrop beneath the captured scene', () => {
    const backdrop = makeCanvas();
    const scene = makeCanvas();
    const output = composeSceneCapture({ backdrop, scene, pixelWidth: 4, pixelHeight: 3, baseColor: 'rgb(9, 9, 9)' });
    const context = fakeContext(output);
    expect(context.fillStyle).toBe('rgb(9, 9, 9)');
    expect(context.fillRect).toHaveBeenCalledWith(0, 0, 4, 3);
    // Backdrop first, then the scene on top.
    expect(context.drawImage).toHaveBeenNthCalledWith(1, backdrop, 0, 0, 4, 3);
    expect(context.drawImage).toHaveBeenNthCalledWith(2, scene, 0, 0, 4, 3);
  });

  it('uses the base color when the backdrop could not be rasterized', () => {
    const output = composeSceneCapture({ backdrop: null, scene: null, pixelWidth: 2, pixelHeight: 2, baseColor: 'rgb(18, 26, 22)' });
    const context = fakeContext(output);
    expect(context.fillStyle).toBe('rgb(18, 26, 22)');
    expect(context.drawImage).not.toHaveBeenCalled();
  });

  it('falls back to the default canvas color when the surface color is empty', () => {
    const output = composeSceneCapture({ backdrop: null, scene: null, pixelWidth: 2, pixelHeight: 2, baseColor: '' });
    expect(fakeContext(output).fillStyle).toBe('#121a16');
  });
});

describe('releaseCanvas', () => {
  it('shrinks a canvas to free its backing store', () => {
    const canvas = makeCanvas(400, 300);
    releaseCanvas(canvas);
    expect(canvas.width).toBe(1);
    expect(canvas.height).toBe(1);
    expect(() => releaseCanvas(null)).not.toThrow();
  });
});

describe('canvasToPng', () => {
  it('rejects when the canvas cannot be encoded', async () => {
    const canvas = makeCanvas();
    // jsdom has no canvas backend; make ensureBlobCalls are observable via a fake.
    vi.spyOn(canvas, 'toBlob').mockImplementation((callback: BlobCallback) => callback(null));
    await expect(canvasToPng(canvas)).rejects.toThrow('Could not create a screenshot.');
  });

  it('resolves with the produced blob', async () => {
    const canvas = makeCanvas();
    const blob = new Blob(['x'], { type: 'image/png' });
    vi.spyOn(canvas, 'toBlob').mockImplementation((callback: BlobCallback) => callback(blob));
    await expect(canvasToPng(canvas)).resolves.toBeInstanceOf(Blob);
  });
});

describe('screenshotFileName', () => {
  it('slugifies the seed and keeps a png extension', () => {
    expect(screenshotFileName('Alan Turing')).toBe('wikicrawl-Alan-Turing.png');
    expect(screenshotFileName('***')).toBe('wikicrawl-graph.png');
    expect(screenshotFileName('a'.repeat(200)).length).toBeLessThan(100);
  });
});

describe('triggerPngDownload', () => {
  it('revokes the object URL exactly once, even if cleanup and the timer both fire', () => {
    vi.useFakeTimers();
    const createObjectURL = vi.fn(() => 'blob:test');
    const revokeObjectURL = vi.fn();
    const appendLink = vi.fn();
    const removeLink = vi.fn();
    const blob = new Blob(['x'], { type: 'image/png' });
    const cleanup = triggerPngDownload(blob, 'graph.png', {
      createObjectURL,
      revokeObjectURL,
      appendLink,
      removeLink,
    });
    // Let the simulated download start.
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(removeLink).toHaveBeenCalled();
    cleanup();
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});
