/**
 * Tests for content-based image metadata: the standalone probe, the streaming
 * chunk parser equivalence, and CloudBrowserDownloads integration
 * (mixed-batch isolation, repeated streamed reads, handle release).
 *
 * Fixtures under __tests__/data are real images generated with Pillow by
 * verify/make_fixtures.py; their dimensions/formats are independently known.
 */
import {
  type ImageMetadata,
  ImageMetadataError,
  probeImageFile,
  probeImageMetadata,
  probeImageStream,
  tryProbeImageMetadata,
} from '../src/imagemetadata.ts';
import { type BrowserDownload, CloudBrowserDownloads, parseDownloads } from '../src/browserdownloads.ts';
import { assert, assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';

const dataUrl = new URL('./data/', import.meta.url);
const readFixture = (name: string): Promise<Uint8Array> => Deno.readFile(new URL(name, dataUrl));

function b64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  }
  return btoa(binary);
}

/** Chunk an in-memory image into fixed-size raw chunks to exercise the streaming parser. */
function chunked(bytes: Uint8Array, chunkSize: number): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]() {
      let offset = 0;
      return {
        async next() {
          if (offset >= bytes.length) return { done: true as const, value: undefined };
          const chunk = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
          offset += chunk.length;
          return { done: false as const, value: chunk };
        },
      };
    },
  };
}

interface FixtureExpectation {
  file: string;
  format: ImageMetadata['format'];
  width: number;
  height: number;
  bytes: number;
  animated?: boolean;
}

const FIXTURES: FixtureExpectation[] = [
  { file: 'img_png_1x1.png', format: 'png', width: 1, height: 1, bytes: 69 },
  { file: 'img_png_320x180.png', format: 'png', width: 320, height: 180, bytes: 4639 },
  { file: 'img_jpg_640x480.jpg', format: 'jpeg', width: 640, height: 480, bytes: 160344 },
  { file: 'img_webp_320x240.webp', format: 'webp', width: 320, height: 240, bytes: 3708 },
  { file: 'img_webp_lossless_160x120.webp', format: 'webp', width: 160, height: 120, bytes: 2502 },
  { file: 'img_gif_100x50.gif', format: 'gif', width: 100, height: 50, bytes: 3340 },
  { file: 'img_gif_anim_100x50.gif', format: 'gif', width: 100, height: 50, bytes: 471, animated: true },
  { file: 'img_bmp_80x60.bmp', format: 'bmp', width: 80, height: 60, bytes: 14454 },
  { file: 'img_tiff_200x120.tiff', format: 'tiff', width: 200, height: 120, bytes: 50832 },
  { file: 'img_svg_240x120.svg', format: 'svg', width: 240, height: 120, bytes: 304 },
  { file: 'img_png_8mb.png', format: 'png', width: 1660, height: 1660, bytes: 8723484 },
];

Deno.test('image metadata: every fixture reports content format, dimensions and exact byte count', async () => {
  for (const expected of FIXTURES) {
    const bytes = await readFixture(expected.file);
    const meta = probeImageMetadata(bytes, { source: expected.file });
    assertEquals(meta.format, expected.format, `${expected.file} format`);
    assertEquals(meta.width, expected.width, `${expected.file} width`);
    assertEquals(meta.height, expected.height, `${expected.file} height`);
    assertEquals(meta.bytes, expected.bytes, `${expected.file} bytes`);
    assertEquals(meta.complete, true, `${expected.file} complete`);
    assertEquals(meta.animated, expected.animated ?? false, `${expected.file} animated`);
    // MIME and extension are the canonical companions of the format.
    assert(meta.mime.startsWith('image/'), `${expected.file} mime ${meta.mime}`);
    assert(meta.extension.length > 0, `${expected.file} extension`);
  }
});

Deno.test('image metadata: streaming parser matches the buffer parser at every chunk boundary', async () => {
  // Tiny chunk sizes on the small fixtures prove boundary handling; the 8MB
  // fixture uses realistic blocks to keep the suite fast.
  for (const expected of FIXTURES) {
    const bytes = await readFixture(expected.file);
    const buffered = probeImageMetadata(bytes, { source: expected.file });
    const sizes = expected.bytes > 1_000_000 ? [4096, 65536, 262144] : [1, 2, 3, 7, 64, 4096, 65536];
    for (const chunkSize of sizes) {
      const streamed = await probeImageStream(chunked(bytes, chunkSize), { source: expected.file });
      assertEquals(streamed, buffered, `${expected.file} at chunkSize ${chunkSize}`);
    }
    const fromFile = await probeImageFile(new URL(expected.file, dataUrl), {
      source: expected.file,
    });
    assertEquals(fromFile, buffered, `${expected.file} via probeImageFile`);
  }
});

Deno.test('image metadata: empty, non-image and unsupported content give distinct errors', async () => {
  const empty = new Uint8Array(0);
  try {
    probeImageMetadata(empty, { source: 'empty.png' });
    throw new Error('expected EMPTY_IMAGE');
  } catch (error) {
    assert(error instanceof ImageMetadataError);
    assertEquals(error.code, 'EMPTY_IMAGE');
    assert(error.message.includes('empty.png'), 'message carries the source identifier');
  }

  for (
    const [name, content, code] of [
      ['notes.txt', new TextEncoder().encode('plain text, not an image\n'), 'NOT_AN_IMAGE'],
      ['doc.pdf', new TextEncoder().encode('%PDF-1.7\n%%EOF\n'), 'NOT_AN_IMAGE'],
      ['payload.json', new TextEncoder().encode('{"error":true}\n'), 'NOT_AN_IMAGE'],
    ] as const
  ) {
    try {
      probeImageMetadata(content, { source: name });
      throw new Error(`${name}: expected ${code}`);
    } catch (error) {
      assert(error instanceof ImageMetadataError, `${name} is ImageMetadataError`);
      assertEquals(error.code, code, `${name} code`);
      assert(error.message.includes(name), `${name} message includes file id`);
    }
    const outcome = tryProbeImageMetadata(content, { source: name });
    assertEquals(outcome.ok, false);
    if (!outcome.ok) assertEquals(outcome.error.code, code);
  }

  // A recognised but unparsed encoding is its own distinguishable failure.
  const avifLike = new Uint8Array([
    0,
    0,
    0,
    0x1c,
    0x66,
    0x74,
    0x79,
    0x70,
    0x61,
    0x76,
    0x69,
    0x66,
    ...new Uint8Array(20),
  ]);
  try {
    probeImageMetadata(avifLike, { source: 'shot.avif' });
    throw new Error('expected UNSUPPORTED_IMAGE_FORMAT');
  } catch (error) {
    assert(error instanceof ImageMetadataError);
    assertEquals(error.code, 'UNSUPPORTED_IMAGE_FORMAT');
  }
});

Deno.test('image metadata: truncated containers fail with TRUNCATED/INVALID and the file id', async () => {
  const cases: Array<[string, string, number[]]> = [
    ['img_png_320x180.png', 'cut.png', [10, 30, 100, 1200]],
    ['img_jpg_640x480.jpg', 'cut.jpg', [100, 1000, 80_000]],
    ['img_webp_320x240.webp', 'cut.webp', [20, 100, 1500]],
    ['img_gif_100x50.gif', 'cut.gif', [20, 200, 1500]],
  ];
  for (const [fixture, name, cuts] of cases) {
    const bytes = await readFixture(fixture);
    for (const cut of cuts) {
      const truncated = bytes.subarray(0, Math.min(cut, bytes.length - 1));
      try {
        probeImageMetadata(truncated, { source: name, declaredFormat: name.split('.')[1] });
        throw new Error(`${name}@${cut}: expected a truncation failure`);
      } catch (error) {
        assert(error instanceof ImageMetadataError, `${name}@${cut} is ImageMetadataError`);
        assert(
          error.code === 'TRUNCATED_IMAGE' || error.code === 'INVALID_IMAGE_HEADER',
          `${name}@${cut} code=${error.code}`,
        );
        assert(error.message.includes(name), `${name}@${cut} message includes file id: ${error.message}`);
      }
      // The streaming path must reject the same truncated bytes with the same category.
      const streamError = await assertRejects(
        () => probeImageStream(chunked(truncated, 37), { source: name }),
        ImageMetadataError,
      );
      assert(
        streamError.code === 'TRUNCATED_IMAGE' || streamError.code === 'INVALID_IMAGE_HEADER',
        `${name}@${cut} stream code=${streamError.code}`,
      );
      assert(streamError.message.includes(name), `${name}@${cut} stream message includes file id`);
    }
  }
});

Deno.test('image metadata: declared format/dimensions/bytes are checked against content', async () => {
  const jpg = await readFixture('img_jpg_640x480.jpg');
  const png = await readFixture('img_png_320x180.png');

  // JPEG content carrying a PNG declaration (extension or content-type) is a mismatch.
  for (const declared of ['png', '.png', 'image/png', 'text/plain']) {
    if (declared === 'text/plain') continue; // unknown image declaration is ignored, content wins
    try {
      probeImageMetadata(jpg, { source: 'lies.png', declaredFormat: declared });
      throw new Error(`declared ${declared}: expected FORMAT_MISMATCH`);
    } catch (error) {
      assert(error instanceof ImageMetadataError);
      assertEquals(error.code, 'FORMAT_MISMATCH', `declared=${declared}`);
      assertEquals(error.declared, 'png');
      assertEquals(error.actual, 'jpeg');
    }
  }
  // A matching declaration (including the MIME form of JPEG) is accepted.
  assertEquals(probeImageMetadata(jpg, { declaredFormat: 'image/jpeg' }).format, 'jpeg');
  assertEquals(probeImageMetadata(jpg, { declaredFormat: 'jpg' }).format, 'jpeg');
  // An unknown declaration like application/octet-stream never overrides content.
  assertEquals(probeImageMetadata(jpg, { declaredFormat: 'application/octet-stream' }).format, 'jpeg');

  try {
    probeImageMetadata(png, { expectedWidth: 321, expectedHeight: 180 });
    throw new Error('expected DIMENSION_MISMATCH');
  } catch (error) {
    assert(error instanceof ImageMetadataError);
    assertEquals(error.code, 'DIMENSION_MISMATCH');
    assertEquals(error.declared, 321);
    assertEquals(error.actual, 320);
  }
  try {
    probeImageMetadata(png, { expectedBytes: png.length + 1 });
    throw new Error('expected SIZE_MISMATCH');
  } catch (error) {
    assert(error instanceof ImageMetadataError);
    assertEquals(error.code, 'SIZE_MISMATCH');
  }
  // Matching expectations pass.
  const meta = probeImageMetadata(png, {
    expectedWidth: 320,
    expectedHeight: 180,
    expectedBytes: png.length,
  });
  assertEquals(meta.width, 320);
});

// ---------------------------------------------------------------------------
// CloudBrowserDownloads integration
// ---------------------------------------------------------------------------

type Params = Record<string, unknown>;

/** Minimal Cloud Browser CDP side for mixed inline batches and streamed handles. */
class FakeDownloadBrowser {
  calls: Array<[string, Params]> = [];
  closes: string[] = [];
  opens = 0;
  streams = new Map<string, { data: string; off: number }>();

  constructor(public files: Record<string, { bytes: Uint8Array; streamed: boolean }>) {}

  answer(method: string, params: Params = {}): Params {
    this.calls.push([method, params]);
    if (method === 'ScrapiumBrowser.getDownloads') return this.getDownloads();
    if (method === 'IO.read') return this.read(params);
    if (method === 'IO.close') {
      this.closes.push(params.handle as string);
      this.streams.delete(params.handle as string);
      return {};
    }
    throw new Error(`unexpected CDP command ${method}`);
  }

  private getDownloads(): Params {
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
    return Object.keys(streams).length > 0 ? { files, streams, guid_names: guidNames } : { files };
  }

  private read(params: Params): Params {
    const stream = this.streams.get(params.handle as string);
    if (stream === undefined) throw new Error(`Invalid stream handle: ${params.handle}`);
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
    return { send: async (method: string, params?: Params) => Promise.resolve(this.answer(method, params ?? {})) };
  }

  readSizes(): number[] {
    return this.calls.filter(([method]) => method === 'IO.read').map(([, p]) => p.size as number);
  }
}

Deno.test('downloads.inspectBatch: one坏 file does not affect the other files in a mixed batch', async () => {
  const png = await readFixture('img_png_320x180.png');
  const jpg = await readFixture('img_jpg_640x480.jpg');
  const truncatedPng = png.subarray(0, 1200);
  const text = new TextEncoder().encode('just a text file\n');
  const browser = new FakeDownloadBrowser({
    'good.png': { bytes: png, streamed: false },
    'good.jpg': { bytes: jpg, streamed: false },
    'broken.png': { bytes: truncatedPng, streamed: false },
    'notes.txt': { bytes: text, streamed: false },
    'lies.png': { bytes: jpg, streamed: false }, // JPEG content with a .png name
  });
  const downloads = new CloudBrowserDownloads(browser.session());
  const listed = await downloads.list();
  assertEquals(listed.length, 5);

  const results = await downloads.inspectBatch(listed);
  assertEquals(results.length, 5);
  const byName = Object.fromEntries(results.map((r) => [r.name, r]));

  const goodPng = byName['good.png']!;
  assert(goodPng.ok, 'good.png should inspect');
  if (goodPng.ok) {
    assertEquals(goodPng.metadata.format, 'png');
    assertEquals(goodPng.metadata.width, 320);
    assertEquals(goodPng.metadata.height, 180);
    assertEquals(goodPng.metadata.bytes, png.length);
  }

  const goodJpg = byName['good.jpg']!;
  assert(goodJpg.ok, 'good.jpg should inspect');
  if (goodJpg.ok) {
    assertEquals(goodJpg.metadata.format, 'jpeg');
    assertEquals(goodJpg.metadata.width, 640);
    assertEquals(goodJpg.metadata.height, 480);
    assertEquals(goodJpg.metadata.bytes, jpg.length);
  }

  const broken = byName['broken.png']!;
  assert(!broken.ok, 'broken.png must fail');
  if (!broken.ok) {
    assert(broken.error instanceof ImageMetadataError);
    const code = (broken.error as ImageMetadataError).code;
    assert(code === 'TRUNCATED_IMAGE' || code === 'INVALID_IMAGE_HEADER', `broken code=${code}`);
    assert((broken.error as Error).message.includes('broken.png'));
  }

  const notes = byName['notes.txt']!;
  assert(!notes.ok, 'notes.txt must fail as non-image');
  if (!notes.ok) {
    assert(notes.error instanceof ImageMetadataError);
    assertEquals((notes.error as ImageMetadataError).code, 'NOT_AN_IMAGE');
    assert((notes.error as Error).message.includes('notes.txt'));
  }

  const lies = byName['lies.png']!;
  assert(!lies.ok, 'lies.png must fail format mismatch');
  if (!lies.ok) {
    assert(lies.error instanceof ImageMetadataError);
    assertEquals((lies.error as ImageMetadataError).code, 'FORMAT_MISMATCH');
    assert((lies.error as Error).message.includes('lies.png'));
  }
});

Deno.test('downloads.saveAllWithMetadata: saves good images with metadata and isolates bad files', async () => {
  const png = await readFixture('img_png_320x180.png');
  const jpg = await readFixture('img_jpg_640x480.jpg');
  const dir = await Deno.makeTempDir();
  try {
    const browser = new FakeDownloadBrowser({
      'shot.png': { bytes: png, streamed: false },
      'photo.jpg': { bytes: jpg, streamed: false },
      'bad.png': { bytes: png.subarray(0, 400), streamed: false },
      'readme.txt': { bytes: new TextEncoder().encode('hello'), streamed: false },
    });
    const downloads = new CloudBrowserDownloads(browser.session());
    const results = await downloads.saveAllWithMetadata(dir);
    assertEquals(results.length, 4);
    const byName = Object.fromEntries(results.map((r) => [r.name, r]));

    const shot = byName['shot.png']!;
    assert(shot.ok);
    if (shot.ok) {
      assertEquals(shot.metadata.width, 320);
      assertEquals(shot.metadata.height, 180);
      // The saved file, probed independently from disk, gives the same metadata.
      const onDisk = await probeImageFile(`${dir}/shot.png`);
      assertEquals(onDisk, shot.metadata);
      assertEquals(await Deno.readFile(`${dir}/shot.png`), png);
    }
    const photo = byName['photo.jpg']!;
    assert(photo.ok);
    if (photo.ok) {
      assertEquals(photo.metadata.format, 'jpeg');
      assertEquals(photo.metadata.width, 640);
      assertEquals(photo.metadata.height, 480);
    }
    assert(!byName['bad.png']!.ok);
    assert(!byName['readme.txt']!.ok);

    // readWithMetadata gives the same information after a whole read.
    const listed = await downloads.list();
    const shotDownload = listed.find((d) => d.name === 'shot.png')!;
    const read = await downloads.readWithMetadata(shotDownload);
    assertEquals(read.metadata, probeImageMetadata(png, { source: 'shot.png' }));
    assertEquals(read.bytes.length, png.length);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('downloads.inspect: repeated inspection of one streamed download is stable and closes the handle once', async () => {
  const big = await readFixture('img_png_8mb.png');
  const browser = new FakeDownloadBrowser({ 'big.png': { bytes: big, streamed: true } });
  const downloads = new CloudBrowserDownloads(browser.session(), { chunkSize: 64 * 1024 });

  const firstList = await downloads.list();
  const bigDownload: BrowserDownload = firstList.find((d) => d.name === 'big.png')!;
  assert(bigDownload.stream !== undefined, 'large image is served as a stream handle');
  assertEquals(bigDownload.size, big.length);

  const meta1 = await downloads.inspect(bigDownload);
  const meta2 = await downloads.inspect(bigDownload); // cached: same object, handle already consumed
  assertEquals(meta1, meta2);
  assertEquals(meta1.format, 'png');
  assertEquals(meta1.width, 1660);
  assertEquals(meta1.height, 1660);
  assertEquals(meta1.bytes, big.length);
  // One listing/open and one close for the repeated inspections of the same entry.
  assertEquals(browser.opens, 1);
  assertEquals(browser.closes, ['handle:big.png']);
  assert(browser.readSizes().every((size) => size === 65536), 'reads use the rounded chunk size');

  // A fresh listing reopens the stream (as a new batch would): metadata stays identical,
  // and close count matches open count across both cycles (no leaked handles).
  const secondList = await downloads.list();
  const bigDownload2 = secondList.find((d) => d.name === 'big.png')!;
  const meta3 = await downloads.inspect(bigDownload2);
  assertEquals(meta3, meta1);
  assertEquals(browser.opens, 2);
  assertEquals(browser.closes, ['handle:big.png', 'handle:big.png']);
});

Deno.test('downloads.inspect: a truncated streamed image fails and still closes its handle', async () => {
  const png = await readFixture('img_png_320x180.png');
  const broken = png.subarray(0, 2000);
  const browser = new FakeDownloadBrowser({ 'cut.png': { bytes: broken, streamed: true } });
  const downloads = new CloudBrowserDownloads(browser.session(), { chunkSize: 1024 * 1024 });
  const download = (await downloads.list()).find((d) => d.name === 'cut.png')!;

  await assertRejects(
    () => downloads.inspect(download),
    ImageMetadataError,
    'cut.png',
  );
  assertEquals(browser.closes, ['handle:cut.png']);
});

Deno.test('parseDownloads still shapes streamed and inline batches as before', () => {
  const parsed = parseDownloads({
    files: { 'a.png': b64(new Uint8Array([1, 2, 3])) },
  });
  assertEquals(parsed.map((d) => d.name), ['a.png']);
  assertEquals(parsed[0]!.size, 3);
});

Deno.test('image metadata: JPEG marker fill bytes (extra 0xFF) are tolerated by buffer and stream', async () => {
  const jpg = await readFixture('img_jpg_640x480.jpg');
  // Insert an extra 0xFF fill byte right after the SOI marker (FF D8) and before
  // the APP0 marker prefix (FF E0): FF D8 FF FF E0 ...
  const filled = new Uint8Array(jpg.length + 1);
  filled.set(jpg.subarray(0, 3), 0); // FF D8 FF (the original APP0 prefix)
  filled[3] = 0xff; // extra fill byte
  filled.set(jpg.subarray(3), 4); // E0 ... remainder
  const buffered = probeImageMetadata(filled, { source: 'filled.jpg' });
  assertEquals(buffered.format, 'jpeg');
  assertEquals(buffered.width, 640);
  assertEquals(buffered.height, 480);
  const streamed = await probeImageStream(chunked(filled, 13), { source: 'filled.jpg' });
  assertEquals(streamed, buffered);
});

Deno.test('downloads.inspect: a streamed non-image fails early and still closes its handle', async () => {
  const text = new TextEncoder().encode('this is plain text served as a streamed download\n');
  const browser = new FakeDownloadBrowser({ 'notes.txt': { bytes: text, streamed: true } });
  const downloads = new CloudBrowserDownloads(browser.session(), { chunkSize: 4096 });
  const download = (await downloads.list()).find((d) => d.name === 'notes.txt')!;

  const error = await assertRejects(() => downloads.inspect(download), ImageMetadataError);
  assertEquals(error.code, 'NOT_AN_IMAGE');
  assert(error.message.includes('notes.txt'));
  assertEquals(browser.opens, 1);
  assertEquals(browser.closes, ['handle:notes.txt']);
});
