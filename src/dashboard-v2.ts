import {
  clickCombo,
  isDashboardUrl,
  isExactItemEditUrl,
  itemEditUrlFromDashboardUrl,
  itemSectionUrl,
  readSelectedCombo,
  type DashboardSection,
} from './dashboard-dom.js';
import { readOriginalImage } from './dashboard-image.js';
import { prepareApprovedUploads, type ApprovedUploads } from './approved-uploads.js';
import { sha256 } from './hash.js';
import { detailHash, visualHash } from './image-fingerprint.js';
import { COLLECTED_DATA_LABELS } from './privacy-categories.js';
import type { Browser, Locator, Page } from 'playwright-core';
import { assertDraftEditable, assertPlanWritable, fieldsLocked, UNLOCKED, type EditLock } from './edit-lock.js';
import type { DashboardState, DesiredState, ReconciliationPlan } from './reconcile.js';
import { dashboardVersionPattern } from './version.js';
import type { LoadedWorkspace } from './workspace.js';

export { isDashboardUrl, isExactItemEditUrl, itemEditUrlFromDashboardUrl, itemSectionUrl, type DashboardSection };

export const sectionSelector = '.TVM7Wc';
const dashboardEntry = 'https://chromewebstore.google.com/devconsole';
const sectionSuffixes: Record<DashboardSection, string> = { Package: '/package', 'Store listing': '/listing', Privacy: '/privacy' };

const dataLabels = COLLECTED_DATA_LABELS;

export const certificationLabels = {
  noSaleOrTransfer: 'I do not sell or transfer user data to third parties, outside of the approved use cases',
  relatedToSinglePurpose: "I do not use or transfer user data for purposes that are unrelated to my item's single purpose",
  noCreditworthinessUse: 'I do not use or transfer user data to determine creditworthiness or for lending purposes',
} as const;

export class LoginRequiredError extends Error {
  constructor() {
    super('manual Google login is required in the dedicated Chrome window');
    this.name = 'LoginRequiredError';
  }
}

function loginRequired(value: string): boolean {
  try {
    return new URL(value).hostname === 'accounts.google.com';
  } catch {
    return false;
  }
}

async function waitForPublisherScopedUrl(page: Page, itemId: string): Promise<string> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (loginRequired(page.url())) throw new LoginRequiredError();
    const derived = itemEditUrlFromDashboardUrl(page.url(), itemId);
    if (derived) return derived;
    const itemLink = page.locator(`a[href*="/${itemId}/edit"]`).first();
    if (await itemLink.count()) {
      const href = await itemLink.getAttribute('href');
      if (href) {
        const target = new URL(href, page.url()).toString();
        if (isExactItemEditUrl(target, itemId)) return target;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Dashboard publisher context is unavailable; select the publisher in the dedicated Chrome window');
}

async function waitForItemEditor(page: Page, itemId: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (loginRequired(page.url())) throw new LoginRequiredError();
    if (isExactItemEditUrl(page.url(), itemId)) {
      const navigation = page.getByRole('link', { name: 'Package', exact: true });
      if (await navigation.count()) return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!isExactItemEditUrl(page.url(), itemId)) throw new Error('Dashboard navigation reached a different item');
  throw new Error('configured Dashboard item is unavailable');
}

// window.name survives same-origin navigation and reloads, so separate CLI
// invocations can reuse our work page without taking over a user's editor.
const workPageName = (itemId: string) => `dashbye:${sha256(itemId)}`;

export function isDashboardLoginUrl(value: string, depth = 0): boolean {
  if (depth > 4 || !loginRequired(value)) return false;
  const url = new URL(value);
  return [...url.searchParams.values()].some(target =>
    isDashboardUrl(target) || isDashboardLoginUrl(target, depth + 1));
}

function publisherScope(value: string): string | null {
  if (!isDashboardUrl(value)) return null;
  const segments = new URL(value).pathname.split('/').filter(Boolean);
  return segments[segments.indexOf('devconsole') + 1] ?? null;
}

export async function selectDashboardPage(browser: Browser, itemId: string): Promise<Page> {
  const contexts = browser.contexts();
  const pages = contexts.flatMap(context => context.pages()).filter(page => !page.isClosed());
  const exactPages = pages.filter(page => isExactItemEditUrl(page.url(), itemId));
  const dashboardPages = pages.filter(page => isDashboardUrl(page.url()));
  // An exact item editor takes precedence over unrelated Dashboard tabs.
  const scoped = (exactPages.length ? exactPages : dashboardPages)
    .map(page => ({ page, target: itemEditUrlFromDashboardUrl(page.url(), itemId) }))
    .filter((candidate): candidate is { page: Page; target: string } => Boolean(candidate.target));
  // Host aliases, subpages and query strings may name the same publisher.
  if (new Set(scoped.map(candidate => publisherScope(candidate.target))).size > 1
    || new Set(scoped.map(candidate => candidate.page.context())).size > 1) {
    throw new Error('multiple publisher Dashboard contexts are open');
  }

  const ownership = await Promise.all(pages.filter(page => isDashboardUrl(page.url()) || loginRequired(page.url())).map(async page => ({
    page,
    owned: await page.evaluate(name => window.name === name, workPageName(itemId)).catch(() => false),
  })));
  const ownedPages = ownership.filter(candidate => candidate.owned).map(candidate => candidate.page);
  const existing = exactPages.find(page => ownedPages.includes(page));
  if (existing) {
    // Start from saved server state, including after an interrupted sync. Only
    // our work page is reloaded; other editors may contain unsaved user changes.
    await existing.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
    await existing.evaluate(name => { window.name = name; }, workPageName(itemId));
    await waitForItemEditor(existing, itemId);
    return existing;
  }

  // Login redirects still belong to this workflow. Repeated attempts must not
  // open more pages that all redirect back to the editor after authentication.
  // Stale user editors can retain an exact URL after the session expires.
  // Their presence must not cause another work page on each login retry.
  if (pages.some(page => isDashboardLoginUrl(page.url())
    || (ownedPages.includes(page) && loginRequired(page.url())))) {
    throw new LoginRequiredError();
  }

  const context = scoped[0]?.page.context() ?? (contexts.length === 1 ? contexts[0] : undefined);
  if (!context) throw new Error('expected one dedicated Chrome browser context');
  const page = ownedPages.find(candidate => candidate.context() === context && isDashboardUrl(candidate.url()))
    ?? await context.newPage();
  const markOwned = () => page.evaluate(name => { window.name = name; }, workPageName(itemId));
  const navigate = async (url: string) => {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    // Cross-origin login redirects may clear window.name; mark the landing page.
    await markOwned();
  };
  await markOwned();

  let target: string;
  if (scoped.length) {
    target = scoped[0]!.target;
  } else {
    if (!isDashboardUrl(page.url())) {
      await navigate(dashboardEntry);
    }
    target = await waitForPublisherScopedUrl(page, itemId);
  }

  await navigate(target);
  await waitForItemEditor(page, itemId);
  return page;
}

async function openPage(page: Page, itemId: string, name: DashboardSection): Promise<void> {
  const pathSuffix = sectionSuffixes[name];
  const titlePrefix = name.toLowerCase().split(' ')[0]!;
  // The Dashboard updates the URL before it renders the new section, and its
  // root title also contains "Store", so only path and title together are settled.
  const waitSettled = (timeout: number) => page.waitForFunction(
    ({ prefix, suffix }) => location.pathname.endsWith(suffix) && document.title.toLowerCase().startsWith(prefix),
    { prefix: titlePrefix, suffix: pathSuffix },
    { timeout },
  ).then(() => true, () => false);
  const settled = async () => new URL(page.url()).pathname.endsWith(pathSuffix)
    && (await page.title()).toLowerCase().startsWith(titlePrefix);
  if (!await settled()) {
    const link = page.getByRole('link', { name, exact: true }).filter({ visible: true }).first();
    await link.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {
      throw new Error(`${name} navigation was not found`);
    });
    await link.click();
  }
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  if (await waitSettled(20_000)) return;
  const target = itemSectionUrl(page.url(), itemId, name);
  if (!target) throw new Error(`${name} page did not settle`);
  await page.goto(target, { waitUntil: 'domcontentloaded' });
  if (!await waitSettled(30_000)) throw new Error(`${name} page did not settle`);
}

async function section(page: Page, text: string): Promise<Locator> {
  const candidates = page.locator(sectionSelector).filter({ hasText: text, visible: true });
  const count = await candidates.count();
  if (count < 1) throw new Error(`Dashboard section not found: ${text}`);
  return candidates.first();
}

// "Remote code" also appears in permission justifications (for example "does not
// execute remote code"), and hasText is a case-insensitive substring match. Only the
// remote-code card contains the yes/no radios, so require them to disambiguate.
// The Dashboard omits the card for some items (seen 2026-12-22); null means absent.
export async function remoteCodeSection(page: Page): Promise<Locator | null> {
  const candidates = page
    .locator(sectionSelector)
    .filter({ hasText: 'Remote code', visible: true })
    .filter({ has: page.locator('input[type="radio"]') });
  const count = await candidates.count();
  if (count > 1) throw new Error('Dashboard section is ambiguous: Remote code');
  return count === 1 ? candidates.first() : null;
}

async function selectedCombo(page: Page, prefix: string): Promise<string> {
  return page.evaluate(readSelectedCombo, prefix);
}

async function selectCombo(page: Page, prefix: string, value: string): Promise<void> {
  if ((await selectedCombo(page, prefix)) === value) return;
  await page.evaluate(clickCombo, prefix);
  const option = page.getByRole('option', { name: value, exact: true }).filter({ visible: true });
  if (await option.count() !== 1) throw new Error(`${prefix} option not found: ${value}`);
  await option.evaluate(element => (element as HTMLElement).click());
}

export function languageOptionCandidates(language: string): string[] {
  return [...new Set([
    language.trim(),
    language.replace(/^English – en \(default\)$/, 'English').trim(),
  ])];
}

async function imageHash(locator: Locator): Promise<string | null> {
  const visible = locator.filter({ visible: true });
  if (await visible.count() === 0) return null;
  return visualHash(await readOriginalImage(visible.first()));
}

async function imageHashes(locator: Locator): Promise<string[]> {
  const visible = locator.filter({ visible: true });
  const count = await visible.count();
  if (count === 0) return [];
  const boxes = await Promise.all(Array.from({ length: count }, (_, index) => visible.nth(index).boundingBox()));
  const positions = new Set<string>();
  const unique: Locator[] = [];
  for (let index = 0; index < count; index += 1) {
    const box = boxes[index];
    if (!box) continue;
    const position = [box.x, box.y, box.width, box.height].map(value => Math.round(value * 10) / 10).join(':');
    if (positions.has(position)) continue;
    positions.add(position);
    unique.push(visible.nth(index));
  }
  return Promise.all(unique.map(async image => detailHash(await readOriginalImage(image))));
}

async function readPackageVersion(page: Page, itemId: string): Promise<string | null> {
  await openPage(page, itemId, 'Package');
  const texts = await page.locator(sectionSelector).filter({ visible: true }).allInnerTexts();
  for (const text of texts) {
    if (!/\bdraft\b/i.test(text)) continue;
    const version = text.match(dashboardVersionPattern())?.[0];
    if (version) return version;
  }
  const text = await page.locator('body').innerText();
  const versions = [...new Set(text.match(dashboardVersionPattern('g')) ?? [])];
  return versions[0] ?? null;
}

async function chooseLanguage(page: Page, language: string): Promise<void> {
  const candidates = languageOptionCandidates(language);
  if (candidates.includes(await selectedCombo(page, 'Language'))) return;
  const combo = page.getByRole('combobox').filter({ hasText: 'Language', visible: true }).first();
  await combo.evaluate(element => (element as HTMLElement).click());
  for (const candidate of candidates) {
    const option = page.getByRole('option', { name: candidate, exact: true }).filter({ visible: true });
    if (await option.count() === 1) {
      await option.evaluate(element => (element as HTMLElement).click());
      return;
    }
  }
  throw new Error(`Language option not found: ${language}`);
}

async function readListing(page: Page, itemId: string, language: string): Promise<DashboardState['listing']> {
  await openPage(page, itemId, 'Store listing');
  await chooseLanguage(page, language);
  const [hasLocalizedScreenshots, hasLocalizedVideo] = await Promise.all([
    page.getByText('Localized screenshots', { exact: true }).count(),
    page.getByText('Localized promo video', { exact: true }).count(),
  ]);
  const [
    description,
    category,
    promoVideoUrl,
    official,
    homepage,
    support,
    mature,
    iconVisualHash,
    screenshotVisualHashes,
    smallPromoVisualHash,
    marqueePromoVisualHash,
  ] = await Promise.all([
    page.locator('textarea').filter({ visible: true }).first().inputValue(),
    selectedCombo(page, 'Category'),
    section(page, hasLocalizedVideo ? 'Localized promo video' : 'Global promo video')
      .then(s => s.locator('input[type="text"]').inputValue()),
    selectedCombo(page, 'Official URL'),
    section(page, 'Homepage URL').then(s => s.locator('input[type="text"]').inputValue()),
    section(page, 'Support URL').then(s => s.locator('input[type="text"]').inputValue()),
    section(page, 'Mature content').then(s => s.getByRole('switch').getAttribute('aria-checked')),
    imageHash(page.locator('img[alt="Store icon"]')),
    section(page, hasLocalizedScreenshots ? 'Localized screenshots' : 'Screenshots')
      .then(s => imageHashes(s.locator('img[alt^="Screenshot"]'))),
    imageHash(page.locator('img[alt="Small promo tile"]')),
    imageHash(page.locator('img[alt="Marquee promo tile"]')),
  ]);
  return {
    language,
    descriptionHash: sha256(description),
    category,
    promoVideoUrlHash: promoVideoUrl ? sha256(promoVideoUrl) : null,
    iconVisualHash,
    screenshotVisualHashes,
    smallPromoVisualHash,
    marqueePromoVisualHash,
    officialUrlHash: official && official !== 'None' ? sha256(official) : null,
    homepageUrlHash: homepage ? sha256(homepage) : null,
    supportUrlHash: support ? sha256(support) : null,
    matureContent: mature === 'true',
  };
}

async function sectionTextArea(page: Page, label: string): Promise<string> {
  const target = await section(page, label);
  const textarea = target.locator('textarea').first();
  if (await textarea.count() !== 1) throw new Error(`privacy textarea not found: ${label}`);
  return textarea.inputValue();
}

async function readPermissionJustifications(page: Page): Promise<Record<string, string>> {
  const entries = await page.locator(sectionSelector).filter({ visible: true }).evaluateAll(cards =>
    cards.flatMap(card => {
      const label = ((card as HTMLElement).innerText ?? '').match(/^([A-Za-z][A-Za-z0-9_.-]*) justification\b/m)?.[1];
      if (!label) return [];
      const textarea = card.querySelector('textarea');
      return textarea ? [[label, textarea.value] as const] : [];
    }));
  const hashes: Record<string, string> = {};
  for (const [label, value] of entries) hashes[label] = sha256(value);
  return hashes;
}

async function readPrivacy(page: Page, itemId: string): Promise<DashboardState['privacy']> {
  await openPage(page, itemId, 'Privacy');
  const hostSection = page.locator(sectionSelector).filter({ hasText: 'Host permission justification', visible: true }).first();
  const [
    singlePurpose,
    permissionJustificationHashes,
    hostPermissionJustificationHash,
    remoteCode,
    collectedData,
    certifications,
    policy,
  ] = await Promise.all([
    sectionTextArea(page, 'Single purpose description'),
    readPermissionJustifications(page),
    hostSection.count().then(async count => count ? sha256(await hostSection.locator('textarea').first().inputValue()) : null),
    remoteCodeSection(page).then(async remote => {
      if (!remote) return { uses: false, justificationHash: null };
      const remoteTextarea = remote.locator('textarea');
      const [uses, justification] = await Promise.all([
        remote.locator('input[type="radio"]').nth(1).isChecked(),
        remoteTextarea.count().then(count => count ? remoteTextarea.first().inputValue() : ''),
      ]);
      return { uses, justificationHash: justification ? sha256(justification) : null };
    }),
    Promise.all(Object.entries(dataLabels).map(async ([key, label]) =>
      await page.getByRole('checkbox', { name: label, exact: true }).isChecked() ? key : null))
      .then(keys => keys.filter((key): key is string => key !== null).sort()),
    Promise.all((Object.entries(certificationLabels) as Array<[keyof typeof certificationLabels, string]>).map(async ([key, label]) =>
      [key, await page.getByRole('checkbox', { name: label, exact: true }).isChecked()] as const))
      .then(entries => Object.fromEntries(entries) as DashboardState['privacy']['certifications']),
    section(page, 'Privacy policy URL').then(s => s.locator('input[type="text"]').inputValue()),
  ]);
  return {
    singlePurposeHash: sha256(singlePurpose),
    permissionJustificationHashes,
    hostPermissionJustificationHash,
    remoteCode,
    collectedData,
    certifications,
    policyUrlHash: sha256(policy),
  };
}

// The item header shows "Status: Pending review" while a submission is in review.
// Only whether that status is shown is kept, not the header text.
async function pendingReview(page: Page): Promise<boolean> {
  const status = page.getByText(/^Status:\s/).filter({ visible: true });
  if (await status.count() === 0) return false;
  return /\bpending review\b/i.test(await status.first().innerText());
}

// In review, the Dashboard disables every listing and privacy text control.
async function fieldsDisabled(page: Page): Promise<boolean> {
  const disabled = await page.locator('textarea, input[type="text"]').filter({ visible: true })
    .evaluateAll(elements => elements.map(element => {
      if (element.matches(':disabled')) return true;
      const aria = element.closest('[aria-disabled]');
      return aria?.getAttribute('aria-disabled') === 'true';
    }));
  return fieldsLocked(disabled);
}

export async function readDashboardState(page: Page, workspace: LoadedWorkspace): Promise<DashboardState> {
  if (!isExactItemEditUrl(page.url(), workspace.config.target.itemId)) throw new Error('Dashboard item changed during read');
  const packageVersion = await readPackageVersion(page, workspace.config.target.itemId);
  const listing = await readListing(page, workspace.config.target.itemId, workspace.config.target.language);
  const listingFieldsDisabled = await fieldsDisabled(page);
  const privacy = await readPrivacy(page, workspace.config.target.itemId);
  const [isPendingReview, privacyFieldsDisabled] = await Promise.all([pendingReview(page), fieldsDisabled(page)]);
  const editLock: EditLock = {
    ...UNLOCKED,
    pendingReview: isPendingReview,
    listingFieldsDisabled,
    privacyFieldsDisabled,
  };
  return { itemId: workspace.config.target.itemId, packageVersion, listing, privacy, editLock };
}

// The CLI refuses locked plans before writing; this repeats the check on the live
// page because the item may enter review between confirmation and the first fill.
async function assertPageEditable(page: Page, area: 'listing' | 'privacy' | null): Promise<void> {
  const disabled = area ? await fieldsDisabled(page) : false;
  assertDraftEditable({
    ...UNLOCKED,
    pendingReview: await pendingReview(page),
    listingFieldsDisabled: area === 'listing' && disabled,
    privacyFieldsDisabled: area === 'privacy' && disabled,
  });
}

async function saveDraft(page: Page): Promise<void> {
  const candidates = page.getByRole('button', { name: 'Save draft', exact: true });
  let button: Locator | null = null;
  for (let index = 0; index < await candidates.count(); index += 1) {
    const candidate = candidates.nth(index);
    if (await candidate.isVisible()) {
      button = candidate;
      break;
    }
  }
  if (!button) throw new Error('visible Save draft button was not found');
  for (let attempt = 0; attempt < 120 && !await button.isEnabled(); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  if (!await button.isEnabled()) throw new Error('Save draft did not become enabled');
  await button.evaluate(element => (element as HTMLElement).click());
  let disabledSince = 0;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (!await button.isEnabled()) {
      if (!disabledSince) disabledSince = Date.now();
      if (Date.now() - disabledSince >= 3_000) return;
    } else {
      disabledSince = 0;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('Save draft did not settle');
}

async function removeImages(page: Page, pattern: RegExp): Promise<void> {
  while (true) {
    const buttons = page.getByRole('button', { name: pattern }).filter({ visible: true });
    const before = await buttons.count();
    if (before === 0) return;
    const button = buttons.first();
    await button.evaluate(element => (element as HTMLElement).click());
    const dialog = page.getByRole('dialog').filter({ hasText: 'Remove Image' }).last();
    const confirmationVisible = await dialog.waitFor({ state: 'visible', timeout: 2_000 })
      .then(() => true)
      .catch(() => false);
    if (confirmationVisible) {
      const confirm = dialog.getByRole('button', { name: 'Remove', exact: true });
      if (await confirm.count() !== 1) throw new Error('Remove Image confirmation button was not found');
      await confirm.click();
      await dialog.waitFor({ state: 'hidden', timeout: 30_000 });
    }
    for (let attempt = 0; attempt < 60 && await buttons.count() >= before; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (await buttons.count() >= before) throw new Error('Dashboard did not remove the selected image');
  }
}

async function uploadToSection(page: Page, heading: string, files: ApprovedUploads['listing']['screenshots']): Promise<void> {
  const target = await section(page, heading);
  for (const file of files) {
    const previews = target.locator('img').filter({ visible: true });
    const before = await previews.count();
    await target.locator('input[type="file"]').setInputFiles(file);
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const count = await previews.count();
      const loaded = count > before && await previews.evaluateAll(images => images.every(image => {
        const element = image as HTMLImageElement;
        return element.complete && element.naturalWidth > 0 && element.naturalHeight > 0;
      }));
      if (loaded) break;
      await new Promise(resolve => setTimeout(resolve, 500));
      if (attempt === 119) throw new Error(`Dashboard did not finish the image upload: ${heading}`);
    }
  }
}

async function applyListing(page: Page, itemId: string, desired: DesiredState, plan: ReconciliationPlan, uploads: ApprovedUploads['listing']): Promise<void> {
  const operations = plan.operations.filter(operation => operation.area === 'listing');
  if (!operations.length) return;
  await openPage(page, itemId, 'Store listing');
  await chooseLanguage(page, desired.listing.language);
  await assertPageEditable(page, 'listing');
  const has = (field: string) => operations.some(operation => operation.field === field);
  if (has('description')) await page.locator('textarea').filter({ visible: true }).first().fill(desired.listingValues.description);
  if (has('category')) await selectCombo(page, 'Category', desired.listing.category);
  const videoHeading = await page.getByText('Localized promo video', { exact: true }).count() ? 'Localized promo video' : 'Global promo video';
  if (has('promoVideoUrl')) await (await section(page, videoHeading)).locator('input[type="text"]').fill(desired.listingValues.promoVideoUrl ?? '');
  if (has('homepageUrl')) await (await section(page, 'Homepage URL')).locator('input[type="text"]').fill(desired.listingValues.homepageUrl ?? '');
  if (has('supportUrl')) await (await section(page, 'Support URL')).locator('input[type="text"]').fill(desired.listingValues.supportUrl ?? '');
  if (has('officialUrl')) await selectCombo(page, 'Official URL', desired.listingValues.officialUrl ?? 'None');
  if (has('matureContent')) {
    const toggle = (await section(page, 'Mature content')).getByRole('switch');
    if ((await toggle.getAttribute('aria-checked')) !== String(desired.listing.matureContent)) await toggle.click();
  }
  if (has('icon')) {
    await removeImages(page, /Remove image Store icon/);
    await uploadToSection(page, 'Store icon', [uploads.icon]);
  }
  if (has('screenshots')) {
    await removeImages(page, /Remove image Screenshot/);
    const screenshotHeading = await page.getByText('Localized screenshots', { exact: true }).count() ? 'Localized screenshots' : 'Screenshots';
    await uploadToSection(page, screenshotHeading, uploads.screenshots);
  }
  for (const [field, heading, alt, file] of [
    ['smallPromo', 'Small promo tile', 'Small promo tile', uploads.smallPromo],
    ['marqueePromo', 'Marquee promo tile', 'Marquee promo tile', uploads.marqueePromo],
  ] as const) {
    if (!has(field)) continue;
    await removeImages(page, new RegExp(`Remove image ${alt}`));
    if (file) await uploadToSection(page, heading, [file]);
  }
  await saveDraft(page);
}

async function setCheckbox(page: Page, label: string, checked: boolean): Promise<void> {
  const checkbox = page.getByRole('checkbox', { name: label, exact: true });
  if (await checkbox.isChecked() !== checked) await checkbox.setChecked(checked);
}

async function applyPrivacy(page: Page, itemId: string, desired: DesiredState, plan: ReconciliationPlan): Promise<void> {
  const operations = plan.operations.filter(operation => operation.area === 'privacy');
  if (!operations.length) return;
  await openPage(page, itemId, 'Privacy');
  await assertPageEditable(page, 'privacy');
  const values = desired.privacyValues;
  const has = (field: string) => operations.some(operation => operation.field === field);
  if (has('singlePurpose')) {
    await (await section(page, 'Single purpose description')).locator('textarea').fill(values.singlePurpose);
  }
  if (has('permissionJustifications')) {
    for (const [permission, justification] of Object.entries(values.permissionJustifications)) {
      await (await section(page, `${permission} justification`)).locator('textarea').fill(justification);
    }
  }
  if (has('hostPermissionJustification') && values.hostPermissionJustification) {
    await (await section(page, 'Host permission justification')).locator('textarea').fill(values.hostPermissionJustification);
  }
  if (has('remoteCode')) {
    const remote = await remoteCodeSection(page);
    if (!remote) throw new Error('Dashboard has no Remote code card for this item; set privacy.remoteCode.uses to false with no justification');
    await remote.locator('input[type="radio"]').nth(values.remoteCode.uses ? 1 : 0).setChecked(true);
    await remote.locator('textarea').fill(values.remoteCode.justification ?? '');
  }
  if (has('collectedData')) {
    for (const [key, label] of Object.entries(dataLabels)) await setCheckbox(page, label, values.collectedData.includes(key));
  }
  if (has('certifications')) {
    for (const [key, label] of Object.entries(certificationLabels) as Array<[keyof typeof certificationLabels, string]>) {
      await setCheckbox(page, label, values.certifications[key]);
    }
  }
  if (has('policyUrl')) {
    await (await section(page, 'Privacy policy URL')).locator('input[type="text"]').fill(values.policyUrl);
  }
  await saveDraft(page);
}

async function applyPackage(page: Page, workspace: LoadedWorkspace, plan: ReconciliationPlan, upload: ApprovedUploads['package']): Promise<void> {
  if (!plan.operations.some(operation => operation.area === 'package')) return;
  if (!upload) throw new Error('package upload requires a ZIP artifact');
  await openPage(page, workspace.config.target.itemId, 'Package');
  const dialog = page.locator('[role="dialog"]').filter({ has: page.locator('input[type="file"][accept*=".zip"]') }).last();
  if (!await dialog.isVisible()) {
    await page.getByRole('button', { name: 'Upload new package', exact: true }).click();
  }
  await dialog.waitFor({ state: 'visible', timeout: 30_000 });
  const input = dialog.locator('input[type="file"][accept*=".zip"]').first();
  // File inputs in the Dashboard dialog are hidden by design. Playwright can
  // upload to an attached input without requiring it to be visible.
  await input.waitFor({ state: 'attached', timeout: 30_000 });
  await input.setInputFiles(upload);
  for (let attempt = 0; attempt < 240 && await dialog.isVisible(); attempt += 1) {
    const dialogs = await page.locator('[role="dialog"]:visible').allInnerTexts();
    const message = dialogs.join(' ').replace(/\s+/g, ' ').trim();
    if (/problem uploading your file/i.test(message)) throw new Error('Dashboard rejected the package upload');
    if (/permission/i.test(message) && await page.getByRole('button', { name: 'Proceed', exact: true }).isVisible()) {
      throw new Error('Dashboard requires a separate permission-change confirmation');
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  if (await dialog.isVisible()) throw new Error('package upload did not finish');
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const uploadedVersion = await readPackageVersion(page, workspace.config.target.itemId);
    if (uploadedVersion === workspace.artifact.manifest.version) return;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('package upload did not reach the expected version');
}

export async function applyReconciliationPlan(page: Page, workspace: LoadedWorkspace, desired: DesiredState, plan: ReconciliationPlan): Promise<DashboardState> {
  assertPlanWritable(plan);
  const uploads = await prepareApprovedUploads(workspace, desired, plan);
  if (plan.operations.length) await assertPageEditable(page, null);
  await applyPackage(page, workspace, plan, uploads.package);
  await applyListing(page, workspace.config.target.itemId, desired, plan, uploads.listing);
  await applyPrivacy(page, workspace.config.target.itemId, desired, plan);
  return readDashboardState(page, workspace);
}
