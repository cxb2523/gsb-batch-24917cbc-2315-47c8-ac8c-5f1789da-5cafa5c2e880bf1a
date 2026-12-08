/**
 * Client-level coverage for the screenshot path: a 200 image response yields
 * content-derived width/height/format/bytes on ScreenshotResult, while
 * truncated, non-image, empty or header-misdeclared payloads fail with a
 * distinguishable ImageMetadataError (and never return zero-valued metadata).
 */
import { ScrapflyClient } from '../../src/client.ts';
import { ScreenshotConfig } from '../../src/screenshotconfig.ts';
import { ImageMetadataError } from '../../src/imagemetadata.ts';
import { assert, assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { stub } from 'https://deno.land/std@0.224.0/testing/mock.ts';

const dataUrl = new URL('../data/', import.meta.url);
const readFixture = (name: string): Promise<Uint8Array> => Deno.readFile(new URL(name, dataUrl));

async function screenshotWith(body: Uint8Array, contentType: string, upstreamUrl = 'https://web-scraping.dev/page') {
  const client = new ScrapflyClient({ key: '__API_KEY__' });
  const fetchStub = stub(client, 'fetch', async (): Promise<Response> => {
    // Copy into an ArrayBuffer-backed view so the DOM BodyInit types accept it
    // (and the stub owns its bytes).
    return new Response(new Uint8Array(body), {
      status: 200,
      headers: {
        'content-type': contentType,
        'x-scrapfly-upstream-http-code': '200',
        'x-scrapfly-upstream-url': upstreamUrl,
      },
    });
  });
  try {
    return { client, fetchStub, result: await client.screenshot(new ScreenshotConfig({ url: upstreamUrl })) };
  } finally {
    fetchStub.restore();
  }
}

Deno.test('client.screenshot: PNG/JPEG/WebP responses expose content metadata', async () => {
  const cases = [
    { file: 'img_png_320x180.png', contentType: 'image/png', format: 'png', width: 320, height: 180 },
    { file: 'img_jpg_640x480.jpg', contentType: 'image/jpeg', format: 'jpeg', width: 640, height: 480 },
    { file: 'img_webp_320x240.webp', contentType: 'image/webp', format: 'webp', width: 320, height: 240 },
    { file: 'img_gif_100x50.gif', contentType: 'image/gif', format: 'gif', width: 100, height: 50 },
  ] as const;
  for (const c of cases) {
    const body = await readFixture(c.file);
    const { result } = await screenshotWith(body, c.contentType);
    assertEquals(result.job_uuid, null);
    const meta = result.imageMetadata;
    assert(meta !== null, `${c.file} has imageMetadata`);
    assertEquals(meta!.format, c.format, `${c.file} format`);
    assertEquals(meta!.width, c.width, `${c.file} width`);
    assertEquals(meta!.height, c.height, `${c.file} height`);
    assertEquals(meta!.bytes, body.length, `${c.file} bytes`);
    assertEquals(meta!.complete, true);
    // The transport extension stays header-derived for backward compatibility;
    // the content-derived canonical extension lives on imageMetadata.
    assertEquals(result.metadata.image, meta);
  }

  // JPEG: the header subtype is `jpeg` while the content canonical extension is `jpg`.
  const jpg = await readFixture('img_jpg_640x480.jpg');
  const { result } = await screenshotWith(jpg, 'image/jpeg; charset=binary');
  assertEquals(result.metadata.extension_name, 'jpeg');
  assertEquals(result.imageMetadata!.extension, 'jpg');
  assertEquals(result.imageMetadata!.mime, 'image/jpeg');
});

Deno.test('client.screenshot: a truncated image rejects with a code and the upstream id', async () => {
  const png = await readFixture('img_png_320x180.png');
  const truncated = png.subarray(0, Math.floor(png.length / 2));
  const upstreamUrl = 'https://web-scraping.dev/truncated-page';
  const client = new ScrapflyClient({ key: '__API_KEY__' });
  const fetchStub = stub(client, 'fetch', async (): Promise<Response> => {
    return new Response(new Uint8Array(truncated), {
      status: 200,
      headers: { 'content-type': 'image/png', 'x-scrapfly-upstream-url': upstreamUrl },
    });
  });
  try {
    const error = await assertRejects(
      () => client.screenshot(new ScreenshotConfig({ url: upstreamUrl })),
      ImageMetadataError,
    );
    assert(error.code === 'TRUNCATED_IMAGE' || error.code === 'INVALID_IMAGE_HEADER', `code=${error.code}`);
    assert(error.message.includes(upstreamUrl), `message carries the source url: ${error.message}`);
  } finally {
    fetchStub.restore();
  }
});

Deno.test('client.screenshot: JPEG bytes served as image/png fail FORMAT_MISMATCH', async () => {
  const jpg = await readFixture('img_jpg_640x480.jpg');
  const client = new ScrapflyClient({ key: '__API_KEY__' });
  const fetchStub = stub(client, 'fetch', async (): Promise<Response> => {
    return new Response(new Uint8Array(jpg), { status: 200, headers: { 'content-type': 'image/png' } });
  });
  try {
    const error = await assertRejects(
      () => client.screenshot(new ScreenshotConfig({ url: 'https://web-scraping.dev/mislabeled' })),
      ImageMetadataError,
    );
    assertEquals(error.code, 'FORMAT_MISMATCH');
    assertEquals(error.declared, 'png');
    assertEquals(error.actual, 'jpeg');
  } finally {
    fetchStub.restore();
  }
});

Deno.test('client.screenshot: non-image and empty 200 bodies fail with NOT_AN_IMAGE / EMPTY_IMAGE', async () => {
  const text = new TextEncoder().encode('<html><body>not a screenshot</body></html>');
  let error = await assertRejects(
    () => screenshotWith(text, 'image/png').then((r) => r.result),
    ImageMetadataError,
  );
  assertEquals(error.code, 'NOT_AN_IMAGE');

  error = await assertRejects(
    () => screenshotWith(new Uint8Array(0), 'image/png').then((r) => r.result),
    ImageMetadataError,
  );
  assertEquals(error.code, 'EMPTY_IMAGE');
});

Deno.test('client.screenshot: a webhook enqueue still carries no image metadata', async () => {
  const enqueued = { success: true, webhook_enqueued: true, job_uuid: 'job-meta-1', webhook_name: 'wh' };
  const client = new ScrapflyClient({ key: '__API_KEY__' });
  const fetchStub = stub(client, 'fetch', async (): Promise<Response> => {
    return new Response(JSON.stringify(enqueued), {
      status: 201,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  });
  try {
    const result = await client.screenshot(
      new ScreenshotConfig({ url: 'https://web-scraping.dev/product/1', webhook: 'wh' }),
    );
    assertEquals(result.job_uuid, 'job-meta-1');
    assertEquals(result.image.byteLength, 0);
    assertEquals(result.imageMetadata, null);
    assertEquals(result.metadata, { extension_name: '', upstream_status_code: 0, upstream_url: '' });
  } finally {
    fetchStub.restore();
  }
});
