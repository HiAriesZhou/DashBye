export type ImageFormat = 'png' | 'jpeg' | 'other';

export type ImageMeta = {
  format: ImageFormat;
  width: number;
  height: number;
  hasAlpha: boolean;
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const VALID_PNG_DEPTHS: Record<number, readonly number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

export function isValidPngBitDepth(colorType: number, bitDepth: number): boolean {
  const allowedDepths = VALID_PNG_DEPTHS[colorType];
  return Boolean(allowedDepths && allowedDepths.includes(bitDepth));
}

function matchesPrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix[index]) return false;
  }
  return true;
}

function uint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! * 0x1000000) +
      ((bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!)) >>> 0
  );
}

function uint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function chunkType(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

function readPngMeta(bytes: Uint8Array): ImageMeta {
  if (bytes.length < 33) throw new Error('invalid PNG: truncated header');
  const ihdrLength = uint32BE(bytes, 8);
  if (ihdrLength !== 13 || chunkType(bytes, 12) !== 'IHDR') {
    throw new Error('invalid PNG: missing IHDR chunk');
  }
  const width = uint32BE(bytes, 16);
  const height = uint32BE(bytes, 20);
  const bitDepth = bytes[24]!;
  const colorType = bytes[25]!;
  const compression = bytes[26]!;
  const filter = bytes[27]!;
  const interlace = bytes[28]!;
  if (width === 0 || height === 0) throw new Error('invalid PNG: empty dimensions');
  if (!isValidPngBitDepth(colorType, bitDepth)) {
    throw new Error('invalid PNG: unsupported color type or bit depth');
  }
  if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
    throw new Error('invalid PNG: unsupported header options');
  }

  let hasAlpha = colorType === 4 || colorType === 6;
  let sawIdat = false;
  let offset = 33;
  while (offset + 12 <= bytes.length) {
    const length = uint32BE(bytes, offset);
    const type = chunkType(bytes, offset + 4);
    const next = offset + 12 + length;
    if (next > bytes.length) throw new Error('invalid PNG: truncated chunk');
    if (type === 'tRNS' && length > 0) hasAlpha = true;
    if (type === 'IDAT') {
      sawIdat = true;
      break;
    }
    if (type === 'IEND') break;
    offset = next;
  }
  if (!sawIdat) throw new Error('invalid PNG: missing image data');
  return { format: 'png', width, height, hasAlpha };
}

function isSofMarker(marker: number): boolean {
  // Match DCT frame types supported by decodeJpeg (SOF0 baseline, SOF1 extended, SOF2 progressive).
  return marker === 0xc0 || marker === 0xc1 || marker === 0xc2;
}

function readJpegMeta(bytes: Uint8Array): ImageMeta {
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) throw new Error('invalid JPEG: expected marker');
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS before SOF
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.length) throw new Error('invalid JPEG: truncated segment length');
    const length = uint16BE(bytes, offset);
    if (length < 2 || offset + length > bytes.length) {
      throw new Error('invalid JPEG: invalid segment length');
    }
    if (isSofMarker(marker)) {
      if (length < 8) throw new Error('invalid JPEG: truncated SOF segment');
      const precision = bytes[offset + 2]!;
      if (precision !== 8) throw new Error('invalid JPEG: unsupported sample precision');
      const height = uint16BE(bytes, offset + 3);
      const width = uint16BE(bytes, offset + 5);
      if (width === 0 || height === 0) throw new Error('invalid JPEG: empty dimensions');
      return { format: 'jpeg', width, height, hasAlpha: false };
    }
    offset += length;
  }
  throw new Error('invalid JPEG: missing frame header');
}

function isKnownOtherImage(bytes: Uint8Array): boolean {
  // GIF87a / GIF89a
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return true;
  // RIFF....WEBP
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return true;
  // BMP
  if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) return true;
  // SVG text
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 256))).toString('utf8').trimStart();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return true;
  return false;
}

export function readImageMeta(bytes: Uint8Array): ImageMeta {
  if (matchesPrefix(bytes, PNG_SIGNATURE)) return readPngMeta(bytes);
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) return readJpegMeta(bytes);
  if (isKnownOtherImage(bytes)) return { format: 'other', width: 0, height: 0, hasAlpha: false };
  throw new Error('unsupported or invalid image data');
}
