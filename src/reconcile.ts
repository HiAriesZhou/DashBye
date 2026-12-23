import { objectHash, sha256 } from './hash.js';
import { detailHashFile, visualHashFile, visuallyEqual } from './image-fingerprint.js';
import { editLockReasons, type EditLock } from './edit-lock.js';
import type { LoadedWorkspace } from './workspace.js';

export type PrivacyState = {
  singlePurposeHash: string;
  permissionJustificationHashes: Record<string, string>;
  hostPermissionJustificationHash: string | null;
  remoteCode: { uses: boolean; justificationHash: string | null };
  collectedData: string[];
  certifications: {
    noSaleOrTransfer: boolean;
    relatedToSinglePurpose: boolean;
    noCreditworthinessUse: boolean;
  };
  policyUrlHash: string;
};

export type ListingState = {
  language: string;
  descriptionHash: string;
  category: string;
  promoVideoUrlHash: string | null;
  iconVisualHash: string | null;
  screenshotVisualHashes: string[];
  smallPromoVisualHash: string | null;
  marqueePromoVisualHash: string | null;
  officialUrlHash: string | null;
  homepageUrlHash: string | null;
  supportUrlHash: string | null;
  matureContent: boolean;
};

export type DashboardState = {
  itemId: string;
  packageVersion: string | null;
  listing: ListingState;
  privacy: PrivacyState;
  editLock: EditLock;
};

export type DesiredState = Omit<DashboardState, 'editLock'> & {
  artifactPath: string;
  listingFiles: {
    icon: string;
    screenshots: string[];
    smallPromo: string | null;
    marqueePromo: string | null;
  };
  listingValues: {
    description: string;
    promoVideoUrl: string | null;
    officialUrl: string | null;
    homepageUrl: string | null;
    supportUrl: string | null;
  };
  privacyValues: LoadedWorkspace['release']['privacy'];
};

export type ReconcileOperation = {
  area: 'package' | 'listing' | 'privacy';
  action: 'upload' | 'update' | 'replace' | 'remove' | 'reorder';
  field: string;
  before: string | number | boolean | null;
  after: string | number | boolean | null;
  destructive: boolean;
  ownerApprovalRequired: boolean;
};

export type ReconciliationPlan = {
  schema: 'dashbye/plan/v2';
  itemIdHash: string;
  artifactSha256: string;
  releaseHash: string;
  remoteHash: string;
  operations: ReconcileOperation[];
  // Reasons the draft cannot be written now (for example, the item is in review).
  // Absent when the draft is editable, so plans saved by 0.3 keep their hash.
  blocking?: string[];
  approvalHash: string;
};

export function chromeApprovalHash(plan: Omit<ReconciliationPlan, 'approvalHash'>): string {
  const { schema, itemIdHash, artifactSha256, releaseHash, remoteHash, operations, blocking } = plan;
  return objectHash({ schema, itemIdHash, artifactSha256, releaseHash, remoteHash, operations, ...(blocking?.length ? { blocking } : {}) });
}

const hashNullable = (value: string | null) => value === null ? null : sha256(value);

export async function createDesiredState(workspace: LoadedWorkspace): Promise<DesiredState> {
  const locale = workspace.release.listing.locales[workspace.config.target.language];
  if (!locale) throw new Error('target language is absent from release locales');
  const privacy = workspace.release.privacy;
  const screenshots = locale.screenshots.length ? locale.screenshots : workspace.release.listing.globalScreenshots;
  const [iconVisualHash, screenshotVisualHashes, smallPromoVisualHash, marqueePromoVisualHash] = await Promise.all([
    visualHashFile(workspace.release.listing.assets.icon),
    Promise.all(screenshots.map(detailHashFile)),
    workspace.release.listing.assets.smallPromo ? visualHashFile(workspace.release.listing.assets.smallPromo) : Promise.resolve(null),
    workspace.release.listing.assets.marqueePromo ? visualHashFile(workspace.release.listing.assets.marqueePromo) : Promise.resolve(null),
  ]);
  return {
    itemId: workspace.config.target.itemId,
    packageVersion: workspace.artifact.manifest.version,
    artifactPath: workspace.artifact.path,
    listing: {
      language: workspace.config.target.language,
      descriptionHash: sha256(locale.descriptionText),
      category: workspace.release.listing.category,
      promoVideoUrlHash: hashNullable(locale.promoVideoUrl ?? workspace.release.listing.globalPromoVideoUrl),
      iconVisualHash,
      screenshotVisualHashes,
      smallPromoVisualHash,
      marqueePromoVisualHash,
      officialUrlHash: hashNullable(workspace.release.listing.officialUrl),
      homepageUrlHash: hashNullable(workspace.release.listing.homepageUrl),
      supportUrlHash: hashNullable(workspace.release.listing.supportUrl),
      matureContent: workspace.release.listing.matureContent,
    },
    listingFiles: {
      icon: workspace.release.listing.assets.icon,
      screenshots,
      smallPromo: workspace.release.listing.assets.smallPromo,
      marqueePromo: workspace.release.listing.assets.marqueePromo,
    },
    listingValues: {
      description: locale.descriptionText,
      promoVideoUrl: locale.promoVideoUrl ?? workspace.release.listing.globalPromoVideoUrl,
      officialUrl: workspace.release.listing.officialUrl,
      homepageUrl: workspace.release.listing.homepageUrl,
      supportUrl: workspace.release.listing.supportUrl,
    },
    privacy: {
      singlePurposeHash: sha256(privacy.singlePurpose),
      permissionJustificationHashes: Object.fromEntries(Object.entries(privacy.permissionJustifications).map(([key, value]) => [key, sha256(value)])),
      hostPermissionJustificationHash: hashNullable(privacy.hostPermissionJustification),
      remoteCode: { uses: privacy.remoteCode.uses, justificationHash: hashNullable(privacy.remoteCode.justification) },
      collectedData: [...privacy.collectedData].sort(),
      certifications: privacy.certifications,
      policyUrlHash: sha256(privacy.policyUrl),
    },
    privacyValues: privacy,
  };
}

function scalarField(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.length;
  return objectHash(value);
}

function fieldOperation(area: ReconcileOperation['area'], field: string, before: unknown, after: unknown, privacy = false): ReconcileOperation | null {
  if (objectHash(before) === objectHash(after)) return null;
  return {
    area,
    action: after === null || (Array.isArray(after) && after.length === 0) ? 'remove' : 'update',
    field,
    before: scalarField(before),
    after: scalarField(after),
    destructive: after === null || (Array.isArray(after) && after.length === 0),
    ownerApprovalRequired: privacy,
  };
}

function assetOperation(field: string, before: string | null, after: string | null): ReconcileOperation | null {
  if (visuallyEqual(before, after)) return null;
  const action = after === null ? 'remove' : before === null ? 'update' : 'replace';
  return { area: 'listing', action, field, before: before ? 'present' : null, after: after ? 'configured' : null, destructive: before !== null, ownerApprovalRequired: before !== null };
}

export function createReconciliationPlan(workspace: LoadedWorkspace, desired: DesiredState, current: DashboardState): ReconciliationPlan {
  if (current.itemId !== desired.itemId) throw new Error('Dashboard item does not match configured target');
  const operations: ReconcileOperation[] = [];
  if (current.packageVersion !== desired.packageVersion) {
    operations.push({ area: 'package', action: 'upload', field: 'packageVersion', before: current.packageVersion, after: desired.packageVersion, destructive: false, ownerApprovalRequired: true });
  }
  const listingFields: Array<[keyof ListingState, string]> = [
    ['descriptionHash', 'description'], ['category', 'category'], ['promoVideoUrlHash', 'promoVideoUrl'],
    ['officialUrlHash', 'officialUrl'], ['homepageUrlHash', 'homepageUrl'], ['supportUrlHash', 'supportUrl'],
    ['matureContent', 'matureContent'],
  ];
  for (const [key, field] of listingFields) {
    const operation = fieldOperation('listing', field, current.listing[key], desired.listing[key]);
    if (operation) operations.push(operation);
  }
  for (const [field, before, after] of [
    ['icon', current.listing.iconVisualHash, desired.listing.iconVisualHash],
    ['smallPromo', current.listing.smallPromoVisualHash, desired.listing.smallPromoVisualHash],
    ['marqueePromo', current.listing.marqueePromoVisualHash, desired.listing.marqueePromoVisualHash],
  ] as const) {
    const operation = assetOperation(field, before, after);
    if (operation) operations.push(operation);
  }
  const screenshotEqual = current.listing.screenshotVisualHashes.length === desired.listing.screenshotVisualHashes.length
    && current.listing.screenshotVisualHashes.every((hash, index) => visuallyEqual(hash, desired.listing.screenshotVisualHashes[index] ?? null));
  if (!screenshotEqual) {
    operations.push({ area: 'listing', action: 'replace', field: 'screenshots', before: current.listing.screenshotVisualHashes.length, after: desired.listing.screenshotVisualHashes.length, destructive: current.listing.screenshotVisualHashes.length > 0, ownerApprovalRequired: current.listing.screenshotVisualHashes.length > 0 });
  }
  const privacyFields: Array<[unknown, unknown, string]> = [
    [current.privacy.singlePurposeHash, desired.privacy.singlePurposeHash, 'singlePurpose'],
    [current.privacy.permissionJustificationHashes, desired.privacy.permissionJustificationHashes, 'permissionJustifications'],
    [current.privacy.hostPermissionJustificationHash, desired.privacy.hostPermissionJustificationHash, 'hostPermissionJustification'],
    [current.privacy.remoteCode, desired.privacy.remoteCode, 'remoteCode'],
    [current.privacy.collectedData, desired.privacy.collectedData, 'collectedData'],
    [current.privacy.certifications, desired.privacy.certifications, 'certifications'],
    [current.privacy.policyUrlHash, desired.privacy.policyUrlHash, 'policyUrl'],
  ];
  for (const [before, after, field] of privacyFields) {
    const operation = fieldOperation('privacy', field, before, after, true);
    if (operation) operations.push(operation);
  }
  const base = {
    schema: 'dashbye/plan/v2' as const,
    itemIdHash: sha256(workspace.config.target.itemId),
    artifactSha256: workspace.artifact.sha256,
    releaseHash: workspace.release.hash,
    remoteHash: objectHash(current),
    operations,
  };
  const blocking = editLockReasons(current.editLock);
  if (blocking.length) {
    const blocked = { ...base, blocking };
    return { ...blocked, approvalHash: chromeApprovalHash(blocked) };
  }
  return { ...base, approvalHash: chromeApprovalHash(base) };
}

export function publicDashboardState(state: DashboardState) {
  const publicFingerprint = (value: string | null) => value === null ? null : sha256(value);
  return {
    ...state,
    itemId: undefined,
    listing: {
      ...state.listing,
      iconVisualHash: publicFingerprint(state.listing.iconVisualHash),
      screenshotVisualHashes: state.listing.screenshotVisualHashes.map(value => publicFingerprint(value)!),
      smallPromoVisualHash: publicFingerprint(state.listing.smallPromoVisualHash),
      marqueePromoVisualHash: publicFingerprint(state.listing.marqueePromoVisualHash),
    },
    itemIdMatched: true,
  };
}

// After an unconfirmed save, the remaining work may be retried only when every
// remaining operation writes exactly what the person approved.
export function remainingWithinApproved(approved: ReconcileOperation[], remaining: ReconcileOperation[]): boolean {
  const key = (operation: ReconcileOperation) => `${operation.area}|${operation.action}|${operation.field}|${JSON.stringify(operation.after)}`;
  const allowed = new Set(approved.map(key));
  return remaining.every(operation => allowed.has(key(operation)));
}
