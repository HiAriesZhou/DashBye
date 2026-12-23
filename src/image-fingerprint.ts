import { readFile } from 'node:fs/promises';
import { decodeImageToRgb, type DecodedRgbImage } from './image-decode.js';

const signatureSize = 16;
const signatureBytes = signatureSize * signatureSize * 3;
const maximumMeanDifference = 0.012;

// Screenshots need finer detail: a UI redesign changes thin lines and text that a
// 16x16 colour average cannot see. v4 pairs a 64x40 greyscale signature (the 16:10
// store screenshot ratio), compared by its worst 8x8 block, with the 16x16 colour
// signature, compared by its mean. Both must match: greyscale alone misses a
// colour-only change at similar luminance. Block tolerance calibrated on Dashboard
// thumbnails (160x100 CSS px) against local sources: re-encoding noise peaked at
// 0.0155, a Settings redesign measured 0.0357 or more. A text-dense item later
// reached 0.032 on unchanged thumbnails, so the Chrome adapter now fingerprints the
// stored original (dashboard-image.ts); the tolerance remains for re-encoded
// sources such as AMO previews.
const detailWidth = 64;
const detailHeight = 40;
const detailBlock = 8;
const detailBytes = detailWidth * detailHeight;
const maximumBlockDifference = 0.025;

function resizeRgb(image: DecodedRgbImage, dstWidth: number, dstHeight: number): Buffer {
  const { width: srcWidth, height: srcHeight, rgb } = image;
  const out = Buffer.allocUnsafe(dstWidth * dstHeight * 3);
  const scaleX = srcWidth / dstWidth;
  const scaleY = srcHeight / dstHeight;

  // Exact integer box average fast path (covers 1280x800, 640x400, 320x200, 128x128).
  if (Number.isInteger(scaleX) && Number.isInteger(scaleY) && scaleX >= 1 && scaleY >= 1) {
    const invCount = 1 / (scaleX * scaleY);
    const rowStride = srcWidth * 3;
    for (let dy = 0; dy < dstHeight; dy += 1) {
      const syStart = dy * scaleY;
      const syEnd = syStart + scaleY;
      for (let dx = 0; dx < dstWidth; dx += 1) {
        const sxStart = dx * scaleX;
        const sxEnd = sxStart + scaleX;
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        for (let sy = syStart; sy < syEnd; sy += 1) {
          let offset = sy * rowStride + sxStart * 3;
          const endOffset = sy * rowStride + sxEnd * 3;
          while (offset < endOffset) {
            sumR += rgb[offset]!;
            sumG += rgb[offset + 1]!;
            sumB += rgb[offset + 2]!;
            offset += 3;
          }
        }
        const outOffset = (dy * dstWidth + dx) * 3;
        out[outOffset] = Math.round(sumR * invCount);
        out[outOffset + 1] = Math.round(sumG * invCount);
        out[outOffset + 2] = Math.round(sumB * invCount);
      }
    }
    return out;
  }

  // General area-average resampling for arbitrary source dimensions (e.g. 440x280, 1400x560).
  const rowStride = srcWidth * 3;
  for (let dy = 0; dy < dstHeight; dy += 1) {
    const y0 = dy * scaleY;
    const y1 = (dy + 1) * scaleY;
    const iy0 = Math.floor(y0);
    const iy1 = Math.min(srcHeight - 1, Math.max(iy0, Math.ceil(y1) - 1));
    for (let dx = 0; dx < dstWidth; dx += 1) {
      const x0 = dx * scaleX;
      const x1 = (dx + 1) * scaleX;
      const ix0 = Math.floor(x0);
      const ix1 = Math.min(srcWidth - 1, Math.max(ix0, Math.ceil(x1) - 1));
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let totalWeight = 0;
      for (let sy = iy0; sy <= iy1; sy += 1) {
        const wy = Math.min(sy + 1, y1) - Math.max(sy, y0);
        if (wy <= 0) continue;
        const rowBase = sy * rowStride;
        for (let sx = ix0; sx <= ix1; sx += 1) {
          const wx = Math.min(sx + 1, x1) - Math.max(sx, x0);
          if (wx <= 0) continue;
          const w = wx * wy;
          const offset = rowBase + sx * 3;
          sumR += rgb[offset]! * w;
          sumG += rgb[offset + 1]! * w;
          sumB += rgb[offset + 2]! * w;
          totalWeight += w;
        }
      }
      const outOffset = (dy * dstWidth + dx) * 3;
      out[outOffset] = Math.round(sumR / totalWeight);
      out[outOffset + 1] = Math.round(sumG / totalWeight);
      out[outOffset + 2] = Math.round(sumB / totalWeight);
    }
  }
  return out;
}

const SRGB_TO_LINEAR = Float64Array.from({ length: 256 }, (_, value) => {
  const s = value / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
});

function linearToSrgbByte(y: number): number {
  const clamped = y <= 0 ? 0 : y >= 1 ? 1 : y;
  const s = clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * (clamped ** (1 / 2.4)) - 0.055;
  return Math.round(s * 255);
}

function rgbToGreyscale(rgb: Buffer): Buffer {
  const pixels = rgb.length / 3;
  const out = Buffer.allocUnsafe(pixels);
  for (let i = 0, j = 0; i < pixels; i += 1, j += 3) {
    const y = 0.2126 * SRGB_TO_LINEAR[rgb[j]!]! + 0.7152 * SRGB_TO_LINEAR[rgb[j + 1]!]! + 0.0722 * SRGB_TO_LINEAR[rgb[j + 2]!]!;
    out[i] = linearToSrgbByte(y);
  }
  return out;
}

export async function visualHash(input: Uint8Array): Promise<string> {
  const decoded = await decodeImageToRgb(input);
  const colour = resizeRgb(decoded, signatureSize, signatureSize);
  return `v2:${colour.toString('base64url')}`;
}

export async function visualHashFile(path: string): Promise<string> {
  return visualHash(await readFile(path));
}

export async function detailHash(input: Uint8Array): Promise<string> {
  const decoded = await decodeImageToRgb(input);
  const detail = rgbToGreyscale(resizeRgb(decoded, detailWidth, detailHeight));
  const colour = resizeRgb(decoded, signatureSize, signatureSize);
  return `v4:${Buffer.concat([detail, colour]).toString('base64url')}`;
}

export async function detailHashFile(path: string): Promise<string> {
  return detailHash(await readFile(path));
}

function detailSignature(value: string): { detail: Buffer; colour: Buffer } | null {
  if (!value.startsWith('v4:')) return null;
  const pixels = Buffer.from(value.slice(3), 'base64url');
  if (pixels.length !== detailBytes + signatureBytes) return null;
  return { detail: pixels.subarray(0, detailBytes), colour: pixels.subarray(detailBytes) };
}

function blockDifference(left: Buffer, right: Buffer): number {
  let worst = 0;
  for (let top = 0; top < detailHeight; top += detailBlock) {
    for (let start = 0; start < detailWidth; start += detailBlock) {
      let sum = 0;
      for (let y = top; y < top + detailBlock; y += 1) {
        for (let x = start; x < start + detailBlock; x += 1) {
          const index = y * detailWidth + x;
          sum += Math.abs(left[index]! - right[index]!);
        }
      }
      worst = Math.max(worst, sum / (detailBlock * detailBlock) / 255);
    }
  }
  return worst;
}

function signature(value: string): Buffer | null {
  if (!value.startsWith('v2:')) return null;
  const pixels = Buffer.from(value.slice(3), 'base64url');
  return pixels.length === signatureBytes ? pixels : null;
}

function meanDifference(left: Buffer, right: Buffer): number {
  let absoluteDifference = 0;
  for (let index = 0; index < left.length; index += 1) {
    absoluteDifference += Math.abs(left[index]! - right[index]!);
  }
  return absoluteDifference / left.length / 255;
}

// Mean difference between two coarse (v2) fingerprints; other formats compare by identity.
export function visualDifference(left: string, right: string): number {
  const leftPixels = signature(left);
  const rightPixels = signature(right);
  if (!leftPixels || !rightPixels) return left === right ? 0 : 1;
  return meanDifference(leftPixels, rightPixels);
}

export function visuallyEqual(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return left === right;
  const leftDetail = detailSignature(left);
  const rightDetail = detailSignature(right);
  if (leftDetail && rightDetail) {
    return blockDifference(leftDetail.detail, rightDetail.detail) <= maximumBlockDifference
      && meanDifference(leftDetail.colour, rightDetail.colour) <= maximumMeanDifference;
  }
  return visualDifference(left, right) <= maximumMeanDifference;
}
