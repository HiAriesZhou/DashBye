import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserType } from 'playwright-core';
import { loadChromium } from '../src/playwright.js';

test('loadChromium returns chromium from the provided loader', async () => {
  const fakeChromium = { name: () => 'chromium' } as unknown as BrowserType;
  const result = await loadChromium(async () => ({ chromium: fakeChromium }));
  assert.equal(result, fakeChromium);
});

test('loadChromium reports an actionable install hint when playwright-core is absent', async () => {
  const missing = Object.assign(new Error("Cannot find package 'playwright-core' imported from /app/dist/src/playwright.js"), {
    code: 'ERR_MODULE_NOT_FOUND',
  });
  await assert.rejects(
    () => loadChromium(async () => { throw missing; }),
    /npm install playwright-core.*DASHBYE_BROWSER=ego/,
  );
});

test('loadChromium rethrows unexpected loader failures without masking them', async () => {
  const boom = new Error('permission denied loading native helper');
  await assert.rejects(
    () => loadChromium(async () => { throw boom; }),
    error => error === boom,
  );
});
