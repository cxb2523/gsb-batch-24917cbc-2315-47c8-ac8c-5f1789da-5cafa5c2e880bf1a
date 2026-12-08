// Verifies the DNT-built npm package (./npm/esm/main.js) exports and runs the
// image metadata feature under Node. Run after `deno task build-npm`.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  ScrapflyClient,
  ScreenshotConfig,
  CloudBrowserDownloads,
  ImageMetadataError,
  probeImageMetadata,
} from '../npm/esm/main.js';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, '..', '__tests__', 'data');
let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!cond) failures++;
};

check('built package exports the new API',
  typeof ScrapflyClient === 'function' &&
  typeof ScreenshotConfig === 'function' &&
  typeof CloudBrowserDownloads === 'function' &&
  typeof ImageMetadataError === 'function' &&
  typeof probeImageMetadata === 'function');

const png = new Uint8Array(await readFile(join(dataDir, 'img_png_320x180.png')));
const meta = probeImageMetadata(png, { source: 'built.png' });
check('built probe PNG metadata', meta.format === 'png' && meta.width === 320 && meta.height === 180 && meta.bytes === png.length,
  JSON.stringify(meta));

// End-to-end through the built ScreenshotResult via a stubbed client fetch.
const client = new ScrapflyClient({ key: '__API_KEY__' });
const originalFetch = client.fetch.bind(client);
client.fetch = async () =>
  new Response(png, { status: 200, headers: { 'content-type': 'image/png', 'x-scrapfly-upstream-url': 'https://example.test/x' } });
try {
  const result = await client.screenshot(new ScreenshotConfig({ url: 'https://example.test/x' }));
  check('built client.screenshot imageMetadata', result.imageMetadata?.width === 320 && result.imageMetadata?.format === 'png');
} catch (e) {
  failures++;
  console.log('FAIL built client.screenshot threw', e);
} finally {
  client.fetch = originalFetch;
}

// Batch isolation through the built CloudBrowserDownloads.
function b64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(bin);
}
const jpg = new Uint8Array(await readFile(join(dataDir, 'img_jpg_640x480.jpg')));
const fakeSession = {
  send: async (method, params = {}) => {
    if (method === 'ScrapiumBrowser.getDownloads') {
      return { files: { 'good.png': b64(png), 'bad.png': b64(png.subarray(0, 1200)), 'lies.png': b64(jpg) } };
    }
    throw new Error(`unexpected ${method}`);
  },
};
const outcomes = await new CloudBrowserDownloads(fakeSession).inspectBatch();
const byName = Object.fromEntries(outcomes.map((r) => [r.name, r]));
check('built batch good', byName['good.png'].ok && byName['good.png'].metadata.height === 180);
check('built batch truncated isolated', !byName['bad.png'].ok && byName['bad.png'].error.code === 'TRUNCATED_IMAGE');
check('built batch mismatch isolated', !byName['lies.png'].ok && byName['lies.png'].error.code === 'FORMAT_MISMATCH');

if (failures) {
  console.error(`\nNPM BUILT CHECK FAILED: ${failures}`);
  process.exit(1);
}
console.log('\nNPM BUILT PACKAGE CHECKS PASSED');
