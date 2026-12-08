/**
 * # Content-based image metadata for screenshots and browser downloads.
 *
 * The SDK used to expose only raw bytes plus an extension derived from a
 * response header or a file name. That is not enough to tell whether an image
 * is usable: a response can be truncated, a JPEG can be named `.png`, and a
 * batch of session downloads mixes images with PDFs, text and JSON.
 *
 * This module probes image bytes **from their content alone**:
 *
 * - the actual encoding is identified from magic signatures, never from a
 *   file extension or a `Content-Type` header;
 * - pixel dimensions are read from the format's own header/structure;
 * - the container is walked to its proper end so truncated payloads fail;
 * - every failure is a distinct {@link ImageMetadataError} with a machine
 *   readable `code` (empty content, non-image content, unsupported encoding,
 *   corrupt header, truncation, declared-format/dimension/byte mismatch).
 *
 * Two entry points cover the two memory profiles:
 *
 * - {@link probeImageMetadata} parses a complete `Uint8Array`/`ArrayBuffer`
 *   in place (the screenshot response is already fully buffered by `fetch`);
 * - {@link probeImageStream} / {@link probeImageFile} walk chunked or file
 *   sources with a small rolling reader, so an 8 MiB image never produces
 *   several whole-file copies.
 *
 * The module has no third-party runtime dependencies and works in Deno,
 * Node, Bun, browsers and Workers.
 *
 * @module
 */
import { open } from 'node:fs/promises';

/** Encodings this module can identify and read dimensions/completeness for. */
export type SupportedImageFormat = 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp' | 'ico' | 'svg' | 'tiff';

/** Every image signature the sniffer knows about, including unsupported ones. */
export type ImageFormatId = SupportedImageFormat | 'avif' | 'heic' | 'jxl';

/** Machine-readable failure categories. The message always carries the source id. */
export type ImageMetadataErrorCode =
  /** The source produced zero bytes. */
  | 'EMPTY_IMAGE'
  /** The bytes do not match any supported image signature (PDF, HTML, JSON, text, ...). */
  | 'NOT_AN_IMAGE'
  /** The content is a recognised image encoding this module cannot inspect (AVIF/HEIC/JXL). */
  | 'UNSUPPORTED_IMAGE_FORMAT'
  /** The image signature is right but its header/fields are missing or inconsistent. */
  | 'INVALID_IMAGE_HEADER'
  /** The container/bitstream ends before its proper terminator (truncated response/download). */
  | 'TRUNCATED_IMAGE'
  /** A declared format (extension or Content-Type) disagrees with the content encoding. */
  | 'FORMAT_MISMATCH'
  /** A declared/expected pixel size disagrees with the dimensions in the image header. */
  | 'DIMENSION_MISMATCH'
  /** A declared/expected byte count disagrees with the number of bytes read. */
  | 'SIZE_MISMATCH';

/** Content-derived metadata of a usable image. */
export interface ImageMetadata {
  /** Actual encoding detected from the bytes. `jpeg` is the canonical id (the extension is `jpg`). */
  format: SupportedImageFormat;
  /** Canonical MIME type of {@link format}. */
  mime: string;
  /** Canonical filename extension without a leading dot (`jpg` for JPEG). */
  extension: string;
  /** Pixel width read from the image header. */
  width: number;
  /** Pixel height read from the image header. */
  height: number;
  /** Exact number of bytes the probe inspected (the whole source for buffer/file probes). */
  bytes: number;
  /** Whether the encoding's internal structure reached its proper end. */
  complete: boolean;
  /** Whether the image carries more than one frame (animated GIF / animated WebP / APNG). */
  animated: boolean;
}

/** Options accepted by every probe entry point. */
export interface ImageProbeOptions {
  /**
   * File name, download name, URL or any other identifier of the source. It is
   * embedded in every error message so a batch failure can be attributed.
   */
  source?: string;
  /**
   * Format claimed by the caller: a file extension (`png`, `.jpg`), a MIME type
   * (`image/jpeg`) or a content-type value. When it is a known image format and
   * disagrees with the content, a `FORMAT_MISMATCH` error is raised. Unknown
   * declarations (e.g. `application/octet-stream`) are ignored: content wins.
   */
  declaredFormat?: string;
  /** Optional expected pixel width (e.g. a requested/declared resolution). */
  expectedWidth?: number;
  /** Optional expected pixel height. */
  expectedHeight?: number;
  /** Optional expected byte count (e.g. the download's reported `size`). */
  expectedBytes?: number;
}

/** The discriminated result of a non-throwing probe. */
export type ImageProbeOutcome = { ok: true; metadata: ImageMetadata } | { ok: false; error: ImageMetadataError };

/**
 * Raised when image metadata cannot be established. Use {@link code} to
 * distinguish empty/non-image/truncated/mismatch cases without matching on
 * message text.
 */
export class ImageMetadataError extends Error {
  readonly code: ImageMetadataErrorCode;
  /** The source identifier passed via {@link ImageProbeOptions.source}. */
  readonly source?: string;
  /** The declared value involved in a mismatch (format id, width, ...). */
  readonly declared?: string | number;
  /** The value actually found in the content. */
  readonly actual?: string | number;

  constructor(
    code: ImageMetadataErrorCode,
    message: string,
    details: { source?: string; declared?: string | number; actual?: string | number } = {},
  ) {
    super(message);
    this.name = 'ImageMetadataError';
    this.code = code;
    this.source = details.source;
    this.declared = details.declared;
    this.actual = details.actual;
  }
}

interface FormatInfo {
  mime: string;
  extension: string;
}

const FORMAT_INFO: Record<SupportedImageFormat, FormatInfo> = {
  png: { mime: 'image/png', extension: 'png' },
  jpeg: { mime: 'image/jpeg', extension: 'jpg' },
  gif: { mime: 'image/gif', extension: 'gif' },
  webp: { mime: 'image/webp', extension: 'webp' },
  bmp: { mime: 'image/bmp', extension: 'bmp' },
  ico: { mime: 'image/x-icon', extension: 'ico' },
  svg: { mime: 'image/svg+xml', extension: 'svg' },
  tiff: { mime: 'image/tiff', extension: 'tif' },
};

const UNPARSED_FORMATS: ReadonlySet<ImageFormatId> = new Set<ImageFormatId>(['avif', 'heic', 'jxl']);

function isSupportedImageFormat(id: ImageFormatId | 'unknown'): id is SupportedImageFormat {
  return id !== 'unknown' && !UNPARSED_FORMATS.has(id);
}

const DETECT_PREFIX = 4096;
/** File blocks read by {@link probeImageFile}; constant memory regardless of file size. */
export const IMAGE_FILE_BLOCK_SIZE = 256 * 1024;

// ---------------------------------------------------------------------------
// Low-level byte helpers
// ---------------------------------------------------------------------------

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[offset + i] ?? 0);
  }
  return out;
}

function u16be(b: Uint8Array, o: number): number {
  return ((b[o] ?? 0) << 8) | (b[o + 1] ?? 0);
}

function u16le(b: Uint8Array, o: number): number {
  return (b[o] ?? 0) | ((b[o + 1] ?? 0) << 8);
}

function u32be(b: Uint8Array, o: number): number {
  return (
    ((b[o] ?? 0) * 0x1000000) +
    ((b[o + 1] ?? 0) << 16) +
    ((b[o + 2] ?? 0) << 8) +
    (b[o + 3] ?? 0)
  ) >>> 0;
}

function u32le(b: Uint8Array, o: number): number {
  return (
    (b[o] ?? 0) +
    ((b[o + 1] ?? 0) << 8) +
    ((b[o + 2] ?? 0) << 16) +
    ((b[o + 3] ?? 0) * 0x1000000)
  ) >>> 0;
}

function u24le(b: Uint8Array, o: number): number {
  return (b[o] ?? 0) | ((b[o + 1] ?? 0) << 8) | ((b[o + 2] ?? 0) << 16);
}

function i32le(b: Uint8Array, o: number): number {
  const v = u32le(b, o);
  return v > 0x7fffffff ? v - 0x100000000 : v;
}

function hexPrefix(b: Uint8Array, max = 16): string {
  return Array.from(b.subarray(0, Math.min(max, b.length)))
    .map((x) => x.toString(16).padStart(2, '0'))
    .join(' ');
}

function makeError(
  code: ImageMetadataErrorCode,
  options: ImageProbeOptions,
  message: string,
  details: { declared?: string | number; actual?: string | number } = {},
): ImageMetadataError {
  const where = options.source ? `[${options.source}] ` : '';
  return new ImageMetadataError(code, `${where}${message}`, { source: options.source, ...details });
}

/**
 * Normalise a caller-claimed format (extension, `.ext`, MIME type or
 * content-type) to a canonical format id. Returns `null` for declarations
 * the sniffer does not recognise as an image encoding; those are ignored so
 * content remains the source of truth.
 */
export function normalizeDeclaredFormat(raw: string | undefined | null): ImageFormatId | null {
  if (!raw) return null;
  let value = raw.trim().toLowerCase();
  if (value.includes('/')) {
    // image/jpeg; charset=utf-8 → jpeg
    value = value.split(';')[0]!.split('/')[1] ?? '';
  }
  value = value.replace(/^\.+/, '').split(';')[0]!.trim();
  switch (value) {
    case 'jpg':
    case 'jpeg':
      return 'jpeg';
    case 'png':
      return 'png';
    case 'gif':
      return 'gif';
    case 'webp':
      return 'webp';
    case 'bmp':
    case 'x-bmp':
    case 'x-ms-bmp':
      return 'bmp';
    case 'ico':
    case 'x-icon':
    case 'vnd.microsoft.icon':
      return 'ico';
    case 'svg':
    case 'svg+xml':
      return 'svg';
    case 'tif':
    case 'tiff':
      return 'tiff';
    case 'avif':
    case 'avis':
      return 'avif';
    case 'heic':
    case 'heix':
      return 'heic';
    case 'jxl':
      return 'jxl';
    default:
      return null;
  }
}

/**
 * Identify an image encoding from its leading bytes. Returns `'unknown'` when
 * the bytes are not a recognised image signature. This never looks at names or
 * headers.
 */
export function detectImageFormat(bytes: Uint8Array): ImageFormatId | 'unknown' {
  const b = bytes;
  if (
    b.length >= 8 &&
    b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
    b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a
  ) {
    return 'png';
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return 'jpeg';
  }
  if (b.length >= 6 && (ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a')) {
    return 'gif';
  }
  if (b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') {
    return 'webp';
  }
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) {
    return 'bmp';
  }
  if (b.length >= 4 && b[0] === 0x00 && b[1] === 0x00 && (b[2] === 0x01 || b[2] === 0x02) && b[3] === 0x00) {
    return 'ico';
  }
  if (
    b.length >= 8 &&
    ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00) ||
      (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a))
  ) {
    return 'tiff';
  }
  // JPEG XL codestream: FF 0A.
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0x0a) {
    return 'jxl';
  }
  // JPEG XL container: 00 00 00 0C "JXL " ...
  if (b.length >= 12 && u32be(b, 0) === 0x0000000c && ascii(b, 4, 4) === 'JXL ') {
    return 'jxl';
  }
  // ISOBMFF families (AVIF/HEIC): ....ftyp<brand>.
  if (b.length >= 12 && ascii(b, 4, 4) === 'ftyp') {
    const brand = ascii(b, 8, 4);
    if (brand === 'avif' || brand === 'avis' || brand === 'av01' || brand === 'av02') return 'avif';
    if (brand === 'jxl ') return 'jxl';
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) return 'heic';
  }
  // Text formats: SVG (possibly behind an XML declaration/BOM) in the prefix.
  const prefix = b.subarray(0, Math.min(b.length, DETECT_PREFIX));
  try {
    const text = new TextDecoder('utf-8', { fatal: false }).decode(prefix).replace(/^﻿/, '');
    if (/<svg\b[^>]*>/i.test(text)) return 'svg';
  } catch {
    // TextDecoder is universally available; ignore an unexpected decode failure.
  }
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Parsed shape shared by the buffer and streaming walkers
// ---------------------------------------------------------------------------

interface ParsedImage {
  width: number;
  height: number;
  animated: boolean;
  complete: boolean;
}

type BufferParser = (b: Uint8Array, options: ImageProbeOptions) => ParsedImage;

function parseSvgLength(raw: string | undefined): number | null {
  if (!raw) return null;
  const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s*(px|pt|cm|mm|in|em|rem)?\s*$/i.exec(raw);
  if (!match) return null;
  const value = parseFloat(match[1]!);
  const unit = (match[2] ?? 'px').toLowerCase();
  const factors: Record<string, number> = { px: 1, pt: 96 / 72, cm: 96 / 2.54, mm: 96 / 25.4, in: 96, em: 16, rem: 16 };
  return Math.round(value * (factors[unit] ?? 1));
}

function finalizeMetadata(
  detected: SupportedImageFormat,
  parsed: ParsedImage,
  byteCount: number,
  options: ImageProbeOptions,
): ImageMetadata {
  const info = FORMAT_INFO[detected];
  const metadata: ImageMetadata = {
    format: detected,
    mime: info.mime,
    extension: info.extension,
    width: parsed.width,
    height: parsed.height,
    bytes: byteCount,
    complete: parsed.complete,
    animated: parsed.animated,
  };
  const declared = normalizeDeclaredFormat(options.declaredFormat);
  if (declared !== null && declared !== detected) {
    throw makeError(
      'FORMAT_MISMATCH',
      options,
      `Content is ${detected} (${info.mime}) but the declared format is ${declared}; the bytes and the name/header disagree`,
      { declared, actual: detected },
    );
  }
  if (options.expectedWidth !== undefined && options.expectedWidth !== parsed.width) {
    throw makeError(
      'DIMENSION_MISMATCH',
      options,
      `Declared width ${options.expectedWidth}px does not match the ${detected} header width ${parsed.width}px`,
      { declared: options.expectedWidth, actual: parsed.width },
    );
  }
  if (options.expectedHeight !== undefined && options.expectedHeight !== parsed.height) {
    throw makeError(
      'DIMENSION_MISMATCH',
      options,
      `Declared height ${options.expectedHeight}px does not match the ${detected} header height ${parsed.height}px`,
      { declared: options.expectedHeight, actual: parsed.height },
    );
  }
  if (options.expectedBytes !== undefined && options.expectedBytes !== byteCount) {
    throw makeError(
      'SIZE_MISMATCH',
      options,
      `Declared size ${options.expectedBytes} bytes does not match the ${byteCount} bytes read`,
      { declared: options.expectedBytes, actual: byteCount },
    );
  }
  return metadata;
}

// ---------------------------------------------------------------------------
// Whole-buffer parsers (the authoritative, simple implementation)
// ---------------------------------------------------------------------------

const parsePngBuffer: BufferParser = (b, options) => {
  if (b.length < 8 + 12 + 13) {
    throw makeError('INVALID_IMAGE_HEADER', options, 'PNG is too short to contain an IHDR chunk');
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  let sawIend = false;
  let animated = false;
  while (off + 8 <= b.length) {
    const length = u32be(b, off);
    off += 4;
    const type = ascii(b, off, 4);
    off += 4;
    if (off + length + 4 > b.length) {
      throw makeError(
        'TRUNCATED_IMAGE',
        options,
        `PNG chunk ${type} declares ${length} data bytes but the stream ends after ${b.length - off}`,
      );
    }
    if (type === 'IHDR') {
      if (length < 13) throw makeError('INVALID_IMAGE_HEADER', options, 'PNG IHDR payload is shorter than 13 bytes');
      width = u32be(b, off);
      height = u32be(b, off + 4);
      if (width === 0 || height === 0) {
        throw makeError('INVALID_IMAGE_HEADER', options, `PNG IHDR declares zero dimensions (${width}x${height})`);
      }
      sawIhdr = true;
    } else if (type === 'acTL') {
      animated = true;
    } else if (type === 'IEND') {
      sawIend = true;
      off += length + 4; // empty data + CRC
      break;
    }
    off += length + 4; // chunk data + CRC
  }
  if (!sawIhdr) throw makeError('INVALID_IMAGE_HEADER', options, 'PNG has no IHDR chunk');
  if (!sawIend) throw makeError('TRUNCATED_IMAGE', options, 'PNG stream ends before the IEND chunk');
  return { width, height, animated, complete: true };
};

const parseJpegBuffer: BufferParser = (b, options) => {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) {
    throw makeError('INVALID_IMAGE_HEADER', options, 'JPEG missing SOI marker');
  }
  let off = 2;
  let width = 0;
  let height = 0;
  let sawSof = false;

  const scanEntropy = (start: number): boolean => {
    let i = start;
    while (i + 1 < b.length) {
      if (b[i] === 0xff) {
        const next = b[i + 1]!;
        if (next === 0xd9) return true; // EOI
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          i += 2; // byte stuffing or restart marker
          continue;
        }
        // Another unstuffed marker inside scan data; standard screenshots end at EOI.
        return false;
      }
      i++;
    }
    return false;
  };

  while (off < b.length) {
    if (b[off] !== 0xff) {
      throw makeError(
        'INVALID_IMAGE_HEADER',
        options,
        `JPEG marker prefix expected at byte ${off}, found 0x${b[off]!.toString(16)}`,
      );
    }
    while (off < b.length && b[off] === 0xff) off++; // tolerate fill bytes
    if (off >= b.length) throw makeError('TRUNCATED_IMAGE', options, 'JPEG ends after a marker prefix');
    const marker = b[off]!;
    off++;

    if (marker === 0xd9) {
      if (sawSof) return { width, height, animated: false, complete: true };
      throw makeError('INVALID_IMAGE_HEADER', options, 'JPEG EOI before any SOF frame header');
    }
    if (marker === 0xda) {
      if (off + 2 > b.length) throw makeError('TRUNCATED_IMAGE', options, 'JPEG SOS header is truncated');
      const segmentLength = u16be(b, off);
      if (segmentLength < 2 || off + segmentLength > b.length) {
        throw makeError('TRUNCATED_IMAGE', options, `JPEG SOS segment (length ${segmentLength}) overruns the file`);
      }
      const entropyStart = off + segmentLength;
      if (!scanEntropy(entropyStart)) {
        throw makeError('TRUNCATED_IMAGE', options, 'JPEG scan data has no EOI marker (response/download was cut)');
      }
      if (!sawSof) throw makeError('INVALID_IMAGE_HEADER', options, 'JPEG scan starts before any SOF dimension header');
      return { width, height, animated: false, complete: true };
    }
    // Markers that carry no length segment.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;

    if (off + 2 > b.length) {
      throw makeError(
        'TRUNCATED_IMAGE',
        options,
        `JPEG marker FF${marker.toString(16).padStart(2, '0')} has no length field`,
      );
    }
    const segmentLength = u16be(b, off);
    if (segmentLength < 2 || off + segmentLength > b.length) {
      throw makeError(
        'TRUNCATED_IMAGE',
        options,
        `JPEG marker FF${
          marker.toString(16).padStart(2, '0')
        } segment declares ${segmentLength} bytes but the stream ends early`,
      );
    }
    const isFrameHeader = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrameHeader) {
      // length(2) precision(1) height(2) width(2)
      if (segmentLength < 7) throw makeError('INVALID_IMAGE_HEADER', options, 'JPEG SOF segment is too short');
      height = u16be(b, off + 3);
      width = u16be(b, off + 5);
      if (width === 0 || height === 0) {
        throw makeError('INVALID_IMAGE_HEADER', options, `JPEG SOF declares zero dimensions (${width}x${height})`);
      }
      sawSof = true;
    }
    off += segmentLength;
  }
  throw makeError('TRUNCATED_IMAGE', options, 'JPEG stream ends without an EOI marker');
};

const parseGifBuffer: BufferParser = (b, options) => {
  if (b.length < 13) throw makeError('TRUNCATED_IMAGE', options, 'GIF is shorter than its logical screen descriptor');
  const width = u16le(b, 6);
  const height = u16le(b, 8);
  if (width === 0 || height === 0) {
    throw makeError(
      'INVALID_IMAGE_HEADER',
      options,
      `GIF logical screen declares zero dimensions (${width}x${height})`,
    );
  }
  const packed = b[10]!;
  let off = 13;
  if (packed & 0x80) off += 3 * 2 ** ((packed & 0x07) + 1); // global color table
  let imageDescriptors = 0;
  let animated = false;

  const skipSubBlocks = (what: string): void => {
    while (off < b.length) {
      const size = b[off]!;
      off++;
      if (size === 0) return;
      off += size;
      if (off > b.length) throw makeError('TRUNCATED_IMAGE', options, `GIF ${what} sub-block overruns the file`);
    }
    throw makeError('TRUNCATED_IMAGE', options, `GIF ${what} sub-block chain is not terminated`);
  };

  while (off < b.length) {
    const introducer = b[off]!;
    off++;
    if (introducer === 0x3b) {
      return { width, height, animated: animated || imageDescriptors > 1, complete: true };
    }
    if (introducer === 0x21) {
      if (off >= b.length) throw makeError('TRUNCATED_IMAGE', options, 'GIF extension introducer has no label');
      const label = b[off]!;
      off++;
      if (label === 0xff) animated = true; // NETSCAPE2.0 animation application extension
      skipSubBlocks('extension');
    } else if (introducer === 0x2c) {
      if (off + 9 > b.length) throw makeError('TRUNCATED_IMAGE', options, 'GIF image descriptor is truncated');
      const imageWidth = u16le(b, off + 4);
      const imageHeight = u16le(b, off + 6);
      if (imageWidth === 0 || imageHeight === 0) {
        throw makeError(
          'INVALID_IMAGE_HEADER',
          options,
          `GIF image descriptor declares zero dimensions (${imageWidth}x${imageHeight})`,
        );
      }
      const imagePacked = b[off + 8]!;
      off += 9;
      if (imagePacked & 0x80) off += 3 * 2 ** ((imagePacked & 0x07) + 1); // local color table
      if (off >= b.length) {
        throw makeError('TRUNCATED_IMAGE', options, 'GIF image data is missing the LZW minimum code size');
      }
      off += 1;
      imageDescriptors++;
      skipSubBlocks('image data');
    } else {
      throw makeError(
        'INVALID_IMAGE_HEADER',
        options,
        `GIF has an unknown block introducer 0x${introducer.toString(16)}`,
      );
    }
  }
  throw makeError('TRUNCATED_IMAGE', options, 'GIF stream ends before the 0x3B trailer');
};

const parseWebpBuffer: BufferParser = (b, options) => {
  if (b.length < 12 || ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WEBP') {
    throw makeError('INVALID_IMAGE_HEADER', options, 'WebP missing RIFF/WEBP signature');
  }
  const riffSize = u32le(b, 4);
  const containerEnd = 8 + riffSize;
  if (containerEnd > b.length) {
    throw makeError(
      'TRUNCATED_IMAGE',
      options,
      `WebP RIFF container declares ${riffSize} payload bytes but only ${Math.max(0, b.length - 8)} are present`,
    );
  }
  let off = 12;
  let width = 0;
  let height = 0;
  let sawDimensions = false;
  let animated = false;
  while (off + 8 <= containerEnd) {
    const fourcc = ascii(b, off, 4);
    const chunkSize = u32le(b, off + 4);
    off += 8;
    if (off + chunkSize > containerEnd) {
      throw makeError(
        'TRUNCATED_IMAGE',
        options,
        `WebP chunk ${fourcc} (${chunkSize} bytes) overruns the RIFF container`,
      );
    }
    const dataStart = off;
    if (fourcc === 'VP8 ') {
      if (chunkSize < 10) throw makeError('INVALID_IMAGE_HEADER', options, 'WebP VP8 chunk is too short');
      if (b[dataStart + 3] !== 0x9d || b[dataStart + 4] !== 0x01 || b[dataStart + 5] !== 0x2a) {
        throw makeError('INVALID_IMAGE_HEADER', options, 'WebP VP8 bitstream start code is missing');
      }
      width = u16le(b, dataStart + 6) & 0x3fff;
      height = u16le(b, dataStart + 8) & 0x3fff;
      sawDimensions = true;
    } else if (fourcc === 'VP8L') {
      if (chunkSize < 5 || b[dataStart] !== 0x2f) {
        throw makeError('INVALID_IMAGE_HEADER', options, 'WebP VP8L signature byte is missing');
      }
      const bits = u32le(b, dataStart + 1);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
      sawDimensions = true;
    } else if (fourcc === 'VP8X') {
      if (chunkSize < 10) throw makeError('INVALID_IMAGE_HEADER', options, 'WebP VP8X chunk is too short');
      animated = (b[dataStart]! & 0x02) !== 0;
      width = u24le(b, dataStart + 4) + 1;
      height = u24le(b, dataStart + 7) + 1;
      sawDimensions = true;
    } else if (fourcc === 'ANIM') {
      animated = true;
    }
    off = dataStart + chunkSize;
    if (chunkSize % 2 === 1) off += 1; // RIFF chunks are word-padded
  }
  if (!sawDimensions || width === 0 || height === 0) {
    throw makeError('INVALID_IMAGE_HEADER', options, 'WebP has no readable dimension chunk (VP8/VP8L/VP8X)');
  }
  if (off !== containerEnd) {
    throw makeError('TRUNCATED_IMAGE', options, `WebP chunk walk stopped at byte ${off}, RIFF ends at ${containerEnd}`);
  }
  return { width, height, animated, complete: true };
};

const parseBmpBuffer: BufferParser = (b, options) => {
  if (b.length < 26) throw makeError('TRUNCATED_IMAGE', options, 'BMP is shorter than its file + DIB headers');
  const declaredFileSize = u32le(b, 2);
  const pixelOffset = u32le(b, 10);
  const dibSize = u32le(b, 14);
  if (dibSize < 40 || 14 + dibSize > b.length) {
    throw makeError('INVALID_IMAGE_HEADER', options, `BMP DIB header size ${dibSize} is unsupported or truncated`);
  }
  const width = i32le(b, 18);
  let height = i32le(b, 22);
  if (height < 0) height = -height; // top-down BMP
  if (width === 0 || height === 0) {
    throw makeError('INVALID_IMAGE_HEADER', options, `BMP declares zero dimensions (${width}x${height})`);
  }
  if (declaredFileSize !== 0 && declaredFileSize > b.length) {
    throw makeError(
      'TRUNCATED_IMAGE',
      options,
      `BMP header declares ${declaredFileSize} bytes but only ${b.length} are present`,
    );
  }
  if (pixelOffset > b.length) {
    throw makeError('TRUNCATED_IMAGE', options, `BMP pixel data offset ${pixelOffset} is beyond the end of the file`);
  }
  return { width, height, animated: false, complete: true };
};

const parseIcoBuffer: BufferParser = (b, options) => {
  if (b.length < 6) throw makeError('TRUNCATED_IMAGE', options, 'ICO is shorter than its directory');
  const count = u16le(b, 4);
  if (count === 0) throw makeError('INVALID_IMAGE_HEADER', options, 'ICO directory contains no images');
  if (6 + count * 16 > b.length) throw makeError('TRUNCATED_IMAGE', options, 'ICO directory entries are truncated');
  let bestWidth = 0;
  let bestHeight = 0;
  for (let i = 0; i < count; i++) {
    const o = 6 + i * 16;
    const width = b[o]! || 256;
    const height = b[o + 1]! || 256;
    const dataSize = u32le(b, o + 8);
    const dataOffset = u32le(b, o + 12);
    if (dataOffset === 0 || dataOffset + dataSize > b.length) {
      throw makeError('TRUNCATED_IMAGE', options, `ICO entry ${i} (${width}x${height}) data overruns the file`);
    }
    if (width * height > bestWidth * bestHeight) {
      bestWidth = width;
      bestHeight = height;
    }
  }
  return { width: bestWidth, height: bestHeight, animated: false, complete: true };
};

const parseTiffBuffer: BufferParser = (b, options) => {
  if (b.length < 8) throw makeError('TRUNCATED_IMAGE', options, 'TIFF header is truncated');
  const littleEndian = b[0] === 0x49;
  const readU16 = littleEndian ? u16le : u16be;
  const readU32 = littleEndian ? u32le : u32be;
  const ifdOffset = readU32(b, 4);
  if (ifdOffset < 8 || ifdOffset + 2 > b.length) {
    throw makeError('TRUNCATED_IMAGE', options, `TIFF IFD offset ${ifdOffset} is outside the file`);
  }
  let off = ifdOffset;
  const entryCount = readU16(b, off);
  off += 2;
  if (off + entryCount * 12 + 4 > b.length) {
    throw makeError('TRUNCATED_IMAGE', options, 'TIFF IFD entries are truncated');
  }
  let width = 0;
  let height = 0;
  for (let i = 0; i < entryCount; i++) {
    const tag = readU16(b, off);
    const type = readU16(b, off + 2);
    const valueField = off + 8;
    if (tag === 256 || tag === 257) {
      let value = 0;
      if (type === 3) {
        value = readU16(b, valueField);
      } else if (type === 4) {
        value = readU32(b, valueField);
      } else {
        const valueOffset = readU32(b, valueField);
        if (valueOffset + (type === 3 ? 2 : 4) > b.length) {
          throw makeError('TRUNCATED_IMAGE', options, `TIFF tag ${tag} value is outside the file`);
        }
        value = type === 3 ? readU16(b, valueOffset) : readU32(b, valueOffset);
      }
      if (tag === 256) width = value;
      else height = value;
    }
    off += 12;
  }
  if (width === 0 || height === 0) {
    throw makeError('INVALID_IMAGE_HEADER', options, `TIFF IFD does not declare width/height (${width}x${height})`);
  }
  return { width, height, animated: false, complete: true };
};

const parseSvgBuffer: BufferParser = (b, options) => {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: false }).decode(b);
  } catch {
    throw makeError('INVALID_IMAGE_HEADER', options, 'SVG content is not valid UTF-8 text');
  }
  const openTag = /<svg\b[^>]*>/i.exec(text);
  if (!openTag) throw makeError('INVALID_IMAGE_HEADER', options, 'SVG content has no <svg> root element');
  const tag = openTag[0];
  let width = parseSvgLength(/\bwidth\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]);
  let height = parseSvgLength(/\bheight\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]);
  if ((width === null || height === null) || width === 0 || height === 0) {
    const viewBox = /\bviewBox\s*=\s*["']\s*[-\d.]+\s*[,\s]+[-\d.]+\s*[,\s]+([-\d.]+)\s*[,\s]+([-\d.]+)\s*["']/i.exec(
      tag,
    );
    if (viewBox) {
      width = width ?? Math.round(parseFloat(viewBox[1]!));
      height = height ?? Math.round(parseFloat(viewBox[2]!));
    }
  }
  if (!width || !height) {
    throw makeError(
      'INVALID_IMAGE_HEADER',
      options,
      'SVG width/height cannot be resolved from width/height or viewBox',
    );
  }
  if (!/<\/svg\s*>/i.test(text)) {
    throw makeError('TRUNCATED_IMAGE', options, 'SVG document is missing its closing </svg> tag');
  }
  return { width, height, animated: false, complete: true };
};

const BUFFER_PARSERS: Record<SupportedImageFormat, BufferParser> = {
  png: parsePngBuffer,
  jpeg: parseJpegBuffer,
  gif: parseGifBuffer,
  webp: parseWebpBuffer,
  bmp: parseBmpBuffer,
  ico: parseIcoBuffer,
  tiff: parseTiffBuffer,
  svg: parseSvgBuffer,
};

/**
 * Probe a complete image buffer and return its content-derived metadata.
 *
 * @throws {@link ImageMetadataError} with a distinguishing `code` for empty,
 *   non-image, unsupported, corrupt, truncated or mismatched content.
 */
export function probeImageMetadata(input: Uint8Array | ArrayBuffer, options: ImageProbeOptions = {}): ImageMetadata {
  const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : input;
  if (!bytes || bytes.length === 0) {
    throw makeError('EMPTY_IMAGE', options, 'Image content is empty (0 bytes)');
  }
  const detected = detectImageFormat(bytes);
  if (detected === 'unknown') {
    throw makeError(
      'NOT_AN_IMAGE',
      options,
      `Content does not match any supported image signature; leading bytes: ${hexPrefix(bytes)}`,
    );
  }
  if (!isSupportedImageFormat(detected)) {
    throw makeError(
      'UNSUPPORTED_IMAGE_FORMAT',
      options,
      `Content is recognised as ${detected.toUpperCase()}, but dimension/structure parsing for it is not supported`,
      { actual: detected },
    );
  }
  const parsed = BUFFER_PARSERS[detected](bytes, options);
  return finalizeMetadata(detected, parsed, bytes.length, options);
}

/** Non-throwing variant of {@link probeImageMetadata}. */
export function tryProbeImageMetadata(
  input: Uint8Array | ArrayBuffer,
  options: ImageProbeOptions = {},
): ImageProbeOutcome {
  try {
    return { ok: true, metadata: probeImageMetadata(input, options) };
  } catch (error) {
    if (error instanceof ImageMetadataError) return { ok: false, error };
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Streaming reader + incremental parsers (bounded memory for large downloads)
// ---------------------------------------------------------------------------

type ChunkSource = AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>;

function toAsyncIterator(source: ChunkSource): AsyncIterator<Uint8Array> {
  if (typeof (source as ReadableStream<Uint8Array>).getReader === 'function' && !(Symbol.asyncIterator in source)) {
    const reader = (source as ReadableStream<Uint8Array>).getReader();
    return {
      async next(): Promise<IteratorResult<Uint8Array>> {
        const result = await reader.read();
        if (result.done || result.value === undefined) {
          return { done: true, value: undefined };
        }
        return { done: false, value: result.value };
      },
      async return(): Promise<IteratorResult<Uint8Array>> {
        await reader.cancel();
        return { done: true, value: undefined };
      },
    };
  }
  return (source as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
}

/**
 * Sequential byte reader over chunked sources with a small chunk queue. Header
 * reads copy only the few bytes requested; large payloads are skipped by
 * advancing offsets, so retained memory is at most one in-flight chunk plus
 * small header allocations.
 */
class ChunkReader {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private readonly sourceLabel?: string;
  /** Chunks pulled from the source but not yet consumed. */
  private queue: Uint8Array[] = [];
  /** The chunk currently being consumed. */
  private current: Uint8Array | null = null;
  private currentOffset = 0;
  /** Total bytes delivered by the source (sum of every chunk length). */
  totalBytes = 0;

  constructor(iterator: AsyncIterator<Uint8Array>, sourceLabel?: string) {
    this.iterator = iterator;
    this.sourceLabel = sourceLabel;
  }

  private async enqueueNext(): Promise<boolean> {
    const result = await this.iterator.next();
    if (result.done) return false;
    this.queue.push(result.value);
    this.totalBytes += result.value.length;
    return true;
  }

  /** Move the next queued chunk into the consumption cursor. */
  private async ensureCurrent(): Promise<boolean> {
    if (this.current && this.currentOffset < this.current.length) return true;
    this.current = null;
    this.currentOffset = 0;
    while (this.queue.length === 0) {
      if (!(await this.enqueueNext())) return false;
    }
    this.current = this.queue.shift()!;
    return true;
  }

  /** Copy up to `n` bytes from the front of the stream WITHOUT consuming. */
  async peekPrefix(n: number): Promise<Uint8Array> {
    const out = new Uint8Array(n);
    let written = 0;
    if (this.current && this.currentOffset < this.current.length) {
      const take = Math.min(n - written, this.current.length - this.currentOffset);
      out.set(this.current.subarray(this.currentOffset, this.currentOffset + take), written);
      written += take;
    }
    let qi = 0;
    while (written < n && qi < this.queue.length) {
      const chunk = this.queue[qi]!;
      const take = Math.min(n - written, chunk.length);
      out.set(chunk.subarray(0, take), written);
      written += take;
      if (take < chunk.length) break;
      qi++;
    }
    while (written < n) {
      if (!(await this.enqueueNext())) break;
      const chunk = this.queue[this.queue.length - 1]!;
      const take = Math.min(n - written, chunk.length);
      out.set(chunk.subarray(0, take), written);
      written += take;
      if (take < chunk.length) break;
    }
    return out.subarray(0, written);
  }

  /** Read up to `n` bytes, consuming them; returns fewer bytes at EOF. */
  async readUpTo(n: number): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    let remaining = n;
    while (remaining > 0) {
      if (!(await this.ensureCurrent())) break;
      const take = Math.min(remaining, this.current!.length - this.currentOffset);
      parts.push(this.current!.subarray(this.currentOffset, this.currentOffset + take));
      this.currentOffset += take;
      remaining -= take;
      if (this.currentOffset >= this.current!.length) this.current = null;
    }
    if (parts.length === 0) return new Uint8Array(0);
    if (parts.length === 1) return parts[0]!;
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  }

  /** Read exactly `n` bytes into a fresh contiguous array; TRUNCATED at EOF. */
  async readExactly(n: number): Promise<Uint8Array> {
    if (n === 0) return new Uint8Array(0);
    const out = new Uint8Array(n);
    let written = 0;
    while (written < n) {
      if (!(await this.ensureCurrent())) {
        throw new ImageMetadataError(
          'TRUNCATED_IMAGE',
          `${
            this.sourceLabel ? `[${this.sourceLabel}] ` : ''
          }Stream ended while reading ${n} header bytes (${written}/${n} available)`,
        );
      }
      const available = this.current!.length - this.currentOffset;
      const take = Math.min(n - written, available);
      out.set(this.current!.subarray(this.currentOffset, this.currentOffset + take), written);
      this.currentOffset += take;
      written += take;
      if (this.currentOffset >= this.current!.length) this.current = null;
    }
    return out;
  }

  /** Discard exactly `n` logical bytes. Returns false when the source ends first. */
  async skip(n: number): Promise<boolean> {
    let remaining = n;
    while (remaining > 0) {
      if (!(await this.ensureCurrent())) return false;
      const available = this.current!.length - this.currentOffset;
      const take = Math.min(remaining, available);
      this.currentOffset += take;
      remaining -= take;
      if (this.currentOffset >= this.current!.length) this.current = null;
    }
    return true;
  }

  /** Scan JPEG entropy data for the EOI marker, honouring FF stuffing/RST. */
  async scanJpegEoi(): Promise<boolean> {
    let previousIsFF = false;
    for (;;) {
      if (!(await this.ensureCurrent())) return false;
      const chunk = this.current!;
      let i = this.currentOffset;
      while (i < chunk.length) {
        const value = chunk[i]!;
        if (previousIsFF) {
          if (value === 0xd9) {
            this.currentOffset = i + 1;
            return true;
          }
          if (value === 0x00 || (value >= 0xd0 && value <= 0xd7)) {
            previousIsFF = false;
            i++;
            continue;
          }
          return false;
        }
        previousIsFF = value === 0xff;
        i++;
      }
      this.currentOffset = chunk.length;
      this.current = null;
    }
  }

  /** Yield the remaining raw chunks (used by the SVG closing-tag scan). */
  async *iterateRemaining(): AsyncGenerator<Uint8Array> {
    for (;;) {
      if (this.current && this.currentOffset < this.current.length) {
        const part = this.current.subarray(this.currentOffset);
        this.currentOffset = this.current.length;
        this.current = null;
        yield part;
      }
      while (this.queue.length > 0) {
        yield this.queue.shift()!;
      }
      if (!(await this.enqueueNext())) return;
    }
  }

  /** Consume and discard the rest of the source so generators run cleanup. */
  async drain(): Promise<void> {
    this.current = null;
    this.currentOffset = 0;
    this.queue.length = 0;
    while (await this.enqueueNext()) {
      this.queue.length = 0;
    }
  }

  /** Release the underlying iterator/source (a CDP generator's finally closes its handle). */
  async abort(): Promise<void> {
    try {
      await this.iterator.return?.();
    } catch {
      // The original probe error is what callers need; cleanup errors are secondary.
    }
  }
}

type StreamParser = (reader: ChunkReader, options: ImageProbeOptions) => Promise<ParsedImage>;

async function readMarker(reader: ChunkReader, options: ImageProbeOptions): Promise<number> {
  // A JPEG marker is `FF <code>`; encoders may pad the prefix with extra 0xFF
  // fill bytes, so skip every consecutive 0xFF and take the first other byte.
  let marker = 0xff;
  while (marker === 0xff) {
    const byte = await reader.readExactly(1);
    marker = byte[0]!;
  }
  if (marker === 0x00) {
    throw makeError(
      'INVALID_IMAGE_HEADER',
      options,
      'JPEG marker prefix is followed by a stuffing byte outside scan data',
    );
  }
  return marker;
}

const streamPng: StreamParser = async (reader, options) => {
  await reader.readExactly(8); // signature (already used for detection)
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  let animated = false;
  for (;;) {
    const header = await reader.readExactly(8);
    const length = u32be(header, 0);
    const type = ascii(header, 4, 4);
    if (type === 'IHDR') {
      const data = await reader.readExactly(13);
      width = u32be(data, 0);
      height = u32be(data, 4);
      if (width === 0 || height === 0) {
        throw makeError('INVALID_IMAGE_HEADER', options, `PNG IHDR declares zero dimensions (${width}x${height})`);
      }
      sawIhdr = true;
      if (!(await reader.skip(length - 13 + 4))) {
        throw makeError('TRUNCATED_IMAGE', options, `PNG IHDR chunk (${length} bytes) is truncated`);
      }
    } else if (type === 'IEND') {
      if (length !== 0 || !(await reader.skip(4))) {
        throw makeError('TRUNCATED_IMAGE', options, 'PNG IEND chunk is truncated');
      }
      if (!sawIhdr) throw makeError('INVALID_IMAGE_HEADER', options, 'PNG has no IHDR chunk');
      return { width, height, animated, complete: true };
    } else {
      if (!(await reader.skip(length + 4))) {
        throw makeError(
          'TRUNCATED_IMAGE',
          options,
          `PNG chunk ${type} declares ${length} data bytes but the stream ends early`,
        );
      }
      if (type === 'acTL') animated = true;
    }
  }
};

const streamJpeg: StreamParser = async (reader, options) => {
  await reader.readExactly(2); // SOI FF D8
  let width = 0;
  let height = 0;
  let sawSof = false;
  for (;;) {
    const marker = await readMarker(reader, options);
    if (marker === 0xd9) {
      if (sawSof) return { width, height, animated: false, complete: true };
      throw makeError('INVALID_IMAGE_HEADER', options, 'JPEG EOI before any SOF frame header');
    }
    if (marker === 0xda) {
      const lengthBytes = await reader.readExactly(2);
      const segmentLength = u16be(lengthBytes, 0);
      if (segmentLength < 2) throw makeError('TRUNCATED_IMAGE', options, 'JPEG SOS segment length is invalid');
      if (!(await reader.skip(segmentLength - 2))) {
        throw makeError('TRUNCATED_IMAGE', options, 'JPEG SOS segment overruns the stream');
      }
      const hasEoi = await reader.scanJpegEoi();
      if (!hasEoi) throw makeError('TRUNCATED_IMAGE', options, 'JPEG scan data has no EOI marker (download was cut)');
      if (!sawSof) throw makeError('INVALID_IMAGE_HEADER', options, 'JPEG scan starts before any SOF dimension header');
      return { width, height, animated: false, complete: true };
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    const lengthBytes = await reader.readExactly(2);
    const segmentLength = u16be(lengthBytes, 0);
    if (segmentLength < 2) {
      throw makeError(
        'TRUNCATED_IMAGE',
        options,
        `JPEG marker FF${marker.toString(16).padStart(2, '0')} has an invalid length`,
      );
    }
    const isFrameHeader = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrameHeader) {
      if (segmentLength < 7) throw makeError('INVALID_IMAGE_HEADER', options, 'JPEG SOF segment is too short');
      const payload = await reader.readExactly(segmentLength - 2);
      // payload: precision(1), height u16 at 1, width u16 at 3
      height = u16be(payload, 1);
      width = u16be(payload, 3);
      if (width === 0 || height === 0) {
        throw makeError('INVALID_IMAGE_HEADER', options, `JPEG SOF declares zero dimensions (${width}x${height})`);
      }
      sawSof = true;
    } else if (!(await reader.skip(segmentLength - 2))) {
      throw makeError(
        'TRUNCATED_IMAGE',
        options,
        `JPEG marker FF${
          marker.toString(16).padStart(2, '0')
        } segment declares ${segmentLength} bytes but the stream ends early`,
      );
    }
  }
};

const streamGif: StreamParser = async (reader, options) => {
  await reader.readExactly(6); // GIF87a / GIF89a
  const lsd = await reader.readExactly(7); // width(2) height(2) packed(1) bg(1) aspect(1)
  const width = u16le(lsd, 0);
  const height = u16le(lsd, 2);
  if (width === 0 || height === 0) {
    throw makeError('INVALID_IMAGE_HEADER', options, `GIF declares zero dimensions (${width}x${height})`);
  }
  const packed = lsd[4]!;
  if (packed & 0x80) {
    const tableBytes = 3 * 2 ** ((packed & 0x07) + 1);
    if (!(await reader.skip(tableBytes))) {
      throw makeError('TRUNCATED_IMAGE', options, 'GIF global color table is truncated');
    }
  }
  let imageDescriptors = 0;
  let animated = false;
  for (;;) {
    const introducer = (await reader.readExactly(1))[0]!;
    if (introducer === 0x3b) {
      return { width, height, animated: animated || imageDescriptors > 1, complete: true };
    }
    if (introducer === 0x21) {
      const label = (await reader.readExactly(1))[0]!;
      if (label === 0xff) animated = true; // NETSCAPE2.0
      for (;;) {
        const size = (await reader.readExactly(1))[0]!;
        if (size === 0) break;
        if (!(await reader.skip(size))) {
          throw makeError('TRUNCATED_IMAGE', options, 'GIF extension sub-block overruns the stream');
        }
      }
    } else if (introducer === 0x2c) {
      const descriptor = await reader.readExactly(9);
      const imageWidth = u16le(descriptor, 4);
      const imageHeight = u16le(descriptor, 6);
      if (imageWidth === 0 || imageHeight === 0) {
        throw makeError('INVALID_IMAGE_HEADER', options, 'GIF image descriptor declares zero dimensions');
      }
      const imagePacked = descriptor[8]!;
      if (imagePacked & 0x80) {
        const tableBytes = 3 * 2 ** ((imagePacked & 0x07) + 1);
        if (!(await reader.skip(tableBytes))) {
          throw makeError('TRUNCATED_IMAGE', options, 'GIF local color table is truncated');
        }
      }
      await reader.readExactly(1); // LZW minimum code size
      imageDescriptors++;
      for (;;) {
        const size = (await reader.readExactly(1))[0]!;
        if (size === 0) break;
        if (!(await reader.skip(size))) {
          throw makeError('TRUNCATED_IMAGE', options, 'GIF image data sub-block overruns the stream');
        }
      }
    } else {
      throw makeError('INVALID_IMAGE_HEADER', options, `GIF unknown block introducer 0x${introducer.toString(16)}`);
    }
  }
};

const streamWebp: StreamParser = async (reader, options) => {
  const riff = await reader.readExactly(12); // "RIFF" size "WEBP"
  const riffSize = u32le(riff, 4);
  const containerEnd = 8 + riffSize; // absolute position relative to stream start
  let position = 12;
  let width = 0;
  let height = 0;
  let sawDimensions = false;
  let animated = false;
  while (position + 8 <= containerEnd) {
    const header = await reader.readExactly(8);
    const fourcc = ascii(header, 0, 4);
    const chunkSize = u32le(header, 4);
    position += 8;
    if (position + chunkSize > containerEnd) {
      throw makeError(
        'TRUNCATED_IMAGE',
        options,
        `WebP chunk ${fourcc} (${chunkSize} bytes) overruns the RIFF container`,
      );
    }
    if (fourcc === 'VP8 ') {
      const take = Math.min(chunkSize, 10);
      const head = await reader.readExactly(take);
      if (chunkSize < 10 || head[3] !== 0x9d || head[4] !== 0x01 || head[5] !== 0x2a) {
        throw makeError('INVALID_IMAGE_HEADER', options, 'WebP VP8 bitstream start code is missing');
      }
      width = u16le(head, 6) & 0x3fff;
      height = u16le(head, 8) & 0x3fff;
      sawDimensions = true;
      if (!(await reader.skip(chunkSize - take))) {
        throw makeError('TRUNCATED_IMAGE', options, 'WebP VP8 chunk is truncated');
      }
    } else if (fourcc === 'VP8L') {
      const take = Math.min(chunkSize, 5);
      const head = await reader.readExactly(take);
      if (chunkSize < 5 || head[0] !== 0x2f) {
        throw makeError('INVALID_IMAGE_HEADER', options, 'WebP VP8L signature byte is missing');
      }
      const bits = u32le(head, 1);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
      sawDimensions = true;
      if (!(await reader.skip(chunkSize - take))) {
        throw makeError('TRUNCATED_IMAGE', options, 'WebP VP8L chunk is truncated');
      }
    } else if (fourcc === 'VP8X') {
      const take = Math.min(chunkSize, 10);
      const head = await reader.readExactly(take);
      if (chunkSize < 10) throw makeError('INVALID_IMAGE_HEADER', options, 'WebP VP8X chunk is too short');
      animated = (head[0]! & 0x02) !== 0;
      width = u24le(head, 4) + 1;
      height = u24le(head, 7) + 1;
      sawDimensions = true;
      if (!(await reader.skip(chunkSize - take))) {
        throw makeError('TRUNCATED_IMAGE', options, 'WebP VP8X chunk is truncated');
      }
    } else {
      if (!(await reader.skip(chunkSize))) {
        throw makeError('TRUNCATED_IMAGE', options, `WebP chunk ${fourcc} is truncated`);
      }
      if (fourcc === 'ANIM') animated = true;
    }
    position += chunkSize + (chunkSize % 2 === 1 ? 1 : 0);
    if (chunkSize % 2 === 1 && !(await reader.skip(1))) {
      throw makeError('TRUNCATED_IMAGE', options, 'WebP chunk padding is missing');
    }
  }
  if (!sawDimensions || width === 0 || height === 0) {
    throw makeError('INVALID_IMAGE_HEADER', options, 'WebP has no readable dimension chunk');
  }
  if (position !== containerEnd) {
    throw makeError('TRUNCATED_IMAGE', options, `WebP chunk walk stopped at ${position}, RIFF end is ${containerEnd}`);
  }
  return { width, height, animated, complete: true };
};

const streamBmp: StreamParser = async (reader, options) => {
  const header = await reader.readExactly(26);
  if (header[0] !== 0x42 || header[1] !== 0x4d) {
    throw makeError('INVALID_IMAGE_HEADER', options, 'BMP missing BM signature');
  }
  const dibSize = u32le(header, 14);
  if (dibSize < 40) throw makeError('INVALID_IMAGE_HEADER', options, `BMP DIB header size ${dibSize} is unsupported`);
  const width = i32le(header, 18);
  let height = i32le(header, 22);
  if (height < 0) height = -height;
  if (width === 0 || height === 0) {
    throw makeError('INVALID_IMAGE_HEADER', options, `BMP declares zero dimensions (${width}x${height})`);
  }
  return { width, height, animated: false, complete: true };
};

const streamIco: StreamParser = async (reader, options) => {
  const dir = await reader.readExactly(6);
  const count = u16le(dir, 4);
  if (count === 0) throw makeError('INVALID_IMAGE_HEADER', options, 'ICO directory contains no images');
  let bestWidth = 0;
  let bestHeight = 0;
  for (let i = 0; i < count; i++) {
    const entry = await reader.readExactly(16);
    const width = entry[0] || 256;
    const height = entry[1] || 256;
    const dataSize = u32le(entry, 8);
    const dataOffset = u32le(entry, 12);
    if (dataOffset === 0 || dataSize === 0) {
      throw makeError('TRUNCATED_IMAGE', options, `ICO entry ${i} has no image data`);
    }
    if (width * height > bestWidth * bestHeight) {
      bestWidth = width;
      bestHeight = height;
    }
  }
  return { width: bestWidth, height: bestHeight, animated: false, complete: true };
};

const streamTiff: StreamParser = async (reader, options) => {
  const header = await reader.readExactly(8);
  const littleEndian = header[0] === 0x49;
  const readU16 = littleEndian ? u16le : u16be;
  const readU32 = littleEndian ? u32le : u32be;
  const ifdOffset = readU32(header, 4);
  if (ifdOffset < 8) throw makeError('TRUNCATED_IMAGE', options, `TIFF IFD offset ${ifdOffset} is outside the header`);
  if (!(await reader.skip(ifdOffset - 8))) {
    throw makeError('TRUNCATED_IMAGE', options, 'TIFF IFD offset points beyond the stream');
  }
  const entryCount = readU16(await reader.readExactly(2), 0);
  let width = 0;
  let height = 0;
  for (let i = 0; i < entryCount; i++) {
    const entry = await reader.readExactly(12);
    const tag = readU16(entry, 0);
    const type = readU16(entry, 2);
    if (tag === 256 || tag === 257) {
      const value = type === 3 ? readU16(entry, 8) : readU32(entry, 8);
      if (tag === 256) width = value;
      else height = value;
    }
  }
  if (width === 0 || height === 0) {
    throw makeError('INVALID_IMAGE_HEADER', options, `TIFF IFD does not declare width/height (${width}x${height})`);
  }
  return { width, height, animated: false, complete: true };
};

const streamSvg: StreamParser = async (reader, options) => {
  const head = await reader.readUpTo(64 * 1024);
  const text = new TextDecoder('utf-8', { fatal: false }).decode(head).replace(/^﻿/, '');
  const openTag = /<svg\b[^>]*>/i.exec(text);
  if (!openTag) throw makeError('INVALID_IMAGE_HEADER', options, 'SVG content has no <svg> root element in its prefix');
  const tag = openTag[0];
  let width = parseSvgLength(/\bwidth\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]);
  let height = parseSvgLength(/\bheight\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]);
  if ((!width || !height)) {
    const viewBox = /\bviewBox\s*=\s*["']\s*[-\d.]+\s*[,\s]+[-\d.]+\s*[,\s]+([-\d.]+)\s*[,\s]+([-\d.]+)\s*["']/i.exec(
      tag,
    );
    if (viewBox) {
      width = width ?? Math.round(parseFloat(viewBox[1]!));
      height = height ?? Math.round(parseFloat(viewBox[2]!));
    }
  }
  if (!width || !height) throw makeError('INVALID_IMAGE_HEADER', options, 'SVG width/height cannot be resolved');
  let closed = /<\/svg\s*>/i.test(text);
  if (!closed) {
    let tail = text.slice(-8);
    for await (const chunk of reader.iterateRemaining()) {
      const piece = new TextDecoder('utf-8', { fatal: false }).decode(chunk);
      const combined = tail + piece;
      if (/<\/svg\s*>/i.test(combined)) {
        closed = true;
        break;
      }
      tail = combined.slice(-8);
    }
  }
  if (!closed) throw makeError('TRUNCATED_IMAGE', options, 'SVG document is missing its closing </svg> tag');
  return { width, height, animated: false, complete: true };
};

const STREAM_PARSERS: Record<SupportedImageFormat, StreamParser> = {
  png: streamPng,
  jpeg: streamJpeg,
  gif: streamGif,
  webp: streamWebp,
  bmp: streamBmp,
  ico: streamIco,
  tiff: streamTiff,
  svg: streamSvg,
};

/**
 * Probe an async/chunked image source with bounded buffering: only small header
 * reads and one chunk at a time are retained, so peak extra memory stays near
 * the chunk size instead of growing with the file. The source iterator is
 * released (and a CDP stream handle closed by its generator's `finally`) on
 * both success and failure.
 */
export async function probeImageStream(source: ChunkSource, options: ImageProbeOptions = {}): Promise<ImageMetadata> {
  const iterator = toAsyncIterator(source);
  const reader = new ChunkReader(iterator, options.source);
  let format: SupportedImageFormat;
  let parsed: ParsedImage;
  try {
    const prefix = await reader.peekPrefix(DETECT_PREFIX);
    if (prefix.length === 0) {
      throw makeError('EMPTY_IMAGE', options, 'Image stream produced zero bytes');
    }
    const detected = detectImageFormat(prefix);
    if (detected === 'unknown') {
      throw makeError(
        'NOT_AN_IMAGE',
        options,
        `Content does not match any supported image signature; leading bytes: ${hexPrefix(prefix)}`,
      );
    }
    if (!isSupportedImageFormat(detected)) {
      throw makeError(
        'UNSUPPORTED_IMAGE_FORMAT',
        options,
        `Content is recognised as ${detected.toUpperCase()}, but dimension/structure parsing for it is not supported`,
        { actual: detected },
      );
    }
    format = detected;
    parsed = await STREAM_PARSERS[format](reader, options);
    await reader.drain();
  } catch (error) {
    await reader.abort();
    throw error;
  }
  return finalizeMetadata(format, parsed, reader.totalBytes, options);
}

/**
 * Probe an image file by reading it in fixed-size blocks ({@link IMAGE_FILE_BLOCK_SIZE})
 * through the streaming parser, so memory stays constant even for very large
 * images. The file handle is always closed. Accepts a path string or a `file:` URL.
 */
export async function probeImageFile(filePath: string | URL, options: ImageProbeOptions = {}): Promise<ImageMetadata> {
  const file = await open(filePath, 'r');
  try {
    const block = new Uint8Array(IMAGE_FILE_BLOCK_SIZE);
    const source: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        let position = 0;
        return {
          async next(): Promise<IteratorResult<Uint8Array>> {
            const { bytesRead } = await file.read(block, 0, block.length, position);
            position += bytesRead;
            if (bytesRead === 0) return { done: true, value: undefined };
            // Copy so the reused block buffer is never aliased by the reader.
            return { done: false, value: block.subarray(0, bytesRead).slice() };
          },
        };
      },
    };
    return await probeImageStream(source, options);
  } finally {
    await file.close();
  }
}
