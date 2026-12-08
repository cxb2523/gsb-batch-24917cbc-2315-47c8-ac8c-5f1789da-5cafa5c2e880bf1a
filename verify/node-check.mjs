// Node-runtime smoke/acceptance check for the image metadata feature.
// Run with Node >= 24 (native TypeScript type stripping):
//   "C:\Program Files\nodejs\node.exe" verify/node-check.mjs
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  probeImageMetadata,
  probeImageStream,
  ImageMetadataError,
} from '../src/imagemetadata.ts';
import { CloudBrowserDownloads } from '../src/browserdownloads.ts';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, '..', '__tests__', 'data');
let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!cond) failures++;
};

const expectations = {
  'img_png_320x180.png': ['png', 320, 180],
  'img_jpg_640x480.jpg': ['jpeg', 640, 480],
  'img_webp_320x240.webp': ['webp', 320, 240],
  'img_gif_anim_100x50.gif': ['gif', 100, 50],
  'img_bmp_80x60.bmp': ['bmp', 80, 60],
  'img_tiff_200x120.tiff': ['tiff', 200, 120],
  'img_svg_240x120.svg': ['svg', 240, 120],
};

for (const [file, [format, w, h]] of Object.entries(expectations)) {
  const bytes = new Uint8Array(await readFile(join(dataDir, file)));
  const meta = probeImageMetadata(bytes, { source: file });
  check(`node buffer ${file}`, meta.format === format && meta.width === w && meta.height === h && meta.bytes === bytes.length,
    `${meta.format} ${meta.width}x${meta.height}`);

  // Chunked streaming equivalence with 1234-byte chunks.
  const stream = {
    [Symbol.asyncIterator]() {
      let off = 0;
      return {
        async next() {
          if (off >= bytes.length) return { done: true, value: undefined };
          const chunk = bytes.subarray(off, Math.min(off + 1234, bytes.length));
          off += chunk.length;
          return { done: false, value: chunk };
        },
      };
    },
  };
  const streamed = await probeImageStream(stream, { source: file });
  check(`node stream ${file}`, JSON.stringify(streamed) === JSON.stringify(meta));
}

// Negative cases under Node.
for (const [name, bytes, code] of [
  ['empty', new Uint8Array(0), 'EMPTY_IMAGE'],
  ['text', new TextEncoder().encode('not an image'), 'NOT_AN_IMAGE'],
]) {
  try {
    probeImageMetadata(bytes, { source: name });
    check(`node negative ${name}`, false);
  } catch (e) {
    check(`node negative ${name}`, e instanceof ImageMetadataError && e.code === code && e.message.includes(name), e.code);
  }
}

// Mixed batch through CloudBrowserDownloads with a fake CDP session (Node path).
function b64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(bin);
}
const png = new Uint8Array(await readFile(join(dataDir, 'img_png_320x180.png')));
const jpg = new Uint8Array(await readFile(join(dataDir, 'img_jpg_640x480.jpg')));
const fake = {
  answer(method, params = {}) {
    if (method === 'ScrapiumBrowser.getDownloads') {
      return {
        files: {
          'good.png': b64(png),
          'bad.png': b64(png.subarray(0, 1200)),
          'note.txt': b64(new TextEncoder().encode('hi')),
          'lies.png': b64(jpg),
        },
      };
    }
    throw new Error(`unexpected ${method}`);
  },
  send(method, params) {
    return Promise.resolve(this.answer(method, params));
  },
};
const downloads = new CloudBrowserDownloads(fake);
const results = await downloads.inspectBatch(await downloads.list());
const byName = Object.fromEntries(results.map((r) => [r.name, r]));
check('node batch 4 results', results.length === 4);
check('node batch good.png', byName['good.png'].ok && byName['good.png'].metadata.width === 320);
check('node batch bad.png isolated', !byName['bad.png'].ok && byName['bad.png'].error.code === 'TRUNCATED_IMAGE');
check('node batch note.txt', !byName['note.txt'].ok && byName['note.txt'].error.code === 'NOT_AN_IMAGE');
check('node batch lies.png', !byName['lies.png'].ok && byName['lies.png'].error.code === 'FORMAT_MISMATCH');

// Ensure the data directory listing still contains the fixtures (sanity).
const dataFiles = await readdir(dataDir);
check('node fixtures present', dataFiles.includes('img_png_8mb.png'));

if (failures) {
  console.error(`\nNODE CHECK FAILED: ${failures}`);
  process.exit(1);
}
console.log('\nNODE RUNTIME CHECKS PASSED');
