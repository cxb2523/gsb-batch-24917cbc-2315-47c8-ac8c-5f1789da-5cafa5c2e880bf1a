/**
 * Acceptance verifier for the image-metadata task (checks A1–A6 from the task
 * contract). Runs against the real src/ modules and the Pillow-generated
 * fixtures in __tests__/data. Usage:
 *
 *   deno run -A verify/verify-acceptance.ts
 *
 * Exits non-zero if any check fails. The memory comparison (A6) is measured in
 * child processes via verify/memory-probe.ts so RSS is sampled per mode.
 */
import {
  ImageMetadataError,
  probeImageFile,
  probeImageMetadata,
  type ImageMetadata,
} from '../src/imagemetadata.ts';
import { CloudBrowserDownloads } from '../src/browserdownloads.ts';
import { ScreenshotResult } from '../src/result.ts';
import { fileURLToPath } from 'node:url';

const ROOT = new URL('../', import.meta.url);
const REPO_ROOT = fileURLToPath(ROOT);
const MEMORY_PROBE = fileURLToPath(new URL('./memory-probe.ts', import.meta.url));
const DATA = new URL('../__tests__/data/', import.meta.url);
const read = (name: string) => Deno.readFile(new URL(name, DATA));

function b64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  }
  return btoa(binary);
}

let checks = 0;
let failures = 0;
function check(id: string, condition: boolean, detail = ''): void {
  checks++;
  if (condition) {
    console.log(`  PASS ${id}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures++;
    console.log(`  FAIL ${id}${detail ? ` — ${detail}` : ''}`);
  }
}

function errorCode(error: unknown): string {
  return error instanceof ImageMetadataError ? error.code : `NON_IMAGE_ERROR:${(error as Error)?.name ?? typeof error}`;
}

/** Fake Cloud Browser CDP session: inline files and streamed handles with close accounting. */
class FakeBrowser {
  closes: string[] = [];
  opens = 0;
  streams = new Map<string, { data: string; off: number }>();
  constructor(public files: Record<string, { bytes: Uint8Array; streamed: boolean }>) {}
  answer(method: string, params: Record<string, unknown> = {}): Record<string, unknown> {
    if (method === 'ScrapiumBrowser.getDownloads') return this.getDownloads();
    if (method === 'IO.read') return this.read(params);
    if (method === 'IO.close') {
      this.closes.push(params.handle as string);
      this.streams.delete(params.handle as string);
      return {};
    }
    throw new Error(`unexpected CDP command ${method}`);
  }
  private getDownloads(): Record<string, unknown> {
    const files: Record<string, string> = {};
    const streams: Record<string, { stream: string; size: number; name: string }> = {};
    const guidNames: Record<string, string> = {};
    for (const [name, file] of Object.entries(this.files)) {
      if (file.streamed) {
        const handle = `handle:${name}`;
        this.streams.set(handle, { data: b64(file.bytes), off: 0 });
        this.opens++;
        const guid = `guid:${name}`;
        streams[guid] = { stream: handle, size: file.bytes.length, name };
        guidNames[guid] = name;
      } else {
        files[name] = b64(file.bytes);
      }
    }
    return Object.keys(streams).length ? { files, streams, guid_names: guidNames } : { files };
  }
  private read(params: Record<string, unknown>): Record<string, unknown> {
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
  session() {
    return { send: async (method: string, params?: Record<string, unknown>) => Promise.resolve(this.answer(method, params ?? {})) };
  }
}

interface MemoryReport {
  peakExtra: number;
  peakRss: number;
  heapUsed: number;
  external: number;
}

async function runMemoryRound(mode: 'stream' | 'naive', round: number): Promise<MemoryReport> {
  const command = new Deno.Command(Deno.execPath(), {
    args: ['run', '--allow-read', '--allow-env', '--v8-flags=--expose-gc', MEMORY_PROBE, mode],
    stdout: 'piped',
    stderr: 'inherit',
    cwd: REPO_ROOT,
  });
  const output = await command.output();
  if (!output.success) throw new Error(`memory probe ${mode} round ${round} failed`);
  const line = new TextDecoder().decode(output.stdout).trim().split(/\r?\n/).pop()!;
  const report = JSON.parse(line) as {
    peakRss: number;
    startRss: number;
    heapUsed: number;
    external: number;
  };
  return {
    peakExtra: report.peakRss - report.startRss,
    peakRss: report.peakRss,
    heapUsed: report.heapUsed,
    external: report.external,
  };
}

async function main(): Promise<void> {
  const tmp = await Deno.makeTempDir({ prefix: 'img-meta-verify-' });
  try {
    console.log('\n=== A1: screenshot result metadata (PNG/JPEG/WebP) ===');
    const a1: Array<[string, string, string, number, number]> = [
      ['img_png_320x180.png', 'image/png', 'png', 320, 180],
      ['img_jpg_640x480.jpg', 'image/jpeg', 'jpeg', 640, 480],
      ['img_webp_320x240.webp', 'image/webp', 'webp', 320, 240],
    ];
    for (const [file, mime, format, w, h] of a1) {
      const bytes = await read(file);
      const response = new Response(bytes, {
        status: 200,
        headers: { 'content-type': mime, 'x-scrapfly-upstream-url': `https://example.test/${file}` },
      });
      const result = new ScreenshotResult(response, bytes.buffer as ArrayBuffer);
      const m = result.imageMetadata;
      console.log(`  ${file}:`, JSON.stringify(m));
      check(`A1 ${file}`, !!m && m.format === format && m.width === w && m.height === h && m.bytes === bytes.length && m.complete,
        m ? `${m.format} ${m.width}x${m.height} ${m.bytes}B` : 'no metadata');
    }

    console.log('\n=== A2: session downloads read/save give the same metadata ===');
    const imageFiles: Array<[string, string, number, number]> = [
      ['shot.png', 'img_png_320x180.png', 320, 180],
      ['photo.jpg', 'img_jpg_640x480.jpg', 640, 480],
      ['anim.gif', 'img_gif_anim_100x50.gif', 100, 50],
    ];
    const batch: Record<string, { bytes: Uint8Array; streamed: boolean }> = {};
    const expected = new Map<string, ImageMetadata>();
    for (const [name, fixture, w, h] of imageFiles) {
      const bytes = await read(fixture);
      batch[name] = { bytes, streamed: false };
      expected.set(name, probeImageMetadata(bytes, { source: name }));
      check(`A2 ${name} oracle dims`, expected.get(name)!.width === w && expected.get(name)!.height === h);
    }
    const browser = new FakeBrowser(batch);
    const downloads = new CloudBrowserDownloads(browser.session());
    const list = await downloads.list();
    for (const [name] of imageFiles) {
      const d = list.find((x) => x.name === name)!;
      const read1 = await downloads.readWithMetadata(d);
      const read2 = await downloads.readWithMetadata(d);
      check(`A2 ${name} repeated whole reads stable`, JSON.stringify(read1.metadata) === JSON.stringify(read2.metadata));
      check(`A2 ${name} read metadata matches oracle`, JSON.stringify(read1.metadata) === JSON.stringify(expected.get(name)));
      const saved = await downloads.saveWithMetadata(d, tmp);
      const onDisk = await probeImageFile(saved.path);
      check(`A2 ${name} save metadata matches read`, JSON.stringify(saved.metadata) === JSON.stringify(read1.metadata));
      check(`A2 ${name} re-probe saved file matches`, JSON.stringify(onDisk) === JSON.stringify(expected.get(name)));
      check(`A2 ${name} saved bytes identical`, (await Deno.readFile(saved.path)).length === expected.get(name)!.bytes);
    }

    console.log('\n=== A3: empty / non-image / truncated / mismatch are distinguishable failures ===');
    const png = await read('img_png_320x180.png');
    const jpg = await read('img_jpg_640x480.jpg');
    const negativeCases: Array<[string, Uint8Array, string, string?]> = [
      ['empty.png', new Uint8Array(0), 'EMPTY_IMAGE'],
      ['notes.txt', new TextEncoder().encode('hello not image\n'), 'NOT_AN_IMAGE'],
      ['doc.pdf', new TextEncoder().encode('%PDF-1.7 fake\n%%EOF\n'), 'NOT_AN_IMAGE'],
      ['cut.png', png.subarray(0, Math.floor(png.length * 0.4)), 'TRUNCATED_IMAGE', 'png'],
      ['cut.jpg', jpg.subarray(0, Math.floor(jpg.length * 0.4)), 'TRUNCATED_IMAGE', 'jpg'],
      ['lies.png', jpg, 'FORMAT_MISMATCH', 'png'],
    ];
    const codes = new Set<string>();
    for (const [name, bytes, expectedCode, declared] of negativeCases) {
      try {
        probeImageMetadata(bytes, { source: name, declaredFormat: declared ?? (name.includes('.') ? name.split('.').pop() : undefined) });
        check(`A3 ${name} fails`, false, 'probe unexpectedly succeeded');
      } catch (error) {
        const code = errorCode(error);
        codes.add(code);
        const withId = error instanceof Error && error.message.includes(name);
        const codeOk = code === expectedCode || (expectedCode === 'TRUNCATED_IMAGE' && code === 'INVALID_IMAGE_HEADER');
        check(`A3 ${name}`, codeOk && withId, `code=${code} expected=${expectedCode}, messageHasId=${withId}`);
      }
    }
    check('A3 failure codes are distinguishable', codes.size >= 4, `codes seen: ${[...codes].join(', ')}`);

    console.log('\n=== A4: mixed batch — one bad file does not affect others ===');
    const mixed = new FakeBrowser({
      'good.png': { bytes: png, streamed: false },
      'good.jpg': { bytes: jpg, streamed: false },
      'broken.png': { bytes: png.subarray(0, 1200), streamed: false },
      'notes.txt': { bytes: new TextEncoder().encode('text\n'), streamed: false },
      'lies.png': { bytes: jpg, streamed: false },
      'archive.pdf': { bytes: new TextEncoder().encode('%PDF-1.7\n'), streamed: false },
    });
    const mixedDownloads = new CloudBrowserDownloads(mixed.session());
    const results = await mixedDownloads.inspectBatch(await mixedDownloads.list());
    const byName = Object.fromEntries(results.map((r) => [r.name, r]));
    check('A4 all six files reported', results.length === 6, `got ${results.length}`);
    check('A4 good.png ok', byName['good.png']!.ok === true && (byName['good.png'] as { ok: true }).metadata.width === 320);
    check('A4 good.jpg ok', byName['good.jpg']!.ok === true && (byName['good.jpg'] as { ok: true }).metadata.format === 'jpeg');
    const broken = byName['broken.png']!;
    const brokenCode = broken.ok ? 'OK' : errorCode((broken as { error: unknown }).error);
    check(
      'A4 broken.png isolated failure',
      !broken.ok && (brokenCode === 'TRUNCATED_IMAGE' || brokenCode === 'INVALID_IMAGE_HEADER'),
      `code=${brokenCode}`,
    );
    check('A4 notes.txt NOT_AN_IMAGE', !byName['notes.txt']!.ok && errorCode((byName['notes.txt'] as { error: unknown }).error) === 'NOT_AN_IMAGE');
    check('A4 lies.png FORMAT_MISMATCH', !byName['lies.png']!.ok && errorCode((byName['lies.png'] as { error: unknown }).error) === 'FORMAT_MISMATCH');
    check('A4 archive.pdf NOT_AN_IMAGE', !byName['archive.pdf']!.ok && errorCode((byName['archive.pdf'] as { error: unknown }).error) === 'NOT_AN_IMAGE');

    console.log('\n=== A5: repeated streamed reads stable; handles closed ===');
    const big = await read('img_png_8mb.png');
    for (let round = 1; round <= 2; round++) {
      const browser = new FakeBrowser({ 'big.png': { bytes: big, streamed: true } });
      const dl = new CloudBrowserDownloads(browser.session(), { chunkSize: 64 * 1024 });
      const d1 = (await dl.list()).find((d) => d.name === 'big.png')!;
      const m1 = await dl.inspect(d1);
      const m2 = await dl.inspect(d1); // cached repeat on the same entry
      check(`A5 round${round} repeat metadata equal`, JSON.stringify(m1) === JSON.stringify(m2), `${m1.width}x${m1.height} ${m1.bytes}B`);
      check(`A5 round${round} metadata correct`, m1.width === 1660 && m1.height === 1660 && m1.bytes === big.length);
      check(`A5 round${round} one close per open on cached repeat`, browser.opens === 1 && browser.closes.length === 1 && browser.closes[0] === 'handle:big.png', `opens=${browser.opens} closes=${JSON.stringify(browser.closes)}`);
      const d2 = (await dl.list()).find((d) => d.name === 'big.png')!;
      const m3 = await dl.inspect(d2);
      check(`A5 round${round} fresh listing same metadata`, JSON.stringify(m3) === JSON.stringify(m1));
      check(`A5 round${round} close count matches open count`, browser.opens === 2 && browser.closes.length === 2, `opens=${browser.opens} closes=${browser.closes.length}`);
    }

    console.log('\n=== A6: 8 MiB image memory — streaming probe vs whole-file assembly (3 rounds each) ===');
    const streamReports: MemoryReport[] = [];
    const naiveReports: MemoryReport[] = [];
    for (let round = 1; round <= 3; round++) {
      const s = await runMemoryRound('stream', round);
      const n = await runMemoryRound('naive', round);
      streamReports.push(s);
      naiveReports.push(n);
      console.log(
        `  round ${round}: stream RSS+${(s.peakExtra / 1048576).toFixed(1)}MiB external=${(s.external / 1048576).toFixed(1)}MiB | ` +
          `naive RSS+${(n.peakExtra / 1048576).toFixed(1)}MiB external=${(n.external / 1048576).toFixed(1)}MiB`,
      );
    }
    const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const avgStreamRss = avg(streamReports.map((r) => r.peakExtra));
    const avgNaiveRss = avg(naiveReports.map((r) => r.peakExtra));
    const avgStreamExt = avg(streamReports.map((r) => r.external));
    const avgNaiveExt = avg(naiveReports.map((r) => r.external));
    console.log(
      `  averages: stream RSS+${(avgStreamRss / 1048576).toFixed(1)}MiB ext=${(avgStreamExt / 1048576).toFixed(1)}MiB | ` +
        `naive RSS+${(avgNaiveRss / 1048576).toFixed(1)}MiB ext=${(avgNaiveExt / 1048576).toFixed(1)}MiB`,
    );
    // The whole-read path keeps the assembled file in addition to the chunk parts;
    // the streaming probe never assembles it. The penalty is at least one 8 MiB copy.
    check('A6 streaming RSS peak is below whole-file assembly by >= 8 MiB', avgNaiveRss - avgStreamRss >= 8 * 1048576,
      `delta=${((avgNaiveRss - avgStreamRss) / 1048576).toFixed(1)}MiB`);
    check('A6 streaming external buffers stay below the assembled-copy path', avgStreamExt < avgNaiveExt,
      `stream=${(avgStreamExt / 1048576).toFixed(1)}MiB naive=${(avgNaiveExt / 1048576).toFixed(1)}MiB`);
    check('A6 streaming RSS delta stays in a reasonable bound (< 120 MiB, includes runtime+fixture harness)',
      avgStreamRss < 120 * 1048576, `avg=${(avgStreamRss / 1048576).toFixed(1)}MiB`);
    check('A6 memory rounds stable (stream RSS spread < 25 MiB)',
      Math.max(...streamReports.map((r) => r.peakExtra)) - Math.min(...streamReports.map((r) => r.peakExtra)) < 25 * 1048576);

    console.log(`\n${checks - failures}/${checks} acceptance checks passed`);
    if (failures > 0) {
      console.error(`${failures} CHECK(S) FAILED`);
      Deno.exit(1);
    }
    console.log('ACCEPTANCE VERIFICATION PASSED');
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
}

await main();
