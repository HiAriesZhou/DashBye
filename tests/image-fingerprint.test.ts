import test from 'node:test';
import assert from 'node:assert/strict';
import { detailHash, visualDifference, visualHash, visuallyEqual } from '../src/image-fingerprint.js';
import { RgbCanvas } from './helpers/test-image.js';

function originalScene(): RgbCanvas {
  const c = new RgbCanvas(1280, 800, '#f7f9fc');
  c.fillRect(60, 80, 180, 240, '#17263b');
  c.fillRect(310, 100, 520, 70, '#101820');
  c.fillRect(310, 220, 820, 28, '#d7e1ea');
  c.fillRect(310, 280, 680, 28, '#d7e1ea');
  c.fillRect(760, 390, 390, 280, '#ffffff', '#c7d1db');
  c.fillRect(790, 440, 320, 54, '#dceeff');
  return c;
}

function changedScene(): RgbCanvas {
  const c = new RgbCanvas(1280, 800, '#f7f9fc');
  c.fillRect(55, 75, 245, 255, '#17263b');
  c.fillRect(310, 100, 520, 70, '#101820');
  c.fillRect(310, 220, 820, 28, '#d7e1ea');
  c.fillRect(310, 280, 680, 28, '#d7e1ea');
  c.fillRect(760, 390, 390, 280, '#ffffff', '#c7d1db');
  c.fillRect(790, 440, 320, 54, '#087aff');
  return c;
}

test('matches the same image after thumbnail resizing and encoding', async () => {
  const scene = originalScene();
  const source = scene.toPng();
  const thumbnail = scene.resize(320, 200).toPng();
  const [sourceFingerprint, thumbnailFingerprint] = await Promise.all([visualHash(source), visualHash(thumbnail)]);
  assert.equal(visuallyEqual(sourceFingerprint, thumbnailFingerprint), true);
  assert.ok(visualDifference(sourceFingerprint, thumbnailFingerprint) <= 0.012);
});

test('rejects similar layouts with materially different artwork', async () => {
  const [before, after] = await Promise.all([
    visualHash(originalScene().toPng()),
    visualHash(changedScene().toPng()),
  ]);
  assert.equal(visuallyEqual(before, after), false);
  assert.ok(visualDifference(before, after) > 0.012);
});

// A settings page before and after a redesign: same palette and overall layout, but
// nested cards and inline links become one flat list with aligned controls.
function settingsPage(redesigned: boolean): RgbCanvas {
  const c = new RgbCanvas(1280, 800, '#f7f7f5');
  c.fillRect(0, 0, 300, 800, '#f2f1ee');
  c.fillRect(420, 90, 160, 30, '#101828');
  if (redesigned) {
    for (let index = 0; index < 4; index += 1) {
      c.fillRect(420, 180 + index * 64, 760, 64, '#ffffff', '#e4e7ec');
      c.fillRect(440, 204 + index * 64, 120, 14, '#344054');
      c.fillRect(900, 196 + index * 64, 260, 30, '#ffffff', '#d0d5dd');
    }
  } else {
    c.fillRect(420, 160, 760, 300, '#ffffff', '#e4e7ec');
    c.fillRect(450, 190, 700, 150, '#f9fafb', '#e4e7ec');
    c.fillRect(470, 215, 80, 12, '#667085');
    c.fillRect(470, 240, 380, 34, '#eef0f3');
    c.fillRect(880, 215, 60, 12, '#667085');
    c.fillRect(880, 245, 140, 14, '#344054');
    c.fillRect(450, 370, 150, 14, '#344054');
    c.fillRect(1080, 370, 70, 14, '#344054');
  }
  return c;
}

test('screenshot fingerprints ignore thumbnail re-encoding', async () => {
  const scene = settingsPage(true);
  const source = scene.toPng();
  const thumbnail = scene.resize(320, 200).toJpeg(80);
  const [sourceFingerprint, thumbnailFingerprint] = await Promise.all([detailHash(source), detailHash(thumbnail)]);
  assert.equal(visuallyEqual(sourceFingerprint, thumbnailFingerprint), true);
});

test('screenshot fingerprints detect a redesign that the coarse fingerprint misses', async () => {
  const before = settingsPage(false).toPng();
  const after = settingsPage(true).toPng();
  assert.equal(visuallyEqual(await visualHash(before), await visualHash(after)), true);
  assert.equal(visuallyEqual(await detailHash(before), await detailHash(after)), false);
});

// Same layout and nearly the same luminance; only the panel colour changes.
function colouredPanel(fill: string): Buffer {
  const c = new RgbCanvas(1280, 800, '#f7f7f5');
  c.fillRect(160, 120, 960, 560, fill);
  return c.toPng();
}

test('screenshot fingerprints detect a colour-only change', async () => {
  const [before, after] = await Promise.all([
    detailHash(colouredPanel('#d03030')),
    detailHash(colouredPanel('#507a50')),
  ]);
  assert.equal(visuallyEqual(before, after), false);
});

test('fingerprints of different versions never compare as equal', async () => {
  const image = settingsPage(true).toPng();
  assert.equal(visuallyEqual(await visualHash(image), await detailHash(image)), false);
});
