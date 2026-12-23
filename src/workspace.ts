import { access, readFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import YAML from 'yaml';
import { loadArtifact, type ArtifactFacts } from './artifact.js';
import { objectHash, sha256 } from './hash.js';
import { readImageMeta } from './image-meta.js';
import { boolean, nullableText, pathFrom, record, stringList, text } from './parse.js';
import { closestCollectedDataCategory, isCollectedDataCategory } from './privacy-categories.js';
import { loadProject } from './project.js';
import { normalizeLoopbackEndpoint, assertItemId } from './security.js';
import { isDashboardReadableVersion } from './version.js';

export const CONFIG_NAME = 'dashbye.config.yml';

export type ProjectConfig = {
  schema: 'dashbye/config/v1' | 'dashbye/config/v2';
  project: string;
  artifact: string;
  resources: string;
  target: { itemId: string; language: string; endpoint: string };
};

export type PrivacyConfig = {
  singlePurpose: string;
  permissionJustifications: Record<string, string>;
  hostPermissionJustification: string | null;
  remoteCode: { uses: boolean; justification: string | null };
  collectedData: string[];
  certifications: {
    noSaleOrTransfer: boolean;
    relatedToSinglePurpose: boolean;
    noCreditworthinessUse: boolean;
  };
  policyUrl: string;
};

export type ListingLocaleConfig = {
  description: string;
  screenshots: string[];
  promoVideoUrl: string | null;
};

export type ReleaseConfig = {
  schema: 'dashbye/release/v1';
  listing: {
    defaultLanguage: string;
    category: string;
    locales: Record<string, ListingLocaleConfig>;
    assets: { icon: string; smallPromo: string | null; marqueePromo: string | null };
    globalScreenshots: string[];
    globalPromoVideoUrl: string | null;
    officialUrl: string | null;
    homepageUrl: string | null;
    supportUrl: string | null;
    matureContent: boolean;
  };
  privacy: PrivacyConfig;
};

export type ResolvedLocale = Omit<ListingLocaleConfig, 'description' | 'screenshots'> & {
  descriptionPath: string;
  descriptionText: string;
  screenshots: string[];
};

export type ResolvedRelease = Omit<ReleaseConfig, 'listing'> & {
  path: string;
  listing: Omit<ReleaseConfig['listing'], 'locales' | 'assets' | 'globalScreenshots'> & {
    locales: Record<string, ResolvedLocale>;
    assets: { icon: string; smallPromo: string | null; marqueePromo: string | null };
    globalScreenshots: string[];
  };
  resourceHashes: Record<string, string>;
  hash: string;
};

export type LoadedWorkspace = {
  configPath: string;
  config: ProjectConfig & { project: string; artifact: string; resources: string };
  artifact: ArtifactFacts;
  release: ResolvedRelease;
};

export type WorkspaceOverrides = {
  project?: string;
  artifact?: string;
  resources?: string;
  itemId?: string;
  language?: string;
  endpoint?: string;
};

export type ValidationIssue = {
  severity: 'error' | 'warning' | 'info';
  code: string;
  message: string;
};

async function validateAndHashImage(path: string, kind: 'icon' | 'screenshot' | 'smallPromo' | 'marqueePromo'): Promise<string> {
  let bytes: Buffer;
  let metadata;
  try {
    bytes = await readFile(path);
    metadata = readImageMeta(bytes);
  } catch {
    throw new Error(`cannot read ${kind} image: ${basename(path)}`);
  }
  if (metadata.format !== 'png' && metadata.format !== 'jpeg') throw new Error(`${kind} must be PNG or JPEG: ${basename(path)}`);
  const dimensions = kind === 'icon' ? [[128, 128]]
    : kind === 'smallPromo' ? [[440, 280]]
    : kind === 'marqueePromo' ? [[1400, 560]]
    : [[1280, 800], [640, 400]];
  if (!dimensions.some(([width, height]) => metadata.width === width && metadata.height === height)) {
    throw new Error(`${kind} has invalid dimensions: ${basename(path)}`);
  }
  if (kind === 'screenshot' && metadata.format === 'png' && metadata.hasAlpha) {
    throw new Error(`screenshots must not contain alpha: ${basename(path)}`);
  }
  return sha256(bytes);
}

export async function discoverConfig(start = process.cwd()): Promise<string | null> {
  let directory = resolve(start);
  while (true) {
    const candidate = join(directory, CONFIG_NAME);
    if (await access(candidate).then(() => true).catch(() => false)) return candidate;
    const parent = dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

// The Chrome target in the legacy single-target shape used by the Chrome adapter.
export async function loadProjectConfig(configPath: string): Promise<ProjectConfig & { project: string; artifact: string; resources: string }> {
  const setup = await loadProject(configPath);
  const chrome = setup.targets.chrome;
  if (!chrome) throw new Error('the Chrome Web Store is not configured for this project; run dashbye init to change stores');
  return {
    schema: setup.schema,
    project: setup.project,
    artifact: chrome.artifact,
    resources: setup.resources,
    target: { itemId: chrome.itemId, language: chrome.language, endpoint: setup.endpoint },
  };
}

function parsePrivacy(value: unknown): PrivacyConfig {
  const raw = record(value, 'privacy');
  const justificationsRaw = record(raw.permissionJustifications ?? {}, 'privacy.permissionJustifications');
  const remote = record(raw.remoteCode, 'privacy.remoteCode');
  const certifications = record(raw.certifications, 'privacy.certifications');
  return {
    singlePurpose: text(raw.singlePurpose, 'privacy.singlePurpose'),
    permissionJustifications: Object.fromEntries(Object.entries(justificationsRaw).map(([key, value]) => [key, text(value, `privacy.permissionJustifications.${key}`)])),
    hostPermissionJustification: nullableText(raw.hostPermissionJustification, 'privacy.hostPermissionJustification'),
    remoteCode: {
      uses: boolean(remote.uses, 'privacy.remoteCode.uses'),
      justification: nullableText(remote.justification, 'privacy.remoteCode.justification'),
    },
    collectedData: stringList(raw.collectedData, 'privacy.collectedData'),
    certifications: {
      noSaleOrTransfer: boolean(certifications.noSaleOrTransfer, 'privacy.certifications.noSaleOrTransfer'),
      relatedToSinglePurpose: boolean(certifications.relatedToSinglePurpose, 'privacy.certifications.relatedToSinglePurpose'),
      noCreditworthinessUse: boolean(certifications.noCreditworthinessUse, 'privacy.certifications.noCreditworthinessUse'),
    },
    policyUrl: text(raw.policyUrl, 'privacy.policyUrl'),
  };
}

export async function loadRelease(resources: string): Promise<ResolvedRelease> {
  const path = join(resources, 'release.yml');
  let raw: Record<string, unknown>;
  try {
    raw = record(YAML.parse(await readFile(path, 'utf8')), 'release');
  } catch {
    throw new Error(`cannot read release definition: ${basename(path)}`);
  }
  if (raw.schema !== 'dashbye/release/v1') throw new Error('unsupported release schema');
  const listingRaw = record(raw.listing, 'listing');
  const localesRaw = record(listingRaw.locales, 'listing.locales');
  const assetsRaw = record(listingRaw.assets, 'listing.assets');
  const resourceHashes: Record<string, string> = {};
  const locales: Record<string, ResolvedLocale> = {};
  const localeEntries = Object.entries(localesRaw).map(([language, localeValue]) => {
    const locale = record(localeValue, `listing.locales.${language}`);
    const descriptionPath = pathFrom(resources, text(locale.description, `listing.locales.${language}.description`));
    const screenshots = stringList(locale.screenshots, `listing.locales.${language}.screenshots`).map(item => pathFrom(resources, item));
    if (screenshots.length > 5) throw new Error(`listing.locales.${language}.screenshots may contain at most five files`);
    return {
      language,
      descriptionPath,
      screenshots,
      promoVideoUrl: nullableText(locale.promoVideoUrl, `listing.locales.${language}.promoVideoUrl`),
    };
  });
  const resolveAssetPath = (key: 'icon' | 'smallPromo' | 'marqueePromo', required: boolean): string | null => {
    const value = nullableText(assetsRaw[key], `listing.assets.${key}`);
    if (!value) {
      if (required) throw new Error(`listing.assets.${key} is required`);
      return null;
    }
    return pathFrom(resources, value);
  };
  const iconPath = resolveAssetPath('icon', true)!;
  const smallPromoPath = resolveAssetPath('smallPromo', false);
  const marqueePromoPath = resolveAssetPath('marqueePromo', false);
  const globalScreenshots = stringList(listingRaw.globalScreenshots, 'listing.globalScreenshots').map(item => pathFrom(resources, item));
  if (globalScreenshots.length > 5) throw new Error('listing.globalScreenshots may contain at most five files');

  const [resolvedLocales, iconHash, smallPromoHash, marqueePromoHash, globalScreenshotHashes] = await Promise.all([
    Promise.all(localeEntries.map(async entry => {
      const [descriptionBytes, screenshotHashes] = await Promise.all([
        readFile(entry.descriptionPath).catch(() => {
          throw new Error(`cannot read description: ${basename(entry.descriptionPath)}`);
        }),
        Promise.all(entry.screenshots.map(file => validateAndHashImage(file, 'screenshot'))),
      ]);
      const descriptionText = descriptionBytes.toString('utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '');
      if (!descriptionText.trim() || descriptionText.length > 16_000) {
        throw new Error(`description for ${entry.language} must contain 1–16,000 characters`);
      }
      return {
        ...entry,
        descriptionText,
        descriptionHash: sha256(descriptionBytes),
        screenshotHashes,
      };
    })),
    validateAndHashImage(iconPath, 'icon'),
    smallPromoPath ? validateAndHashImage(smallPromoPath, 'smallPromo') : Promise.resolve(null),
    marqueePromoPath ? validateAndHashImage(marqueePromoPath, 'marqueePromo') : Promise.resolve(null),
    Promise.all(globalScreenshots.map(file => validateAndHashImage(file, 'screenshot'))),
  ]);

  for (const entry of resolvedLocales) {
    locales[entry.language] = {
      descriptionPath: entry.descriptionPath,
      descriptionText: entry.descriptionText,
      screenshots: entry.screenshots,
      promoVideoUrl: entry.promoVideoUrl,
    };
    resourceHashes[entry.descriptionPath] = entry.descriptionHash;
    entry.screenshots.forEach((file, index) => {
      resourceHashes[file] = entry.screenshotHashes[index]!;
    });
  }
  resourceHashes[iconPath] = iconHash;
  if (smallPromoPath && smallPromoHash) resourceHashes[smallPromoPath] = smallPromoHash;
  if (marqueePromoPath && marqueePromoHash) resourceHashes[marqueePromoPath] = marqueePromoHash;
  globalScreenshots.forEach((file, index) => {
    resourceHashes[file] = globalScreenshotHashes[index]!;
  });

  const release: ResolvedRelease = {
    schema: 'dashbye/release/v1',
    path,
    listing: {
      defaultLanguage: text(listingRaw.defaultLanguage, 'listing.defaultLanguage'),
      category: text(listingRaw.category, 'listing.category'),
      locales,
      assets: {
        icon: iconPath,
        smallPromo: smallPromoPath,
        marqueePromo: marqueePromoPath,
      },
      globalScreenshots,
      globalPromoVideoUrl: nullableText(listingRaw.globalPromoVideoUrl, 'listing.globalPromoVideoUrl'),
      officialUrl: nullableText(listingRaw.officialUrl, 'listing.officialUrl'),
      homepageUrl: nullableText(listingRaw.homepageUrl, 'listing.homepageUrl'),
      supportUrl: nullableText(listingRaw.supportUrl, 'listing.supportUrl'),
      matureContent: boolean(listingRaw.matureContent, 'listing.matureContent'),
    },
    privacy: parsePrivacy(raw.privacy),
    resourceHashes,
    hash: '',
  };
  release.hash = objectHash({
    listing: listingRaw,
    privacy: release.privacy,
    resourceHashes: Object.fromEntries(Object.entries(resourceHashes)
      .map(([file, hash]) => [relative(resources, file), hash] as const)
      .sort(([left], [right]) => left.localeCompare(right))),
  });
  return release;
}

export async function loadWorkspace(configPath: string, overrides: WorkspaceOverrides = {}): Promise<LoadedWorkspace> {
  const loaded = await loadProjectConfig(configPath);
  const project = overrides.project ? resolve(overrides.project) : loaded.project;
  const config = {
    ...loaded,
    project,
    artifact: overrides.artifact ? pathFrom(process.cwd(), overrides.artifact) : loaded.artifact,
    resources: overrides.resources ? pathFrom(process.cwd(), overrides.resources) : loaded.resources,
    target: {
      itemId: overrides.itemId ? assertItemId(overrides.itemId) : loaded.target.itemId,
      language: overrides.language ?? loaded.target.language,
      endpoint: overrides.endpoint ? normalizeLoopbackEndpoint(overrides.endpoint) : loaded.target.endpoint,
    },
  };
  const [artifact, release] = await Promise.all([loadArtifact(config.artifact), loadRelease(config.resources)]);
  return { configPath: resolve(configPath), config, artifact, release };
}

export function validateWorkspace(workspace: LoadedWorkspace): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const manifest = workspace.artifact.manifest;
  const privacy = workspace.release.privacy;
  if (!isDashboardReadableVersion(manifest.version)) {
    // Padding helps a short numeric version; for any other shape it would suggest a
    // pre-release or a downgrade.
    const parts = manifest.version.split('.');
    const padded = parts.length < 3 && parts.every(part => /^\d+$/.test(part)) ? [...parts, '0', '0'].slice(0, 3).join('.') : null;
    issues.push({
      severity: 'error',
      code: 'unreadable_chrome_version',
      message: `version ${manifest.version} must be x.y.z or x.y.z.w for DashBye to read the Chrome Web Store draft version back${padded ? ` (for example ${padded}, if it is newer than the published version)` : ''}`,
    });
  }
  const permissions = [...new Set([...manifest.permissions, ...manifest.optionalPermissions])].sort();
  for (const permission of permissions) {
    if (!privacy.permissionJustifications[permission]) {
      issues.push({ severity: 'error', code: 'missing_permission_justification', message: `missing justification for permission ${permission}` });
    }
  }
  for (const permission of Object.keys(privacy.permissionJustifications).sort()) {
    if (!permissions.includes(permission)) {
      issues.push({ severity: 'error', code: 'stale_permission_justification', message: `stale justification for removed permission ${permission}` });
    }
  }
  const hasHostAccess = manifest.hostPermissions.length > 0
    || manifest.optionalHostPermissions.length > 0
    || manifest.contentScriptMatches.length > 0;
  if (hasHostAccess && !privacy.hostPermissionJustification) {
    issues.push({ severity: 'error', code: 'missing_host_justification', message: 'host access requires a justification' });
  }
  if (!hasHostAccess && privacy.hostPermissionJustification) {
    issues.push({ severity: 'error', code: 'stale_host_justification', message: 'host justification exists but the artifact has no host access' });
  }
  if (privacy.remoteCode.uses && !privacy.remoteCode.justification) {
    issues.push({ severity: 'error', code: 'missing_remote_code_justification', message: 'remote code use requires a justification' });
  }
  if (!privacy.remoteCode.uses && privacy.remoteCode.justification) {
    issues.push({ severity: 'error', code: 'stale_remote_code_justification', message: 'remote code justification exists while remote code is disabled' });
  }
  for (const category of privacy.collectedData) {
    if (!isCollectedDataCategory(category)) {
      issues.push({
        severity: 'error',
        code: 'unknown_collected_data_category',
        message: `unknown privacy.collectedData category ${category}; did you mean ${closestCollectedDataCategory(category)}?`,
      });
    }
  }
  for (const [key, value] of Object.entries(privacy.certifications)) {
    if (!value) issues.push({ severity: 'error', code: 'uncertified_data_use', message: `data-use certification is not affirmed: ${key}` });
  }
  if (!workspace.release.listing.locales[workspace.config.target.language]) {
    issues.push({ severity: 'error', code: 'missing_target_locale', message: 'target language is not defined in release listing locales' });
  }
  if (workspace.release.listing.defaultLanguage !== workspace.config.target.language) {
    issues.push({ severity: 'warning', code: 'target_not_default_language', message: 'configured target language differs from listing default language' });
  }
  return issues;
}

export function publicWorkspaceSummary(workspace: LoadedWorkspace, issues: ValidationIssue[]) {
  return {
    schema: workspace.config.schema,
    artifact: {
      kind: workspace.artifact.kind,
      version: workspace.artifact.manifest.version,
      sha256: workspace.artifact.sha256,
      permissions: workspace.artifact.manifest.permissions,
      optionalPermissions: workspace.artifact.manifest.optionalPermissions,
      hostPermissions: workspace.artifact.manifest.hostPermissions,
      optionalHostPermissions: workspace.artifact.manifest.optionalHostPermissions,
      contentScriptMatches: workspace.artifact.manifest.contentScriptMatches,
    },
    release: {
      hash: workspace.release.hash,
      locales: Object.keys(workspace.release.listing.locales),
      category: workspace.release.listing.category,
      assets: {
        localizedScreenshots: Object.fromEntries(Object.entries(workspace.release.listing.locales).map(([language, locale]) => [language, locale.screenshots.length])),
        globalScreenshots: workspace.release.listing.globalScreenshots.length,
        icon: true,
        smallPromo: Boolean(workspace.release.listing.assets.smallPromo),
        marqueePromo: Boolean(workspace.release.listing.assets.marqueePromo),
      },
      privacy: {
        permissionJustifications: Object.keys(workspace.release.privacy.permissionJustifications).sort(),
        hostPermissionJustification: Boolean(workspace.release.privacy.hostPermissionJustification),
        remoteCode: workspace.release.privacy.remoteCode.uses,
        collectedData: workspace.release.privacy.collectedData,
        policyUrlConfigured: Boolean(workspace.release.privacy.policyUrl),
      },
    },
    issues,
    valid: !issues.some(issue => issue.severity === 'error'),
  };
}
