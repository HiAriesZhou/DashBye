import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('vercel config sends a strict Content-Security-Policy without inline scripts', async () => {
  const config = JSON.parse(await readFile(new URL('../../vercel.json', import.meta.url), 'utf8'));
  const globalHeaders = config.headers.find(entry => entry.source === '/(.*)')?.headers ?? [];
  const csp = globalHeaders.find(header => header.key === 'Content-Security-Policy')?.value ?? '';
  assert.match(csp, /(?:^|;\s*)default-src 'self'(?:;|$)/);
  assert.match(csp, /(?:^|;\s*)script-src 'self'(?:;|$)/);
  assert.match(csp, /(?:^|;\s*)frame-ancestors 'none'(?:;|$)/);
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
});

test('English and Chinese usage guides keep matching H2 section counts', async () => {
  const countH2 = markdown => markdown.replace(/```[\s\S]*?```/g, '').match(/^## /gm)?.length ?? 0;
  const [en, zh] = await Promise.all([
    readFile(new URL('../../../docs/usage.md', import.meta.url), 'utf8'),
    readFile(new URL('../../../docs/usage.zh-CN.md', import.meta.url), 'utf8'),
  ]);
  const enCount = countH2(en);
  const zhCount = countH2(zh);
  assert.ok(enCount > 0);
  assert.equal(zhCount, enCount);
});

test('both locales define localized social image alt and interactive labels', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    const { copy } = await import('./src/lib/copy.ts');
    console.log(JSON.stringify({
      en: {
        ogImageAlt: copy.en.meta.ogImageAlt,
        installLabel: copy.en.copy.installLabel,
        promptLabel: copy.en.copy.promptLabel,
        terminalLabel: copy.en.release.terminalLabel,
      },
      zh: {
        ogImageAlt: copy.zh.meta.ogImageAlt,
        installLabel: copy.zh.copy.installLabel,
        promptLabel: copy.zh.copy.promptLabel,
        terminalLabel: copy.zh.release.terminalLabel,
      },
    }));
  `], { cwd: root });
  const labels = JSON.parse(stdout);
  for (const locale of ['en', 'zh']) {
    for (const [key, value] of Object.entries(labels[locale])) {
      assert.equal(typeof value, 'string', `${locale}.${key} should be a string`);
      assert.ok(value.trim().length > 0, `${locale}.${key} should be non-empty`);
    }
  }
  assert.notEqual(labels.en.terminalLabel, labels.zh.terminalLabel);
  assert.notEqual(labels.en.installLabel, labels.zh.installLabel);
  assert.notEqual(labels.en.promptLabel, labels.zh.promptLabel);
});
