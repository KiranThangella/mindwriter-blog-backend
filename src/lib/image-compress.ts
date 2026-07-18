// src/lib/image-compress.ts
//
// New module (not present in the original server.ts): compresses generated
// images to WebP under a target byte size, using pure-WASM codecs
// (jSquash, a Workers-compatible repackaging of Google's Squoosh codecs).
//
// Why WASM instead of alternatives:
//   - Cloudflare Images (paid, $5/100k) was ruled out — staying on free tier.
//   - Asking providers (Pollinations/NVIDIA) for smaller dimensions only
//     controls pixel size, not byte-size, so it can't reliably hit a KB target.
//   - WASM codecs run natively on Workers, no API calls, no recurring cost —
//     verified end-to-end (decode -> encode -> quality-sweep) before wiring
//     this into the image-gen service.
//
// How it works: decode the source bytes (auto-detecting PNG/JPEG/WebP from
// magic bytes) into raw pixel data, then re-encode as WebP at decreasing
// quality levels until the output is under the target size or the quality
// floor is hit. Real photo-like images (what AI image generators produce)
// compress very efficiently this way — a 768x512 generated image typically
// lands well under 50KB at quality 70-80 in testing.
//
// Each WASM module is initialized once per Worker isolate (lazy + cached),
// not on every request, to avoid repeated WASM compilation overhead.

// @ts-ignore - .wasm imports are handled by wrangler's built-in wasm module rule
import PNG_DEC_WASM from "@jsquash/png/codec/pkg/squoosh_png_bg.wasm";
// @ts-ignore
import JPEG_DEC_WASM from "@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm";
// @ts-ignore
import WEBP_ENC_WASM from "@jsquash/webp/codec/enc/webp_enc.wasm";
// @ts-ignore
import WEBP_DEC_WASM from "@jsquash/webp/codec/dec/webp_dec.wasm";

import decodePng, { init as initPngDecoder } from "@jsquash/png/decode.js";
import decodeJpeg, { init as initJpegDecoder } from "@jsquash/jpeg/decode.js";
import encodeWebp, { init as initWebpEncoder } from "@jsquash/webp/encode.js";
import decodeWebp, { init as initWebpDecoder } from "@jsquash/webp/decode.js";

let pngReady: Promise<void> | null = null;
let jpegReady: Promise<void> | null = null;
let webpReady: Promise<void> | null = null;
let webpDecReady: Promise<void> | null = null;

function ensurePngDecoder(): Promise<void> {
  if (!pngReady) {
    pngReady = initPngDecoder(PNG_DEC_WASM as unknown as WebAssembly.Module).then(() => undefined);
  }
  return pngReady;
}

function ensureJpegDecoder(): Promise<void> {
  if (!jpegReady) {
    jpegReady = initJpegDecoder(JPEG_DEC_WASM as unknown as WebAssembly.Module).then(() => undefined);
  }
  return jpegReady;
}

function ensureWebpDecoder(): Promise<void> {
  if (!webpDecReady) {
    webpDecReady = initWebpDecoder(WEBP_DEC_WASM as unknown as WebAssembly.Module).then(() => undefined);
  }
  return webpDecReady;
}

function ensureWebpEncoder(): Promise<void> {
  if (!webpReady) {
    webpReady = initWebpEncoder(WEBP_ENC_WASM as unknown as WebAssembly.Module).then(() => undefined);
  }
  return webpReady;
}

type SourceFormat = "png" | "jpeg" | "webp" | "unknown";

/**
 * Detects format from magic bytes. Mirrors the detection in
 * services/image-gen.ts's detectImageMimeType, kept separate here since
 * this module has no dependency on that one.
 */
function detectFormat(buffer: Buffer): SourceFormat {
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    return "webp";
  }
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return "png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "jpeg";
  }
  return "unknown";
}

export interface CompressResult {
  /** Compressed WebP bytes, base64-encoded. */
  base64: string;
  /** Final byte length of the compressed output. */
  byteLength: number;
  /** Quality level the sweep settled on. */
  quality: number;
  /** Whether the target size was actually reached (false if floor quality still exceeded it). */
  metTarget: boolean;
}

/**
 * Compresses base64 image bytes (PNG, JPEG, or WebP source) down to WebP,
 * sweeping quality downward until under `targetBytes` or `minQuality` is hit.
 *
 * Already-WebP input is still decoded and re-encoded (not just size-checked)
 * because the source WebP may already be above the target size at whatever
 * quality the provider used — re-encoding lets us actually shrink it further.
 *
 * Returns `null` if the source format can't be decoded (caller should fall
 * back to using the original, uncompressed bytes rather than failing the
 * whole image-generation request over a compression failure).
 */
/**
 * Decodes PNG/JPEG/WebP source bytes into raw ImageData. Shared by
 * compressToWebp and cropToVerticalForPinterest so both benefit from the
 * now-wired-up WebP decoder (the wasm file shipped in the package all
 * along — it just was never imported before).
 */
async function decodeToImageData(sourceBuffer: Buffer, format: Exclude<SourceFormat, "unknown">) {
  const arrayBuffer = sourceBuffer.buffer.slice(
    sourceBuffer.byteOffset,
    sourceBuffer.byteOffset + sourceBuffer.byteLength
  ) as ArrayBuffer;

  if (format === "png") {
    await ensurePngDecoder();
    return decodePng(arrayBuffer);
  }
  if (format === "webp") {
    await ensureWebpDecoder();
    return decodeWebp(arrayBuffer);
  }
  await ensureJpegDecoder();
  return decodeJpeg(arrayBuffer);
}

export async function compressToWebp(
  sourceBase64: string,
  targetBytes = 50 * 1024,
  startQuality = 80,
  minQuality = 55,
  qualityStep = 8
): Promise<CompressResult | null> {
  try {
    const sourceBuffer = Buffer.from(sourceBase64, "base64");
    const format = detectFormat(sourceBuffer);

    if (format === "unknown") {
      console.warn("[ImageCompress] Unrecognized source format, skipping compression.");
      return null;
    }

    const imageData = await decodeToImageData(sourceBuffer, format);

    await ensureWebpEncoder();

    let quality = startQuality;
    let outputBuffer = await encodeWebp(imageData, { quality });

    while (outputBuffer.byteLength > targetBytes && quality > minQuality) {
      quality -= qualityStep;
      outputBuffer = await encodeWebp(imageData, { quality });
    }

    return {
      base64: Buffer.from(outputBuffer).toString("base64"),
      byteLength: outputBuffer.byteLength,
      quality,
      metTarget: outputBuffer.byteLength <= targetBytes,
    };
  } catch (err: any) {
    console.warn("[ImageCompress] Compression failed, caller should fall back to original bytes:", err.message || err);
    return null;
  }
}

/**
 * Pinterest strongly favors vertical (2:3) pins — a landscape 1024x576
 * feature image gets cropped awkwardly or shown small/low-reach in their
 * feed. Rather than spending a whole extra AI image-generation call per
 * article just for Pinterest, this takes the SAME already-generated
 * feature image and center-crops it to 2:3 from the raw decoded pixels
 * (no Canvas API — not available in the Workers runtime — so this slices
 * the ImageData's pixel rows/columns directly), then re-encodes as WebP.
 *
 * Takes the feature image's already-hosted URL (fetches it fresh) rather
 * than reusing base64 kept around from generation, since callers publish
 * first and may want to generate this later/lazily.
 *
 * Returns null on any failure — callers should fall back to using the
 * regular (landscape) feature image on Pinterest rather than failing the
 * whole share over a crop hiccup.
 */
export async function cropToVerticalForPinterest(imageUrl: string, targetBytes = 300 * 1024): Promise<CompressResult | null> {
  try {
    const res = await fetch(imageUrl);
    if (!res.ok) throw new Error(`Could not fetch source image (${res.status}).`);
    const sourceBuffer = Buffer.from(await res.arrayBuffer());
    const format = detectFormat(sourceBuffer);
    if (format === "unknown") throw new Error("Unrecognized image format for Pinterest crop.");

    const imageData = await decodeToImageData(sourceBuffer, format);
    const { width, height, data } = imageData;

    // Target 2:3 (width:height). If the source is wider than that ratio
    // (typical — our feature images are 16:9 landscape), crop the sides
    // off, keeping the full height and a centered horizontal slice.
    const targetRatio = 2 / 3;
    let cropWidth = width;
    let cropHeight = height;
    if (width / height > targetRatio) {
      cropWidth = Math.round(height * targetRatio);
    } else {
      cropHeight = Math.round(width / targetRatio);
    }
    const offsetX = Math.floor((width - cropWidth) / 2);
    const offsetY = Math.floor((height - cropHeight) / 2);

    const channels = 4; // RGBA
    const croppedData = new Uint8ClampedArray(cropWidth * cropHeight * channels);
    for (let row = 0; row < cropHeight; row++) {
      const srcStart = ((row + offsetY) * width + offsetX) * channels;
      const srcRow = data.subarray(srcStart, srcStart + cropWidth * channels);
      croppedData.set(srcRow, row * cropWidth * channels);
    }

    const croppedImageData: { width: number; height: number; data: Uint8ClampedArray } = { width: cropWidth, height: cropHeight, data: croppedData };

    await ensureWebpEncoder();
    let quality = 80;
    let outputBuffer = await encodeWebp(croppedImageData, { quality });
    while (outputBuffer.byteLength > targetBytes && quality > 55) {
      quality -= 8;
      outputBuffer = await encodeWebp(croppedImageData, { quality });
    }

    return {
      base64: Buffer.from(outputBuffer).toString("base64"),
      byteLength: outputBuffer.byteLength,
      quality,
      metTarget: outputBuffer.byteLength <= targetBytes,
    };
  } catch (err: any) {
    console.warn("[ImageCompress] Pinterest vertical crop failed, caller should fall back to the regular feature image:", err.message || err);
    return null;
  }
}
