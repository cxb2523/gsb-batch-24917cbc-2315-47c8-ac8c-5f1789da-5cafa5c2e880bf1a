/**
 * Memory probe for A6: processes the 8 MiB PNG either through the bounded-memory
 * streaming `inspect` path (`stream`) or through the legacy whole-file
 * `readWithMetadata` assembly (`naive`), sampling RSS and printing one JSON
 * report on stdout. Spawned as a child process by verify-acceptance.ts so each
 * mode starts from a clean V8 isolate.
 *
 *   deno run --allow-read --allow-env verify/memory-probe.ts stream
 *   deno run --allow-read --allow-env verify/memory-probe.ts naive
 */
import { CloudBrowserDownloads } from '../src/browserdownloads.ts';

const mode = Deno.args[0] === 'naive' ? 'naive' : 'stream';
const FIXTURE = new URL('../__tests__/data/img_png_8mb.png', import.meta.url);
const CHUNK_B64 = mode === 'stream' ? 64 * 1024 : 8 * 1024 * 1024;

const startRss = Deno.memoryUsage().rss;
const big = await Deno.readFile(FIXTURE);

function b64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  }
  return btoa(binary);
}

class FakeBrowser {
  closes: string[] = [];
  streams = new Map<string, { data: string; off: number }>();
  constructor(private data: string) {}
  answer(method: string, params: Record<string, unknown> = {}): Record<string, unknown> {
    if (method === 'ScrapiumBrowser.getDownloads') {
      this.streams.set('handle:big.png', { data: this.data, off: 0 });
      return {
        streams: { 'guid:big': { stream: 'handle:big.png', size: big.length, name: 'big.png' } },
        guid_names: { 'guid:big': 'big.png' },
        files: {},
      };
    }
    if (method === 'IO.read') {
      const stream = this.streams.get(params.handle as string);
      if (!stream) throw new Error(`Invalid stream handle: ${params.handle}`);
      let size = Math.min((params.size as number) || 4 * 1024 * 1024, 32 * 1024 * 1024);
      size -= size % 4;
      const start = stream.off;
      const end = Math.min(start + size, stream.data.length);
      stream.off = end;
      const eof = end >= stream.data.length;
      if (eof) this.streams.delete(params.handle as string);
      return { data: stream.data.slice(start, end), base64Encoded: true, eof };
    }
    if (method === 'IO.close') {
      this.closes.push(params.handle as string);
      this.streams.delete(params.handle as string);
      return {};
    }
    throw new Error(`unexpected command ${method}`);
  }
  session() {
    return { send: async (method: string, params?: Record<string, unknown>) => Promise.resolve(this.answer(method, params ?? {})) };
  }
}

const samples: number[] = [];
const sampler = setInterval(() => samples.push(Deno.memoryUsage().rss), 2);

const browser = new FakeBrowser(b64(big));
const downloads = new CloudBrowserDownloads(browser.session(), { chunkSize: CHUNK_B64 });
const download = (await downloads.list()).find((d) => d.name === 'big.png')!;

let meta;
if (mode === 'stream') {
  meta = await downloads.inspect(download);
} else {
  // The whole-read path keeps the assembled copy alive until the report is printed.
  const whole = await downloads.readWithMetadata(download);
  meta = whole.metadata;
  (globalThis as { __keep?: Uint8Array }).__keep = whole.bytes;
}

// Let any lazy GC/heap accounting settle, then stop sampling.
await new Promise((resolve) => setTimeout(resolve, 80));
clearInterval(sampler);

// When launched with --v8-flags=--expose-gc, force a collection so the final
// counters reflect live retained buffers rather than not-yet-collected garbage.
(globalThis as { gc?: () => void }).gc?.();

const usage = Deno.memoryUsage();
const peakRss = Math.max(usage.rss, ...samples);
console.log(
  JSON.stringify({
    mode,
    width: meta.width,
    height: meta.height,
    bytes: meta.bytes,
    closes: browser.closes.length,
    startRss,
    peakRss,
    rss: usage.rss,
    heapUsed: usage.heapUsed,
    heapTotal: usage.heapTotal,
    external: usage.external,
    samples: samples.length,
  }),
);
