import { egoConfig, egoSpaceName, type EgoConfig } from './browser.js';
import { certificationLabels, languageOptionCandidates, LoginRequiredError, sectionSelector } from './dashboard-v2.js';
import { EGO_PROFILE_HELPER, runEgoScript, type EgoRunner } from './ego.js';
import { fieldsLocked, UNLOCKED, type EditLock } from './edit-lock.js';
import { detailHash, visualHash } from './image-fingerprint.js';
import { COLLECTED_DATA_LABELS } from './privacy-categories.js';
import type { DashboardState } from './reconcile.js';
import type { LoadedWorkspace } from './workspace.js';

export class EgoLoginRequiredError extends LoginRequiredError {
  constructor() {
    super();
    this.message = 'manual Google login is required in ego-browser; run "dashbye doctor --login"';
    this.name = 'EgoLoginRequiredError';
  }
}

export type RawEgoDashboardRead =
  | { loginRequired: true }
  | {
    loginRequired: false;
    packageVersion: string | null;
    listing: {
      language: string;
      descriptionHash: string;
      category: string;
      promoVideoUrlHash: string | null;
      iconBase64: string | null;
      screenshotBase64s: string[];
      smallPromoBase64: string | null;
      marqueePromoBase64: string | null;
      officialUrlHash: string | null;
      homepageUrlHash: string | null;
      supportUrlHash: string | null;
      matureContent: boolean;
    };
    privacy: DashboardState['privacy'];
    pendingReview: boolean;
    listingFieldDisabledStates: boolean[];
    privacyFieldDisabledStates: boolean[];
  };

export async function finalizeEgoDashboardState(itemId: string, raw: RawEgoDashboardRead): Promise<DashboardState> {
  if (raw.loginRequired) throw new EgoLoginRequiredError();
  const iconVisualHash = raw.listing.iconBase64 ? await visualHash(Buffer.from(raw.listing.iconBase64, 'base64')) : null;
  const smallPromoVisualHash = raw.listing.smallPromoBase64 ? await visualHash(Buffer.from(raw.listing.smallPromoBase64, 'base64')) : null;
  const marqueePromoVisualHash = raw.listing.marqueePromoBase64 ? await visualHash(Buffer.from(raw.listing.marqueePromoBase64, 'base64')) : null;
  const screenshotVisualHashes: string[] = [];
  for (const encoded of raw.listing.screenshotBase64s) {
    screenshotVisualHashes.push(await detailHash(Buffer.from(encoded, 'base64')));
  }
  const editLock: EditLock = {
    ...UNLOCKED,
    pendingReview: raw.pendingReview,
    listingFieldsDisabled: fieldsLocked(raw.listingFieldDisabledStates),
    privacyFieldsDisabled: fieldsLocked(raw.privacyFieldDisabledStates),
  };
  return {
    itemId,
    packageVersion: raw.packageVersion,
    listing: {
      language: raw.listing.language,
      descriptionHash: raw.listing.descriptionHash,
      category: raw.listing.category,
      promoVideoUrlHash: raw.listing.promoVideoUrlHash,
      iconVisualHash,
      screenshotVisualHashes,
      smallPromoVisualHash,
      marqueePromoVisualHash,
      officialUrlHash: raw.listing.officialUrlHash,
      homepageUrlHash: raw.listing.homepageUrlHash,
      supportUrlHash: raw.listing.supportUrlHash,
      matureContent: raw.listing.matureContent,
    },
    privacy: raw.privacy,
    editLock,
  };
}

export function readSelectedCombo(prefix: string): string {
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
  const combos = Array.from(document.querySelectorAll<HTMLElement>('[role="combobox"]')).filter(element => {
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0 && getComputedStyle(element).visibility === 'visible';
  });
  const combo = combos.find(element => normalize(element.getAttribute('aria-label') ?? '') === prefix)
    ?? combos.find(element => normalize(element.innerText).includes(prefix));
  if (!combo) throw new Error(`Dashboard combobox not found: ${prefix}`);
  if (combo.tagName === 'INPUT') return normalize((combo as HTMLInputElement).value);
  let text = normalize(combo.innerText);
  while (text.startsWith(prefix)) {
    const rest = text.slice(prefix.length).trim();
    if (!rest) break;
    text = rest;
  }
  return text;
}

export function readOfficialUrl(): string {
  return readSelectedCombo('Official URL');
}

export function readRemoteCode(cards: Array<{
  innerText?: string;
  querySelector: (selector: string) => unknown;
  querySelectorAll: (selector: string) => ArrayLike<{ checked?: boolean }>;
}>): { remoteUses: boolean; remoteJustification: string } {
  const remoteCards = cards.filter(el =>
    (el.innerText || '').toLowerCase().includes('remote code')
    && Boolean(el.querySelector('input[type="radio"]')),
  );
  if (remoteCards.length > 1) throw new Error('Dashboard section not found: Remote code');
  const remoteCard = remoteCards[0];
  if (!remoteCard) return { remoteUses: false, remoteJustification: '' };
  const radios = remoteCard.querySelectorAll('input[type="radio"]');
  const remoteUses = Boolean(radios[1] && radios[1].checked);
  const textarea = remoteCard.querySelector('textarea') as { value?: string } | null;
  const remoteJustification = textarea ? (textarea.value || '') : '';
  return { remoteUses, remoteJustification };
}

export function buildEgoReadScript(params: {
  itemId: string;
  language: string;
  languageCandidates: string[];
  requestedProfile?: string | undefined;
  spaceName: string;
}): string {
  const payload = {
    itemId: params.itemId,
    language: params.language,
    languageCandidates: params.languageCandidates,
    requestedProfile: params.requestedProfile ?? null,
    spaceName: params.spaceName,
    sectionSelector,
    dataLabels: COLLECTED_DATA_LABELS,
    certificationLabels,
  };

  return `
const crypto = await import('node:crypto');
${EGO_PROFILE_HELPER}
const input = ${JSON.stringify(payload)};
const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const DASHBOARD_ENTRY = 'https://chromewebstore.google.com/devconsole';
const SECTION_SUFFIX = { Package: '/package', 'Store listing': '/listing', Privacy: '/privacy' };

function isLoginUrl(value) {
  try { return new URL(value).hostname === 'accounts.google.com'; } catch { return false; }
}

function itemEditUrlFromDash(value, itemId) {
  try {
    const url = new URL(value);
    if (url.hostname !== 'chrome.google.com' && url.hostname !== 'chromewebstore.google.com') return null;
    const seg = url.pathname.split('/').filter(Boolean);
    const dashIdx = seg.indexOf('devconsole');
    const pubId = seg[dashIdx + 1];
    if (dashIdx < 0 || !pubId || pubId === itemId) return null;
    url.pathname = '/' + [...seg.slice(0, dashIdx + 2), itemId, 'edit'].join('/');
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch { return null; }
}

function sectionUrl(value, itemId, name) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || (url.hostname !== 'chrome.google.com' && url.hostname !== 'chromewebstore.google.com')) return null;
    const seg = url.pathname.split('/').filter(Boolean);
    const idx = seg.indexOf(itemId);
    if (!seg.includes('devconsole') || idx < 0 || seg[idx + 1] !== 'edit') return null;
    return url.origin + '/' + seg.slice(0, idx + 2).join('/') + SECTION_SUFFIX[name];
  } catch { return null; }
}

const profs = await profiles();
const profile = resolveProfile(profs, input.requestedProfile);
const spaces = await listTaskSpaces();
const existing = findDedicatedSpace(spaces, input.spaceName, profile.id);
let task;
if (existing) {
  if (existing.ownership === 'user' || existing.state === 'user_control') {
    task = await takeOverTaskSpace(existing.id);
  } else {
    try { task = await useTaskSpace(existing.id); } catch { task = await claimTaskSpace(existing.id); }
  }
} else {
  task = await createTaskSpace(input.spaceName, { profileId: profile.id });
}

const tabs = await task.tabs();
const agentTab = tabs.find(t => t.openedBy !== 'unknown') || null;
const page = agentTab ? agentTab.page : await task.newPage();

let target = null;
for (const tab of tabs) {
  const derived = itemEditUrlFromDash(String(tab.url || ''), input.itemId);
  if (derived) { target = derived; break; }
}

if (!target) {
  const cur = await page.url();
  if (isLoginUrl(cur)) return { loginRequired: true };
  if (!isDashUrl(cur)) await page.goto(DASHBOARD_ENTRY);
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const now = await page.url();
    if (isLoginUrl(now)) return { loginRequired: true };
    const derived = itemEditUrlFromDash(now, input.itemId);
    if (derived) { target = derived; break; }
    const foundHref = await page.evaluate(id => {
      const link = document.querySelector('a[href*="/' + id + '/edit"]');
      return link ? link.getAttribute('href') : null;
    }, input.itemId);
    if (foundHref) {
      const resolved = new URL(foundHref, now).toString();
      if (isExactEdit(resolved, input.itemId)) { target = resolved; break; }
    }
    await sleep(250);
  }
}
if (!target) throw new Error('Dashboard publisher context is unavailable; select the publisher in ego-browser');

await page.goto(target);
for (let attempt = 0; attempt < 80; attempt += 1) {
  const now = await page.url();
  if (isLoginUrl(now)) return { loginRequired: true };
  if (isExactEdit(now, input.itemId)) {
    const ready = await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll('a'));
      return links.some(a => a.textContent && a.textContent.trim() === 'Store listing');
    });
    if (ready) break;
  }
  await sleep(250);
}
if (!isExactEdit(await page.url(), input.itemId)) throw new Error('Dashboard item editor did not load');

async function openSection(name) {
  const suffix = SECTION_SUFFIX[name];
  const prefix = name.toLowerCase().split(' ')[0];
  const isSettled = async () => page.evaluate(({ s, p }) =>
    location.pathname.endsWith(s) && document.title.toLowerCase().startsWith(p), { s: suffix, p: prefix });
  if (!await isSettled()) {
    const clicked = await page.evaluate(label => {
      const visible = el => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const link = Array.from(document.querySelectorAll('a')).find(a => visible(a) && (a.textContent || '').trim() === label);
      if (link) { link.click(); return true; }
      return false;
    }, name);
    if (!clicked) {
      const direct = sectionUrl(await page.url(), input.itemId, name);
      if (!direct) throw new Error(name + ' navigation was not found');
      await page.goto(direct);
    }
  }
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (isLoginUrl(await page.url())) return false;
    if (await isSettled()) return true;
    await sleep(250);
  }
  const direct = sectionUrl(await page.url(), input.itemId, name);
  if (!direct) throw new Error(name + ' page did not settle');
  await page.goto(direct);
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (isLoginUrl(await page.url())) return false;
    if (await isSettled()) return true;
    await sleep(250);
  }
  throw new Error(name + ' page did not settle');
}

// 1. Package
if (!await openSection('Package')) return { loginRequired: true };
const packageVersion = await page.evaluate(sel => {
  const visible = el => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const versionRe = /\\b\\d+(?:\\.\\d+){1,3}\\b/;
  const versionReG = /\\b\\d+(?:\\.\\d+){1,3}\\b/g;
  const cards = Array.from(document.querySelectorAll(sel)).filter(visible);
  for (const card of cards) {
    const text = card.innerText || '';
    if (!/\\bdraft\\b/i.test(text)) continue;
    const match = text.match(versionRe);
    if (match) return match[0];
  }
  const all = (document.body.innerText || '').match(versionReG) || [];
  return Array.from(new Set(all))[0] || null;
}, input.sectionSelector);

// 2. Store listing
if (!await openSection('Store listing')) return { loginRequired: true };

const langSwitched = await page.evaluate(async ({ candidates }) => {
  const visible = el => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
  const combo = Array.from(document.querySelectorAll('[role="combobox"]')).find(el => visible(el) && norm(el.innerText).includes('Language'));
  if (!combo) throw new Error('Language selector not found');
  const current = (${readSelectedCombo.toString()})('Language');
  if (candidates.includes(current)) return true;
  combo.click();
  for (let i = 0; i < 20; i += 1) {
    const options = Array.from(document.querySelectorAll('[role="option"]')).filter(visible);
    for (const candidate of candidates) {
      const matches = options.filter(opt => norm(opt.innerText) === candidate);
      if (matches.length === 1) { matches[0].click(); return true; }
    }
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
}, { candidates: input.languageCandidates });
if (!langSwitched) throw new Error('Language option not found: ' + input.language);
await sleep(300);

const listingRaw = await page.evaluate(async ({ sel }) => {
  const visible = el => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
  const findSection = text => {
    const needle = text.toLowerCase();
    const match = Array.from(document.querySelectorAll(sel)).find(el => visible(el) && (el.innerText || '').toLowerCase().includes(needle));
    if (!match) throw new Error('Dashboard section not found: ' + text);
    return match;
  };
  const hasExactText = text => Array.from(document.querySelectorAll('*')).some(el => visible(el) && el.children.length === 0 && (el.textContent || '').trim() === text);
  const selectedCombo = ${readSelectedCombo.toString()};
  const originalSource = src => {
    try {
      const url = new URL(src);
      if (url.protocol === 'blob:' || (url.protocol === 'data:' && /^image\\//.test(url.pathname))) return src;
      if (url.protocol !== 'https:' || !/^lh\\d+\\.googleusercontent\\.com$/.test(url.hostname) || url.search || url.hash) return null;
      url.pathname = url.pathname.replace(/=[\\w-]*$/, '') + '=s0';
      return url.toString();
    } catch { return null; }
  };
  const fetchImageBase64 = async img => {
    const rendered = img.currentSrc || img.src;
    const source = originalSource(rendered);
    if (!source) throw new Error('Dashboard image source is not a recognised store image; stopping instead of comparing a preview');
    const response = await fetch(source, { credentials: 'omit', signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error('Dashboard image could not be read: HTTP ' + response.status);
    const blob = await response.blob();
    if (!blob.type.startsWith('image/')) throw new Error('Dashboard image could not be read: response is not an image');
    if (blob.size > 16 * 1024 * 1024) throw new Error('Dashboard image could not be read: image is too large');
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('read failed'));
      reader.readAsDataURL(blob);
    });
    return dataUrl.slice(dataUrl.indexOf(',') + 1);
  };

  const textarea = Array.from(document.querySelectorAll('textarea')).find(visible);
  if (!textarea) throw new Error('Store listing description textarea not found');
  const description = textarea.value || '';
  const screenshotsSection = findSection(hasExactText('Localized screenshots') ? 'Localized screenshots' : 'Screenshots');
  const videoSection = findSection(hasExactText('Localized promo video') ? 'Localized promo video' : 'Global promo video');
  const official = selectedCombo('Official URL');
  const homepage = (findSection('Homepage URL').querySelector('input[type="text"]')?.value) || '';
  const support = (findSection('Support URL').querySelector('input[type="text"]')?.value) || '';
  const promoVideo = (videoSection.querySelector('input[type="text"]')?.value) || '';
  const matureSwitch = findSection('Mature content').querySelector('[role="switch"]');
  const mature = matureSwitch ? matureSwitch.getAttribute('aria-checked') === 'true' : false;

  const firstImg = selector => Array.from(document.querySelectorAll(selector)).find(visible) || null;
  const iconEl = firstImg('img[alt="Store icon"]');
  const smallPromoEl = firstImg('img[alt="Small promo tile"]');
  const marqueePromoEl = firstImg('img[alt="Marquee promo tile"]');
  const screenshotEls = Array.from(screenshotsSection.querySelectorAll('img[alt^="Screenshot"]')).filter(visible);
  const seenPositions = new Set();
  const screenshotBase64s = [];
  for (const img of screenshotEls) {
    const rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    const key = [rect.x, rect.y, rect.width, rect.height].map(v => Math.round(v * 10) / 10).join(':');
    if (seenPositions.has(key)) continue;
    seenPositions.add(key);
    screenshotBase64s.push(await fetchImageBase64(img));
  }

  const fieldDisabledStates = Array.from(document.querySelectorAll('textarea, input[type="text"]'))
    .filter(visible)
    .map(el => Boolean(el.disabled));

  return {
    description,
    category: selectedCombo('Category'),
    promoVideo,
    official,
    homepage,
    support,
    mature,
    iconBase64: iconEl ? await fetchImageBase64(iconEl) : null,
    screenshotBase64s,
    smallPromoBase64: smallPromoEl ? await fetchImageBase64(smallPromoEl) : null,
    marqueePromoBase64: marqueePromoEl ? await fetchImageBase64(marqueePromoEl) : null,
    fieldDisabledStates,
  };
}, { sel: input.sectionSelector });

// 3. Privacy
if (!await openSection('Privacy')) return { loginRequired: true };

const privacyRaw = await page.evaluate(({ sel, dataLabels, certificationLabels }) => {
  const visible = el => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
  const cards = Array.from(document.querySelectorAll(sel)).filter(visible);
  const findSection = text => {
    const needle = text.toLowerCase();
    const match = cards.find(el => (el.innerText || '').toLowerCase().includes(needle));
    if (!match) throw new Error('Dashboard section not found: ' + text);
    return match;
  };
  const permissionJustifications = {};
  for (const card of cards) {
    const label = (card.innerText || '').match(/^([A-Za-z][A-Za-z0-9_.-]*) justification\\b/m)?.[1];
    if (!label) continue;
    const ta = card.querySelector('textarea');
    if (!ta) continue;
    permissionJustifications[label] = ta.value || '';
  }
  const hostCard = cards.find(el => (el.innerText || '').toLowerCase().includes('host permission justification'));
  const hostJustification = hostCard && hostCard.querySelector('textarea') ? (hostCard.querySelector('textarea').value || '') : null;

  const { remoteUses, remoteJustification } = (${readRemoteCode.toString()})(cards);

  const checkboxName = el => {
    const aria = el.getAttribute('aria-label');
    if (aria) return norm(aria);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy.split(/\\s+/).map(id => document.getElementById(id)?.innerText || '').join(' ');
      if (norm(text)) return norm(text);
    }
    if (el.labels && el.labels.length) return norm(Array.from(el.labels).map(l => l.innerText).join(' '));
    const closestLabel = el.closest('label');
    if (closestLabel) return norm(closestLabel.innerText);
    return norm(el.innerText || el.textContent || '');
  };
  const checkboxes = Array.from(document.querySelectorAll('input[type="checkbox"], [role="checkbox"]'));
  const isCheckboxChecked = label => {
    const target = checkboxes.find(el => checkboxName(el) === label);
    if (!target) throw new Error('Privacy checkbox not found: ' + label);
    return target.tagName === 'INPUT' ? Boolean(target.checked) : target.getAttribute('aria-checked') === 'true';
  };

  const collectedData = [];
  for (const [key, label] of Object.entries(dataLabels)) {
    if (isCheckboxChecked(label)) collectedData.push(key);
  }
  const certifications = {};
  for (const [key, label] of Object.entries(certificationLabels)) {
    certifications[key] = isCheckboxChecked(label);
  }

  const singlePurposeCard = findSection('Single purpose description');
  const singlePurposeTa = singlePurposeCard.querySelector('textarea');
  if (!singlePurposeTa) throw new Error('privacy textarea not found: Single purpose description');
  const policyInput = findSection('Privacy policy URL').querySelector('input[type="text"]');
  const policy = policyInput ? (policyInput.value || '') : '';

  const pendingReview = Array.from(document.querySelectorAll('*'))
    .filter(el => visible(el) && el.children.length === 0 && /^Status:\\s/.test((el.innerText || '').trim()))
    .some(el => /\\bpending review\\b/i.test(el.innerText || ''));

  const fieldDisabledStates = Array.from(document.querySelectorAll('textarea, input[type="text"]'))
    .filter(visible)
    .map(el => Boolean(el.disabled));

  return {
    singlePurpose: singlePurposeTa.value || '',
    permissionJustifications,
    hostJustification,
    remoteUses,
    remoteJustification,
    collectedData: collectedData.sort(),
    certifications,
    policy,
    pendingReview,
    fieldDisabledStates,
  };
}, { sel: input.sectionSelector, dataLabels: input.dataLabels, certificationLabels: input.certificationLabels });

await task.finish({ keep: [] });

const permissionJustificationHashes = {};
for (const [k, v] of Object.entries(privacyRaw.permissionJustifications)) {
  permissionJustificationHashes[k] = sha256(v);
}

return {
  loginRequired: false,
  packageVersion,
  listing: {
    language: input.language,
    descriptionHash: sha256(listingRaw.description),
    category: listingRaw.category,
    promoVideoUrlHash: listingRaw.promoVideo ? sha256(listingRaw.promoVideo) : null,
    iconBase64: listingRaw.iconBase64,
    screenshotBase64s: listingRaw.screenshotBase64s,
    smallPromoBase64: listingRaw.smallPromoBase64,
    marqueePromoBase64: listingRaw.marqueePromoBase64,
    officialUrlHash: listingRaw.official && listingRaw.official !== 'None' ? sha256(listingRaw.official) : null,
    homepageUrlHash: listingRaw.homepage ? sha256(listingRaw.homepage) : null,
    supportUrlHash: listingRaw.support ? sha256(listingRaw.support) : null,
    matureContent: Boolean(listingRaw.mature),
  },
  privacy: {
    singlePurposeHash: sha256(privacyRaw.singlePurpose),
    permissionJustificationHashes,
    hostPermissionJustificationHash: privacyRaw.hostJustification !== null ? sha256(privacyRaw.hostJustification) : null,
    remoteCode: {
      uses: Boolean(privacyRaw.remoteUses),
      justificationHash: privacyRaw.remoteJustification ? sha256(privacyRaw.remoteJustification) : null,
    },
    collectedData: privacyRaw.collectedData,
    certifications: privacyRaw.certifications,
    policyUrlHash: sha256(privacyRaw.policy),
  },
  pendingReview: Boolean(privacyRaw.pendingReview),
  listingFieldDisabledStates: listingRaw.fieldDisabledStates,
  privacyFieldDisabledStates: privacyRaw.fieldDisabledStates,
};
`;
}

export async function readEgoDashboardState(
  workspace: LoadedWorkspace,
  options: { config?: EgoConfig; runner?: EgoRunner } = {},
): Promise<DashboardState> {
  const config = options.config ?? egoConfig();
  const runner = options.runner ?? runEgoScript;
  const { itemId, language } = workspace.config.target;
  const script = buildEgoReadScript({
    itemId,
    language,
    languageCandidates: languageOptionCandidates(language),
    requestedProfile: config.profile,
    spaceName: egoSpaceName(itemId, config.space),
  });
  const raw = await runner(script, { bin: config.bin, timeoutMs: 120_000 }) as RawEgoDashboardRead;
  return finalizeEgoDashboardState(itemId, raw);
}
