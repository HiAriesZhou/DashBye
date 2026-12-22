import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { browserMode, egoConfig, egoSpaceName } from '../src/browser.js';
import { LoginRequiredError } from '../src/dashboard-v2.js';
import { EGO_RESULT_MARKER, egoDoctor, egoOpenForLogin, parseEgoOutput, resolveEgoProfile, sanitizeEgoError } from '../src/ego.js';
import { buildEgoReadScript, EgoLoginRequiredError, finalizeEgoDashboardState, readOfficialUrl, readRemoteCode, readSelectedCombo } from '../src/ego-dashboard.js';
import { runInNewContext } from 'node:vm';
import { detailHash, visualHash } from '../src/image-fingerprint.js';

const itemId = 'a'.repeat(32);

test('reads the current Official URL value from an accessible-name-only input', () => {
  const combo = {
    tagName: 'INPUT',
    innerText: '',
    value: ' https://example.com/verified ',
    getAttribute: (name: string) => name === 'aria-label' ? 'Official URL' : null,
    getBoundingClientRect: () => ({ width: 100, height: 20 }),
  };
  const read = () => runInNewContext(`(${readSelectedCombo.toString()})('Official URL')`, {
    document: { querySelectorAll: () => [combo] },
    getComputedStyle: () => ({ visibility: 'visible' }),
  });
  assert.equal(read(), 'https://example.com/verified');
  combo.value = 'None';
  assert.equal(read(), 'None');
  assert.equal(typeof readOfficialUrl, 'function');
});

test('strips repeated Material label prefixes when reading a combobox value', () => {
  const combo = {
    tagName: 'DIV',
    innerText: 'Category\nCategory\nCategory\nTools',
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 200, height: 40 }),
  };
  const value = runInNewContext(`(${readSelectedCombo.toString()})('Category')`, {
    document: { querySelectorAll: () => [combo] },
    getComputedStyle: () => ({ visibility: 'visible' }),
  });
  assert.equal(value, 'Tools');
});

test('reads Remote code when present, defaults to unused when omitted, and rejects ambiguous cards', () => {
  const makeCard = (innerText: string, options: { radios?: Array<{ checked: boolean }>; textareaValue?: string } = {}) => ({
    innerText,
    querySelector: (selector: string) => {
      if (selector === 'input[type="radio"]') return options.radios?.[0] ?? null;
      if (selector === 'textarea') return options.textareaValue !== undefined ? { value: options.textareaValue } : null;
      return null;
    },
    querySelectorAll: (selector: string) => (selector === 'input[type="radio"]' ? (options.radios ?? []) : []),
  });
  const evalRemote = (cards: unknown[]) => ({ ...runInNewContext(`(${readRemoteCode.toString()})(cards)`, { cards }) });

  // Omitted Remote code card (e.g. MV3 Privacy page), even if a permission justification mentions remote code
  assert.deepEqual(
    evalRemote([
      makeCard('Single purpose description', { textareaValue: 'Bookmark sync' }),
      makeCard('scripting justification\nDoes not execute remote code.', { textareaValue: 'Does not execute remote code.' }),
    ]),
    { remoteUses: false, remoteJustification: '' },
  );

  // Present Remote code card with "Yes" selected and justification
  assert.deepEqual(
    evalRemote([
      makeCard('Remote code\nNo\nYes', {
        radios: [{ checked: false }, { checked: true }],
        textareaValue: 'Loads verified parser',
      }),
    ]),
    { remoteUses: true, remoteJustification: 'Loads verified parser' },
  );

  // Ambiguous duplicate Remote code cards still fail closed
  assert.throws(
    () => evalRemote([
      makeCard('Remote code', { radios: [{ checked: true }, { checked: false }] }),
      makeCard('Remote code', { radios: [{ checked: true }, { checked: false }] }),
    ]),
    /Dashboard section not found: Remote code/,
  );
});

async function pngBase64(width: number, height: number, color: { r: number; g: number; b: number }): Promise<{ buffer: Buffer; base64: string }> {
  const buffer = await sharp({
    create: { width, height, channels: 4, background: { ...color, alpha: 1 } },
  }).png().toBuffer();
  return { buffer, base64: buffer.toString('base64') };
}

test('browserMode defaults to chrome, accepts ego, and rejects unknown values', () => {
  assert.equal(browserMode({}), 'chrome');
  assert.equal(browserMode({ DASHBYE_BROWSER: '  CHROME  ' }), 'chrome');
  assert.equal(browserMode({ DASHBYE_BROWSER: 'ego' }), 'ego');
  assert.equal(browserMode({ DASHBYE_BROWSER: 'Ego' }), 'ego');
  assert.throws(() => browserMode({ DASHBYE_BROWSER: 'firefox' }), /DASHBYE_BROWSER must be "chrome" or "ego"/);
});

test('egoConfig and egoSpaceName read environment overrides cleanly', () => {
  assert.deepEqual(egoConfig({}), { bin: 'ego-browser', profile: undefined, space: undefined });
  assert.deepEqual(egoConfig({
    DASHBYE_EGO_BIN: '/opt/bin/ego-browser',
    DASHBYE_EGO_PROFILE: 'Profile 2',
    DASHBYE_EGO_SPACE: 'custom-space',
  }), { bin: '/opt/bin/ego-browser', profile: 'Profile 2', space: 'custom-space' });
  assert.equal(egoSpaceName(itemId), 'dashbye-aaaaaaaa');
  assert.equal(egoSpaceName(itemId, 'my-space'), 'my-space');
  assert.equal(egoSpaceName(), 'dashbye');
});

test('resolveEgoProfile selects default, explicit id/name, and rejects ambiguous or missing profiles', () => {
  const profiles = [
    { id: 'Profile 1', name: 'Work', isDefault: false },
    { id: 'Profile 2', name: 'Personal', isDefault: true },
  ];
  assert.equal(resolveEgoProfile(profiles).id, 'Profile 2');
  assert.equal(resolveEgoProfile(profiles, 'Profile 1').id, 'Profile 1');
  assert.equal(resolveEgoProfile(profiles, 'personal').id, 'Profile 2');
  assert.equal(resolveEgoProfile([{ id: 'Profile 1', name: 'Only' }]).id, 'Profile 1');
  assert.throws(() => resolveEgoProfile([]), /no available profiles/);
  assert.throws(() => resolveEgoProfile(profiles, 'Missing'), /profile not found: Missing/);
  assert.throws(() => resolveEgoProfile([
    { id: 'Profile 1', name: 'One' },
    { id: 'Profile 2', name: 'Two' },
  ]), /set DASHBYE_EGO_PROFILE/);
});

test('parseEgoOutput extracts JSON before trailing ego task-space status lines', () => {
  const stdout = [
    'some log line',
    `${EGO_RESULT_MARKER}{"connected":true,"dashboardTabs":1}`,
    '[7 "dashbye-aaaaaaaa" ready: p1 "Chrome Web Store"]',
  ].join('\n');
  assert.deepEqual(parseEgoOutput(stdout), { connected: true, dashboardTabs: 1 });
  assert.throws(() => parseEgoOutput('[7 "trip" ready: p1 "Blank"]'), /returned no result/);
  assert.throws(() => parseEgoOutput(`${EGO_RESULT_MARKER}{not-json`), /invalid JSON/);
});

test('sanitizeEgoError translates missing CLI / stopped app and redacts store URLs', () => {
  const enoent = Object.assign(new Error('spawn ego-browser ENOENT'), { code: 'ENOENT' });
  assert.match(sanitizeEgoError(enoent).message, /ego-browser CLI was not found/);
  assert.match(sanitizeEgoError(new Error('failed'), 'Error: connect ECONNREFUSED 127.0.0.1:9222').message, /ego-browser is not running/);
  const leaked = sanitizeEgoError(
    new Error('exit 1'),
    'Failed at https://chromewebstore.google.com/devconsole/secret-publisher/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/edit?token=abc',
  );
  assert.doesNotMatch(leaked.message, /secret-publisher/);
  assert.match(leaked.message, /chromewebstore\.google\.com\/…/);
});

test('egoDoctor returns normalized status and sanitizes runner failures', async () => {
  const ok = await egoDoctor({
    itemId,
    config: { bin: 'ego-browser', profile: 'Profile 2' },
    runner: async () => ({
      connected: true,
      matchingEditTabs: 1,
      dashboardTabs: 2,
      browser: 'ego',
      profileId: 'Profile 2',
      spaceName: 'dashbye-aaaaaaaa',
    }),
  });
  assert.deepEqual(ok, {
    connected: true,
    matchingEditTabs: 1,
    dashboardTabs: 2,
    browser: 'ego',
    profileId: 'Profile 2',
    spaceName: 'dashbye-aaaaaaaa',
  });

  const failed = await egoDoctor({
    itemId,
    runner: async () => {
      throw new Error('failed on https://chromewebstore.google.com/devconsole/pub-secret/edit');
    },
  });
  assert.equal(failed.connected, false);
  assert.equal(failed.browser, 'ego');
  assert.doesNotMatch(failed.error ?? '', /pub-secret/);
});

test('egoOpenForLogin delegates hand-off and returns space metadata', async () => {
  let capturedScript = '';
  const result = await egoOpenForLogin({
    itemId,
    config: { bin: 'ego-browser', profile: 'Profile 2' },
    runner: async script => {
      capturedScript = script;
      return { spaceName: 'dashbye-aaaaaaaa', profileId: 'Profile 2', created: true, handedOff: true };
    },
  });
  assert.deepEqual(result, { spaceName: 'dashbye-aaaaaaaa', profileId: 'Profile 2', created: true, handedOff: true });
  assert.match(capturedScript, /await task\.handOff\(\)/);
  assert.match(capturedScript, /dashbye-aaaaaaaa/);
});

test('finalizeEgoDashboardState maps loginRequired, image fingerprints, and edit locks', async () => {
  await assert.rejects(
    finalizeEgoDashboardState(itemId, { loginRequired: true }),
    error => error instanceof EgoLoginRequiredError && error instanceof LoginRequiredError && /doctor --login/.test(error.message),
  );

  const icon = await pngBase64(128, 128, { r: 20, g: 80, b: 200 });
  const shot = await pngBase64(160, 100, { r: 220, g: 120, b: 30 });
  const state = await finalizeEgoDashboardState(itemId, {
    loginRequired: false,
    packageVersion: '1.4.2',
    listing: {
      language: 'English – en (default)',
      descriptionHash: 'desc-hash',
      category: 'Productivity',
      promoVideoUrlHash: null,
      iconBase64: icon.base64,
      screenshotBase64s: [shot.base64],
      smallPromoBase64: null,
      marqueePromoBase64: null,
      officialUrlHash: null,
      homepageUrlHash: 'home-hash',
      supportUrlHash: null,
      matureContent: false,
    },
    privacy: {
      singlePurposeHash: 'sp-hash',
      permissionJustificationHashes: { storage: 'st-hash' },
      hostPermissionJustificationHash: null,
      remoteCode: { uses: false, justificationHash: null },
      collectedData: [],
      certifications: {
        noSaleOrTransfer: true,
        relatedToSinglePurpose: true,
        noCreditworthinessUse: true,
      },
      policyUrlHash: 'pol-hash',
    },
    pendingReview: true,
    listingFieldDisabledStates: [true, true],
    privacyFieldDisabledStates: [false, true],
  });

  assert.equal(state.itemId, itemId);
  assert.equal(state.packageVersion, '1.4.2');
  assert.equal(state.listing.iconVisualHash, await visualHash(icon.buffer));
  assert.deepEqual(state.listing.screenshotVisualHashes, [await detailHash(shot.buffer)]);
  assert.deepEqual(state.editLock, {
    pendingReview: true,
    listingFieldsDisabled: true,
    privacyFieldsDisabled: false,
  });
});

test('buildEgoReadScript includes exact target parameters and finishes its task space', () => {
  const script = buildEgoReadScript({
    itemId,
    language: 'English – en (default)',
    languageCandidates: ['English – en (default)', 'English'],
    requestedProfile: 'Profile 2',
    spaceName: 'dashbye-aaaaaaaa',
  });
  assert.match(script, new RegExp(itemId));
  assert.match(script, /task\.finish\(\{ keep: \[\] \}\)/);
  assert.match(script, /takeOverTaskSpace/);
});
