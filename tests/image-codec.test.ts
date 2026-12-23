import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeImageToRgb } from '../src/image-decode.js';
import { readImageMeta } from '../src/image-meta.js';
import { encodeJpegRgb, encodePng, solidPng } from './helpers/test-image.js';

test('reads PNG metadata across color types and detects alpha via RGBA or tRNS', () => {
  const rgb = solidPng(128, 128, '#336699');
  assert.deepEqual(readImageMeta(rgb), { format: 'png', width: 128, height: 128, hasAlpha: false });

  const rgba = solidPng(640, 400, { r: 10, g: 20, b: 30, a: 255 });
  assert.deepEqual(readImageMeta(rgba), { format: 'png', width: 640, height: 400, hasAlpha: true });

  const indexedOpaque = encodePng(4, 4, Buffer.alloc(16, 0), {
    colorType: 3,
    palette: Buffer.from([12, 34, 56]),
  });
  assert.deepEqual(readImageMeta(indexedOpaque), { format: 'png', width: 4, height: 4, hasAlpha: false });

  const indexedTransparent = encodePng(4, 4, Buffer.alloc(16, 0), {
    colorType: 3,
    palette: Buffer.from([12, 34, 56]),
    trns: Buffer.from([128]),
  });
  assert.deepEqual(readImageMeta(indexedTransparent), { format: 'png', width: 4, height: 4, hasAlpha: true });
});

test('reads JPEG metadata and identifies non-PNG/JPEG formats as other', () => {
  const pixels = Buffer.alloc(128 * 128 * 3, 0x60);
  const jpg = encodeJpegRgb(128, 128, pixels, 85);
  assert.deepEqual(readImageMeta(jpg), { format: 'jpeg', width: 128, height: 128, hasAlpha: false });

  assert.equal(readImageMeta(Buffer.from('GIF89a\x01\x00\x01\x00')).format, 'other');
  assert.equal(readImageMeta(Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ')).format, 'other');
  assert.equal(readImageMeta(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')).format, 'other');
  assert.throws(() => readImageMeta(Buffer.from('not an image at all')), /unsupported or invalid image data/);
  assert.throws(() => readImageMeta(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), /truncated/);
});

test('decodes RGB, RGBA (flattened on white), indexed+tRNS, grayscale, 16-bit, Adam7 PNG and JPEG', async () => {
  const rgb = await decodeImageToRgb(solidPng(4, 3, { r: 20, g: 120, b: 220 }));
  assert.equal(rgb.width, 4);
  assert.equal(rgb.height, 3);
  assert.deepEqual([...rgb.rgb.subarray(0, 3)], [20, 120, 220]);

  // Half-transparent black over white -> mid-gray (~128)
  const rgba = await decodeImageToRgb(solidPng(2, 2, { r: 0, g: 0, b: 0, a: 128 }));
  assert.ok(Math.abs(rgba.rgb[0]! - 127) <= 1);
  assert.equal(rgba.rgb[0], rgba.rgb[1]);
  assert.equal(rgba.rgb[1], rgba.rgb[2]);

  // Indexed palette with transparent index 0 and opaque index 1
  const indexed = await decodeImageToRgb(encodePng(2, 1, Buffer.from([0, 1]), {
    colorType: 3,
    palette: Buffer.from([0, 0, 0, 40, 80, 120]),
    trns: Buffer.from([0, 255]),
  }));
  assert.deepEqual([...indexed.rgb], [255, 255, 255, 40, 80, 120]);

  // Grayscale 8-bit
  const gray = await decodeImageToRgb(encodePng(2, 1, Buffer.from([30, 200]), { colorType: 0 }));
  assert.deepEqual([...gray.rgb], [30, 30, 30, 200, 200, 200]);

  // 16-bit RGB (takes high byte)
  const rgb16 = await decodeImageToRgb(encodePng(1, 1, Buffer.from([0x12, 0x00, 0x34, 0x00, 0x56, 0x00]), { colorType: 2, bitDepth: 16 }));
  assert.deepEqual([...rgb16.rgb], [0x12, 0x34, 0x56]);

  // Adam7 interlaced RGB PNG
  const rawInterlaced = Buffer.alloc(10 * 9 * 3);
  for (let i = 0; i < 10 * 9; i += 1) {
    rawInterlaced[i * 3] = (i * 7) & 0xff;
    rawInterlaced[i * 3 + 1] = (i * 13) & 0xff;
    rawInterlaced[i * 3 + 2] = (i * 29) & 0xff;
  }
  const interlaced = await decodeImageToRgb(encodePng(10, 9, rawInterlaced, { colorType: 2, interlace: 1 }));
  assert.deepEqual(interlaced.rgb, new Uint8Array(rawInterlaced));

  // JPEG decode
  const solid = Buffer.alloc(16 * 16 * 3);
  for (let i = 0; i < solid.length; i += 3) { solid[i] = 51; solid[i + 1] = 102; solid[i + 2] = 153; }
  const decodedJpg = await decodeImageToRgb(encodeJpegRgb(16, 16, solid, 95));
  assert.equal(decodedJpg.width, 16);
  assert.equal(decodedJpg.height, 16);
  assert.ok(Math.abs(decodedJpg.rgb[0]! - 51) <= 3);
  assert.ok(Math.abs(decodedJpg.rgb[1]! - 102) <= 3);
  assert.ok(Math.abs(decodedJpg.rgb[2]! - 153) <= 3);
});
