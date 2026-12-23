import { deflateSync } from 'node:zlib';
import jpeg from 'jpeg-js';

export type RgbColor = { r: number; g: number; b: number };
export type RgbaColor = { r: number; g: number; b: number; a: number };

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function parseHexColor(hex: string): RgbColor {
  const clean = hex.replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) throw new Error(`invalid hex color: ${hex}`);
  return {
    r: Number.parseInt(clean.slice(0, 2), 16),
    g: Number.parseInt(clean.slice(2, 4), 16),
    b: Number.parseInt(clean.slice(4, 6), 16),
  };
}

export function encodePng(
  width: number,
  height: number,
  pixels: Uint8Array,
  options: { colorType?: 0 | 2 | 3 | 4 | 6; bitDepth?: 1 | 2 | 4 | 8 | 16; palette?: Uint8Array; trns?: Uint8Array; interlace?: 0 | 1 } = {},
): Buffer {
  const colorType = options.colorType ?? 2;
  const bitDepth = options.bitDepth ?? 8;
  const interlace = options.interlace ?? 0;

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = interlace;

  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  let raw: Buffer;
  if (interlace === 0) {
    const rowBytes = Math.ceil((width * channels * bitDepth) / 8);
    raw = Buffer.allocUnsafe(height * (rowBytes + 1));
    for (let y = 0; y < height; y += 1) {
      const dst = y * (rowBytes + 1);
      raw[dst] = 0; // filter None
      raw.set(pixels.subarray(y * rowBytes, (y + 1) * rowBytes), dst + 1);
    }
  } else {
    // Adam7 interlace (8-bit pixels only, sufficient for test cases)
    const bpp = channels * (bitDepth / 8);
    const passes: Array<readonly [number, number, number, number]> = [
      [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
    ];
    const chunks: Buffer[] = [];
    for (const [x0, y0, dx, dy] of passes) {
      const passW = width > x0 ? Math.ceil((width - x0) / dx) : 0;
      const passH = height > y0 ? Math.ceil((height - y0) / dy) : 0;
      if (passW === 0 || passH === 0) continue;
      const rowBytes = passW * bpp;
      const passBuf = Buffer.allocUnsafe(passH * (rowBytes + 1));
      for (let py = 0; py < passH; py += 1) {
        const y = y0 + py * dy;
        const dstRow = py * (rowBytes + 1);
        passBuf[dstRow] = 0;
        for (let px = 0; px < passW; px += 1) {
          const x = x0 + px * dx;
          const src = (y * width + x) * bpp;
          const dst = dstRow + 1 + px * bpp;
          for (let c = 0; c < bpp; c += 1) passBuf[dst + c] = pixels[src + c]!;
        }
      }
      chunks.push(passBuf);
    }
    raw = Buffer.concat(chunks);
  }

  const parts: Buffer[] = [PNG_SIGNATURE, pngChunk('IHDR', ihdr)];
  if (options.palette) parts.push(pngChunk('PLTE', options.palette));
  if (options.trns) parts.push(pngChunk('tRNS', options.trns));
  parts.push(pngChunk('IDAT', deflateSync(raw, { level: 1 })));
  parts.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

export function solidPng(width: number, height: number, color: string | RgbColor | RgbaColor): Buffer {
  const rgb = typeof color === 'string' ? parseHexColor(color) : color;
  const hasAlpha = typeof color !== 'string' && 'a' in color;
  const channels = hasAlpha ? 4 : 3;
  const pixels = Buffer.allocUnsafe(width * height * channels);
  for (let i = 0; i < pixels.length; i += channels) {
    pixels[i] = rgb.r;
    pixels[i + 1] = rgb.g;
    pixels[i + 2] = rgb.b;
    if (hasAlpha) pixels[i + 3] = (color as RgbaColor).a;
  }
  return encodePng(width, height, pixels, { colorType: hasAlpha ? 6 : 2 });
}

export function encodeJpegRgb(width: number, height: number, rgb: Uint8Array, quality = 80): Buffer {
  const rgba = Buffer.allocUnsafe(width * height * 4);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
    rgba[j] = rgb[i]!;
    rgba[j + 1] = rgb[i + 1]!;
    rgba[j + 2] = rgb[i + 2]!;
    rgba[j + 3] = 255;
  }
  return Buffer.from(jpeg.encode({ data: rgba, width, height }, quality).data);
}

export class RgbCanvas {
  readonly width: number;
  readonly height: number;
  readonly rgb: Buffer;

  constructor(width: number, height: number, fill: string) {
    this.width = width;
    this.height = height;
    this.rgb = Buffer.allocUnsafe(width * height * 3);
    this.fillRect(0, 0, width, height, fill);
  }

  fillRect(x: number, y: number, w: number, h: number, fill: string, stroke?: string): void {
    const { r, g, b } = parseHexColor(fill);
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.ceil(x + w));
    const y1 = Math.min(this.height, Math.ceil(y + h));
    for (let py = y0; py < y1; py += 1) {
      let offset = (py * this.width + x0) * 3;
      for (let px = x0; px < x1; px += 1) {
        this.rgb[offset] = r;
        this.rgb[offset + 1] = g;
        this.rgb[offset + 2] = b;
        offset += 3;
      }
    }
    if (stroke) {
      this.fillRect(x, y, w, 2, stroke);
      this.fillRect(x, y + h - 2, w, 2, stroke);
      this.fillRect(x, y, 2, h, stroke);
      this.fillRect(x + w - 2, y, 2, h, stroke);
    }
  }

  resize(dstWidth: number, dstHeight: number): RgbCanvas {
    const out = new RgbCanvas(dstWidth, dstHeight, '#000000');
    const sx = this.width / dstWidth;
    const sy = this.height / dstHeight;
    for (let dy = 0; dy < dstHeight; dy += 1) {
      const y0 = Math.floor(dy * sy);
      const y1 = Math.max(y0 + 1, Math.floor((dy + 1) * sy));
      for (let dx = 0; dx < dstWidth; dx += 1) {
        const x0 = Math.floor(dx * sx);
        const x1 = Math.max(x0 + 1, Math.floor((dx + 1) * sx));
        let sr = 0, sg = 0, sb = 0, count = 0;
        for (let py = y0; py < y1; py += 1) {
          for (let px = x0; px < x1; px += 1) {
            const o = (py * this.width + px) * 3;
            sr += this.rgb[o]!;
            sg += this.rgb[o + 1]!;
            sb += this.rgb[o + 2]!;
            count += 1;
          }
        }
        const dst = (dy * dstWidth + dx) * 3;
        out.rgb[dst] = Math.round(sr / count);
        out.rgb[dst + 1] = Math.round(sg / count);
        out.rgb[dst + 2] = Math.round(sb / count);
      }
    }
    return out;
  }

  toPng(): Buffer {
    return encodePng(this.width, this.height, this.rgb, { colorType: 2 });
  }

  toJpeg(quality = 80): Buffer {
    return encodeJpegRgb(this.width, this.height, this.rgb, quality);
  }
}
