import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import YAML from 'yaml';
import { objectHash, sha256 } from '../../hash.js';
import { readImageMeta } from '../../image-meta.js';
import { nullableText, pathFrom, record, stringList, text } from '../../parse.js';

export type FirefoxRelease = {
  summary: string;
  description: string | null;
  homepageUrl: string | null;
  supportUrl: string | null;
  supportEmail: string | null;
  categories: string[];
  screenshots: string[];
  // Build steps and notes for AMO reviewers; sent only by `dashbye submit`.
  reviewerNotes: string | null;
  hash: string;
};

async function readTextWithHash(path: string, label = 'description'): Promise<{ text: string; hash: string }> {
  const bytes = await readFile(path).catch(() => { throw new Error(`cannot read ${label}: ${basename(path)}`); });
  return {
    text: bytes.toString('utf8').replace(/\r\n/g, '\n').replace(/\n+$/, ''),
    hash: sha256(bytes),
  };
}

export async function readText(path: string, label = 'description'): Promise<string> {
  return (await readTextWithHash(path, label)).text;
}

async function checkAndHashImage(path: string): Promise<string> {
  const bytes = await readFile(path).catch(() => { throw new Error(`cannot read Firefox screenshot: ${basename(path)}`); });
  let metadata;
  try {
    metadata = readImageMeta(bytes);
  } catch {
    throw new Error(`cannot read Firefox screenshot: ${basename(path)}`);
  }
  if (metadata.format !== 'png' && metadata.format !== 'jpeg') {
    throw new Error(`Firefox screenshots must be PNG or JPEG: ${basename(path)}`);
  }
  return sha256(bytes);
}

// `stores.firefox` in release.yml holds AMO-only fields; anything it omits falls back
// to the shared listing. Chrome-specific requirements do not apply here.
export async function loadFirefoxRelease(resources: string): Promise<FirefoxRelease> {
  const path = join(resources, 'release.yml');
  const raw = record(YAML.parse(await readFile(path, 'utf8').catch(() => { throw new Error('cannot read release definition: release.yml'); })), 'release');
  const listing = record(raw.listing ?? {}, 'listing');
  const stores = record(raw.stores ?? {}, 'stores');
  if (stores.firefox === undefined) throw new Error('release.yml must define stores.firefox.summary for Firefox Add-ons');
  const firefox = record(stores.firefox, 'stores.firefox');
  const summary = text(firefox.summary, 'stores.firefox.summary');
  if (summary.length > 250) throw new Error('stores.firefox.summary must contain at most 250 characters');

  const language = nullableText(listing.defaultLanguage, 'listing.defaultLanguage');
  const locales = record(listing.locales ?? {}, 'listing.locales');
  const locale = language && locales[language] !== undefined ? record(locales[language], `listing.locales.${language}`) : {};
  const descriptionFile = nullableText(firefox.description, 'stores.firefox.description') ?? nullableText(locale.description, `listing.locales.${language}.description`);
  const descriptionPath = descriptionFile ? pathFrom(resources, descriptionFile) : null;
  const screenshots = (firefox.screenshots !== undefined
    ? stringList(firefox.screenshots, 'stores.firefox.screenshots')
    : [...stringList(locale.screenshots, `listing.locales.${language}.screenshots`), ...stringList(listing.globalScreenshots, 'listing.globalScreenshots')]
  ).map(file => pathFrom(resources, file));
  const reviewerFile = nullableText(firefox.reviewerNotes, 'stores.firefox.reviewerNotes');
  const reviewerPath = reviewerFile ? pathFrom(resources, reviewerFile) : null;

  const [descriptionData, reviewerData, screenshotHashes] = await Promise.all([
    descriptionPath ? readTextWithHash(descriptionPath) : Promise.resolve(null),
    reviewerPath ? readTextWithHash(reviewerPath, 'reviewer notes') : Promise.resolve(null),
    Promise.all(screenshots.map(checkAndHashImage)),
  ]);

  const release = {
    summary,
    description: descriptionData ? descriptionData.text : null,
    homepageUrl: firefox.homepageUrl !== undefined ? nullableText(firefox.homepageUrl, 'stores.firefox.homepageUrl') : nullableText(listing.homepageUrl, 'listing.homepageUrl'),
    supportUrl: firefox.supportUrl !== undefined ? nullableText(firefox.supportUrl, 'stores.firefox.supportUrl') : nullableText(listing.supportUrl, 'listing.supportUrl'),
    supportEmail: nullableText(firefox.supportEmail, 'stores.firefox.supportEmail'),
    categories: stringList(firefox.categories, 'stores.firefox.categories'),
    screenshots,
    reviewerNotes: reviewerData ? reviewerData.text : null,
  };
  const files = [...(descriptionData ? [descriptionData.hash] : []), ...(reviewerData ? [reviewerData.hash] : []), ...screenshotHashes];
  return { ...release, hash: objectHash({ release, files }) };
}
