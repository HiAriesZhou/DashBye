import { inflateSync } from 'node:zlib';
import { isValidPngBitDepth } from './image-meta.js';

export type DecodedRgbImage = {
  width: number;
  height: number;
  // Flattened on #ffffff, 3 bytes per pixel (R, G, B).
  rgb: Uint8Array;
};

const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_PIXELS = 32 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

// Adam7 interlace passes: [xStart, yStart, xStep, yStep]
const ADAM7: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

function uint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! * 0x1000000) +
      ((bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!)) >>> 0
  );
}

function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterScanline(
  filterType: number,
  raw: Uint8Array,
  rawOffset: number,
  row: Uint8Array,
  prev: Uint8Array | null,
  rowBytes: number,
  bpp: number,
): void {
  if (filterType === 0) {
    row.set(raw.subarray(rawOffset, rawOffset + rowBytes));
    return;
  }
  if (filterType === 1) {
    for (let i = 0; i < rowBytes; i += 1) {
      const left = i >= bpp ? row[i - bpp]! : 0;
      row[i] = (raw[rawOffset + i]! + left) & 0xff;
    }
    return;
  }
  if (filterType === 2) {
    for (let i = 0; i < rowBytes; i += 1) {
      const up = prev ? prev[i]! : 0;
      row[i] = (raw[rawOffset + i]! + up) & 0xff;
    }
    return;
  }
  if (filterType === 3) {
    for (let i = 0; i < rowBytes; i += 1) {
      const left = i >= bpp ? row[i - bpp]! : 0;
      const up = prev ? prev[i]! : 0;
      row[i] = (raw[rawOffset + i]! + ((left + up) >> 1)) & 0xff;
    }
    return;
  }
  if (filterType === 4) {
    for (let i = 0; i < rowBytes; i += 1) {
      const left = i >= bpp ? row[i - bpp]! : 0;
      const up = prev ? prev[i]! : 0;
      const upLeft = prev && i >= bpp ? prev[i - bpp]! : 0;
      row[i] = (raw[rawOffset + i]! + paeth(left, up, upLeft)) & 0xff;
    }
    return;
  }
  throw new Error(`unsupported PNG filter type: ${filterType}`);
}

function blendWhite(channel: number, alpha: number): number {
  if (alpha === 255) return channel;
  if (alpha === 0) return 255;
  return ((channel * alpha + 255 * (255 - alpha) + 127) / 255) | 0;
}

function scaleSample(sample: number, bitDepth: number): number {
  if (bitDepth === 8) return sample;
  if (bitDepth === 1) return sample ? 255 : 0;
  if (bitDepth === 2) return sample * 85;
  if (bitDepth === 4) return sample * 17;
  return sample;
}

function channelsForColorType(colorType: number): number {
  switch (colorType) {
    case 0: return 1;
    case 2: return 3;
    case 3: return 1;
    case 4: return 2;
    case 6: return 4;
    default: throw new Error(`unsupported PNG color type: ${colorType}`);
  }
}

function decodePng(bytes: Uint8Array): DecodedRgbImage {
  if (bytes.length < 33) throw new Error('invalid PNG: truncated header');
  const ihdrLen = uint32BE(bytes, 8);
  const ihdrType = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (ihdrLen !== 13 || ihdrType !== 'IHDR') throw new Error('invalid PNG: missing IHDR');

  const width = uint32BE(bytes, 16);
  const height = uint32BE(bytes, 20);
  const bitDepth = bytes[24]!;
  const colorType = bytes[25]!;
  const compression = bytes[26]!;
  const filterMethod = bytes[27]!;
  const interlace = bytes[28]!;

  if (width === 0 || height === 0 || width * height > MAX_PIXELS) {
    throw new Error('invalid PNG: dimensions out of bounds');
  }
  if (!isValidPngBitDepth(colorType, bitDepth)) {
    throw new Error('invalid PNG: unsupported color type or bit depth');
  }
  if (compression !== 0 || filterMethod !== 0 || (interlace !== 0 && interlace !== 1)) {
    throw new Error('invalid PNG: unsupported header options');
  }

  const channels = channelsForColorType(colorType);
  const idatChunks: Uint8Array[] = [];
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;

  let offset = 33;
  while (offset + 12 <= bytes.length) {
    const length = uint32BE(bytes, offset);
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) throw new Error('invalid PNG: truncated chunk');
    if (type === 'PLTE') {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trns = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (!idatChunks.length) throw new Error('invalid PNG: missing IDAT');
  if (colorType === 3 && (!palette || palette.length < 3 || palette.length % 3 !== 0)) {
    throw new Error('invalid PNG: missing or invalid PLTE');
  }

  const bitsPerPixel = channels * bitDepth;
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const rowBytesForWidth = (w: number) => Math.ceil((w * bitsPerPixel) / 8);

  let expectedInflatedBytes = 0;
  if (interlace === 0) {
    expectedInflatedBytes = height * (1 + rowBytesForWidth(width));
  } else {
    for (const [xStart, yStart, xStep, yStep] of ADAM7) {
      const pw = Math.ceil((width - xStart) / xStep);
      const ph = Math.ceil((height - yStart) / yStep);
      if (pw > 0 && ph > 0) expectedInflatedBytes += ph * (1 + rowBytesForWidth(pw));
    }
  }

  const compressed = idatChunks.length === 1 ? idatChunks[0]! : Buffer.concat(idatChunks);
  const inflated = inflateSync(compressed, { maxOutputLength: expectedInflatedBytes + 64 });
  if (inflated.length < expectedInflatedBytes) throw new Error('invalid PNG: truncated image data');

  const rgb = new Uint8Array(width * height * 3);
  const trnsGrey = colorType === 0 && trns && trns.length >= 2 ? ((trns[0]! << 8) | trns[1]!) : -1;
  const trnsR = colorType === 2 && trns && trns.length >= 6 ? ((trns[0]! << 8) | trns[1]!) : -1;
  const trnsG = colorType === 2 && trns && trns.length >= 6 ? ((trns[2]! << 8) | trns[3]!) : -1;
  const trnsB = colorType === 2 && trns && trns.length >= 6 ? ((trns[4]! << 8) | trns[5]!) : -1;

  const writePixel = (x: number, y: number, r: number, g: number, b: number, a: number) => {
    const out = (y * width + x) * 3;
    rgb[out] = blendWhite(r, a);
    rgb[out + 1] = blendWhite(g, a);
    rgb[out + 2] = blendWhite(b, a);
  };

  const decodePass = (
    rawOffsetStart: number,
    xStart: number,
    yStart: number,
    xStep: number,
    yStep: number,
  ): number => {
    const pw = Math.ceil((width - xStart) / xStep);
    const ph = Math.ceil((height - yStart) / yStep);
    if (pw <= 0 || ph <= 0) return rawOffsetStart;
    const rowBytes = rowBytesForWidth(pw);
    let prev: Uint8Array | null = null;
    let cur = new Uint8Array(rowBytes);
    let nextBuf = new Uint8Array(rowBytes);
    let rawPos = rawOffsetStart;

    for (let py = 0; py < ph; py += 1) {
      const filterType = inflated[rawPos]!;
      rawPos += 1;
      unfilterScanline(filterType, inflated, rawPos, cur, prev, rowBytes, bpp);
      rawPos += rowBytes;
      const y = yStart + py * yStep;

      if (colorType === 6 && bitDepth === 8) {
        for (let px = 0; px < pw; px += 1) {
          const i = px * 4;
          writePixel(xStart + px * xStep, y, cur[i]!, cur[i + 1]!, cur[i + 2]!, cur[i + 3]!);
        }
      } else if (colorType === 2 && bitDepth === 8) {
        for (let px = 0; px < pw; px += 1) {
          const i = px * 3;
          const r = cur[i]!;
          const g = cur[i + 1]!;
          const b = cur[i + 2]!;
          const a = (r === trnsR && g === trnsG && b === trnsB) ? 0 : 255;
          writePixel(xStart + px * xStep, y, r, g, b, a);
        }
      } else if (colorType === 3) {
        const mask = (1 << bitDepth) - 1;
        const perByte = 8 / bitDepth;
        for (let px = 0; px < pw; px += 1) {
          const byteVal = cur[(px / perByte) | 0]!;
          const shift = 8 - bitDepth * ((px % perByte) + 1);
          const idx = (byteVal >> shift) & mask;
          const p = idx * 3;
          if (p + 2 >= palette!.length) throw new Error('invalid PNG: palette index out of range');
          const a = trns && idx < trns.length ? trns[idx]! : 255;
          writePixel(xStart + px * xStep, y, palette![p]!, palette![p + 1]!, palette![p + 2]!, a);
        }
      } else if (colorType === 0) {
        if (bitDepth === 16) {
          for (let px = 0; px < pw; px += 1) {
            const rawVal = (cur[px * 2]! << 8) | cur[px * 2 + 1]!;
            const g = cur[px * 2]!;
            const a = rawVal === trnsGrey ? 0 : 255;
            writePixel(xStart + px * xStep, y, g, g, g, a);
          }
        } else {
          const mask = (1 << bitDepth) - 1;
          const perByte = 8 / bitDepth;
          for (let px = 0; px < pw; px += 1) {
            const byteVal = cur[(px / perByte) | 0]!;
            const shift = 8 - bitDepth * ((px % perByte) + 1);
            const rawVal = (byteVal >> shift) & mask;
            const g = scaleSample(rawVal, bitDepth);
            const a = rawVal === trnsGrey ? 0 : 255;
            writePixel(xStart + px * xStep, y, g, g, g, a);
          }
        }
      } else if (colorType === 4) {
        if (bitDepth === 16) {
          for (let px = 0; px < pw; px += 1) {
            const g = cur[px * 4]!;
            const a = cur[px * 4 + 2]!;
            writePixel(xStart + px * xStep, y, g, g, g, a);
          }
        } else {
          for (let px = 0; px < pw; px += 1) {
            const g = cur[px * 2]!;
            const a = cur[px * 2 + 1]!;
            writePixel(xStart + px * xStep, y, g, g, g, a);
          }
        }
      } else if (colorType === 2 && bitDepth === 16) {
        for (let px = 0; px < pw; px += 1) {
          const i = px * 6;
          const r16 = (cur[i]! << 8) | cur[i + 1]!;
          const g16 = (cur[i + 2]! << 8) | cur[i + 3]!;
          const b16 = (cur[i + 4]! << 8) | cur[i + 5]!;
          const a = (r16 === trnsR && g16 === trnsG && b16 === trnsB) ? 0 : 255;
          writePixel(xStart + px * xStep, y, cur[i]!, cur[i + 2]!, cur[i + 4]!, a);
        }
      } else if (colorType === 6 && bitDepth === 16) {
        for (let px = 0; px < pw; px += 1) {
          const i = px * 8;
          writePixel(xStart + px * xStep, y, cur[i]!, cur[i + 2]!, cur[i + 4]!, cur[i + 6]!);
        }
      } else {
        throw new Error(`unsupported PNG format: colorType=${colorType}, bitDepth=${bitDepth}`);
      }

      prev = cur;
      const swap = cur;
      cur = nextBuf;
      nextBuf = swap;
    }
    return rawPos;
  };

  if (interlace === 0) {
    decodePass(0, 0, 0, 1, 1);
  } else {
    let rawPos = 0;
    for (const [xStart, yStart, xStep, yStep] of ADAM7) {
      rawPos = decodePass(rawPos, xStart, yStart, xStep, yStep);
    }
  }

  return { width, height, rgb };
}

type JpegModule = {
  decode: (
    jpegData: Uint8Array,
    opts?: {
      useTArray?: boolean;
      formatAsRGBA?: boolean;
      tolerantDecoding?: boolean;
      maxResolutionInMP?: number;
      maxMemoryUsageInMB?: number;
    },
  ) => { width: number; height: number; data: Uint8Array };
};

let jpegModulePromise: Promise<JpegModule> | null = null;

function loadJpeg(): Promise<JpegModule> {
  if (!jpegModulePromise) {
    jpegModulePromise = import('jpeg-js')
      .then(mod => (mod.default ?? mod) as unknown as JpegModule)
      .catch(error => {
        jpegModulePromise = null;
        throw error;
      });
  }
  return jpegModulePromise;
}

async function decodeJpeg(bytes: Uint8Array): Promise<DecodedRgbImage> {
  const jpeg = await loadJpeg();
  const decoded = jpeg.decode(bytes, {
    useTArray: true,
    formatAsRGBA: false,
    maxResolutionInMP: 32,
    maxMemoryUsageInMB: 256,
  });
  const { width, height, data } = decoded;
  if (width <= 0 || height <= 0 || width * height > MAX_PIXELS) {
    throw new Error('invalid JPEG: dimensions out of bounds');
  }
  const expectedBytes = width * height * 3;
  if (data.length !== expectedBytes) {
    throw new Error('invalid JPEG: unexpected decoded pixel buffer size');
  }
  return { width, height, rgb: data };
}

export async function decodeImageToRgb(bytes: Uint8Array): Promise<DecodedRgbImage> {
  if (bytes.length > MAX_INPUT_BYTES) throw new Error('image exceeds maximum supported size');
  if (isPng(bytes)) return decodePng(bytes);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return decodeJpeg(bytes);
  throw new Error('unsupported image format (expected PNG or JPEG)');
}
