import test from 'node:test';
import assert from 'node:assert/strict';
import { isDashboardUrl, isExactItemEditUrl, itemEditUrlFromDashboardUrl, itemSectionUrl, languageOptionCandidates } from '../src/dashboard-v2.js';

const itemId = 'a'.repeat(32);

test('recognizes supported Dashboard pages without accepting other Google pages', () => {
  assert.equal(isDashboardUrl('https://chromewebstore.google.com/devconsole/publisher-id'), true);
  assert.equal(isDashboardUrl('https://chrome.google.com/webstore/devconsole/publisher-id'), true);
  assert.equal(isDashboardUrl('https://accounts.google.com/signin'), false);
  assert.equal(isDashboardUrl('https://example.com/devconsole/publisher-id'), false);
});

test('matches only the configured item edit URL', () => {
  const target = `https://chromewebstore.google.com/devconsole/publisher-id/${itemId}/edit`;
  assert.equal(isExactItemEditUrl(target, itemId), true);
  assert.equal(isExactItemEditUrl(target, 'b'.repeat(32)), false);
  assert.equal(isExactItemEditUrl(target.replace('/edit', '/package'), itemId), false);
});

test('builds an exact item URL from the authenticated publisher scope', () => {
  assert.equal(
    itemEditUrlFromDashboardUrl('https://chromewebstore.google.com/devconsole/publisher-id', itemId),
    `https://chromewebstore.google.com/devconsole/publisher-id/${itemId}/edit`,
  );
  assert.equal(
    itemEditUrlFromDashboardUrl('https://chrome.google.com/webstore/devconsole/publisher-id/other-item/edit?tab=package', itemId),
    `https://chrome.google.com/webstore/devconsole/publisher-id/${itemId}/edit`,
  );
});

test('does not invent a publisher scope', () => {
  assert.equal(itemEditUrlFromDashboardUrl('https://chromewebstore.google.com/devconsole', itemId), null);
  assert.equal(itemEditUrlFromDashboardUrl('https://accounts.google.com/signin', itemId), null);
  assert.equal(itemEditUrlFromDashboardUrl('not a URL', itemId), null);
});

test('prefers the configured Dashboard language label with a legacy English fallback', () => {
  assert.deepEqual(languageOptionCandidates('English – en (default)'), ['English – en (default)', 'English']);
  assert.deepEqual(languageOptionCandidates('Chinese (China) – zh-CN'), ['Chinese (China) – zh-CN']);
});

test('finds the remote-code card, tolerates its absence, and reads current comboboxes in a real page', async (t) => {
  const { chromium } = await import('playwright-core');
  const { remoteCodeSection } = await import('../src/dashboard-v2.js');
  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true });
  } catch (error) {
    t.skip(`headless Chrome unavailable: ${(error as Error).message.split('\n')[0]}`);
    return;
  }
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="TVM7Wc">scripting justification
        <textarea>It does not download or execute remote code.</textarea></div>
      <div class="TVM7Wc">No, I am not using Remote code
        <input type="radio" name="remote" checked>
        Yes, I am using Remote code <input type="radio" name="remote">
        Justification <textarea></textarea></div>`);
    const remote = await remoteCodeSection(page);
    assert.ok(remote);
    assert.equal(await remote.locator('input[type="radio"]').count(), 2);
    assert.equal(await remote.locator('textarea').inputValue(), '');

    // The Dashboard omits the card for some items; a justification mentioning
    // remote code must not stand in for it.
    await page.setContent(`
      <div class="TVM7Wc">scripting justification
        <textarea>It does not download or execute remote code.</textarea></div>`);
    assert.equal(await remoteCodeSection(page), null);

    // Current Dashboard comboboxes, read in a real page: an aria-labelled input
    // and a Material select that repeats its floating label.
    const { readSelectedCombo } = await import('../src/dashboard-dom.js');
    await page.setContent(`
      <input role="combobox" aria-label="Official URL" value="https://example.com/">
      <div role="combobox"><span>Category</span><span>Category</span><span>Category</span><span>Tools</span></div>`);
    assert.equal(await page.evaluate(readSelectedCombo, 'Official URL'), 'https://example.com/');
    assert.equal(await page.evaluate(readSelectedCombo, 'Category'), 'Tools');
  } finally {
    await browser.close();
  }
});

test('builds a section URL only from the configured item edit URL', () => {
  const edit = `https://chromewebstore.google.com/devconsole/publisher-id/${itemId}/edit`;
  assert.equal(itemSectionUrl(edit, itemId, 'Store listing'), `${edit}/listing`);
  assert.equal(itemSectionUrl(`${edit}/privacy?hl=en#top`, itemId, 'Package'), `${edit}/package`);
  const legacy = `https://chrome.google.com/webstore/devconsole/publisher-id/${itemId}/edit`;
  assert.equal(itemSectionUrl(`${legacy}/package`, itemId, 'Privacy'), `${legacy}/privacy`);
  assert.equal(itemSectionUrl(edit, 'b'.repeat(32), 'Package'), null);
  assert.equal(itemSectionUrl(`https://chromewebstore.google.com/devconsole/publisher-id/${itemId}`, itemId, 'Package'), null);
  assert.equal(itemSectionUrl(`https://example.com/devconsole/publisher-id/${itemId}/edit`, itemId, 'Package'), null);
  assert.equal(itemSectionUrl(`http://chromewebstore.google.com/devconsole/publisher-id/${itemId}/edit`, itemId, 'Package'), null);
  assert.equal(itemSectionUrl('not a URL', itemId, 'Package'), null);
});
