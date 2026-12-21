import { readFile } from 'node:fs/promises';
import { loadArtifact } from '../../artifact.js';
import { objectHash, sha256 } from '../../hash.js';
import type { EdgeTarget } from '../../project.js';
import type { EdgeClient } from './api.js';

// The Edge Add-ons API exposes no read of the current draft, so the plan binds the
// local package and the operation; the read-back is the upload operation's outcome.
// Store-listing fields live only in Partner Center and are not changed here.
export type EdgePlan = {
  schema: 'dashbye/edge-plan/v1';
  productIdHash: string;
  artifactSha256: string;
  version: string;
  operations: Array<{ area: 'package'; action: 'upload'; field: 'draftPackage'; after: string }>;
  blocking: string[];
  // Bind recovery state without exposing the API's operation identifier.
  recovery?: { state: 'pending' | 'unknown' | 'failed'; recordHash: string };
  approvalHash: string;
};

export function edgeApprovalHash(plan: Omit<EdgePlan, 'approvalHash'> & { approvalHash?: string }): string {
  const { approvalHash: _bound, ...rest } = plan;
  return objectHash(rest);
}

// The last package uploaded by DashBye, kept in the project state directory. The API
// cannot read the draft, so this is how a re-run avoids uploading the same package
// again (Edge refuses an upload while a submission is in review).
type EdgeBinding = { productIdHash: string; artifactSha256: string };
export type EdgeUploadRecord = EdgeBinding & (
  | { state?: 'uploaded' }
  | { state: 'pending'; operationId: string }
  | { state: 'unknown' | 'failed' }
);

export function parseEdgeUploadRecord(value: unknown): EdgeUploadRecord | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid Edge upload record; inspect the saved state before retrying');
  const entry = value as Record<string, unknown>;
  if (!['productIdHash', 'artifactSha256'].every(key => typeof entry[key] === 'string' && /^[a-f0-9]{64}$/.test(entry[key] as string))
    || ![undefined, 'uploaded', 'pending', 'unknown', 'failed'].includes(entry.state as string | undefined)
    || (entry.state === 'pending' && (typeof entry.operationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(entry.operationId)))) {
    throw new Error('invalid Edge upload record; inspect the saved state before retrying');
  }
  const binding = { productIdHash: entry.productIdHash as string, artifactSha256: entry.artifactSha256 as string };
  if (entry.state === 'pending') return { ...binding, state: 'pending', operationId: entry.operationId as string };
  if (entry.state === 'unknown' || entry.state === 'failed') return { ...binding, state: entry.state };
  return { ...binding, state: 'uploaded' };
}

const sameBinding = (left: EdgeBinding, right: EdgeBinding) => left.productIdHash === right.productIdHash && left.artifactSha256 === right.artifactSha256;
const stateOf = (record: EdgeUploadRecord) => record.state ?? 'uploaded';

function recoveryBlock(record: EdgeUploadRecord | null, binding: EdgeBinding): string | null {
  if (record?.state === 'unknown') return 'the previous Edge upload outcome is unknown; inspect Partner Center and resolve the saved upload state before retrying';
  if (record?.state === 'pending' && !sameBinding(record, binding)) return 'an earlier Edge upload is still pending for another package or product; resume it before uploading a different package';
  return null;
}

export async function planEdge(target: EdgeTarget, hasCredentials: boolean, lastUpload: EdgeUploadRecord | null = null): Promise<EdgePlan> {
  const artifact = await loadArtifact(target.artifact);
  const productIdHash = sha256(target.productId);
  const binding = { productIdHash, artifactSha256: artifact.sha256 };
  const uploaded = lastUpload !== null && stateOf(lastUpload) === 'uploaded' && sameBinding(lastUpload, binding);
  const blocking: string[] = [];
  if (!hasCredentials) blocking.push('Edge API credentials are required; set DASHBYE_EDGE_CLIENT_ID and DASHBYE_EDGE_API_KEY or add "edge" to credentials.json');
  if (artifact.kind !== 'zip') blocking.push('the Edge package must be a ZIP file to upload');
  const blockedRecovery = recoveryBlock(lastUpload, binding);
  if (blockedRecovery) blocking.push(blockedRecovery);
  const base = {
    schema: 'dashbye/edge-plan/v1' as const,
    productIdHash,
    artifactSha256: artifact.sha256,
    version: artifact.manifest.version,
    operations: uploaded ? [] : [{ area: 'package' as const, action: 'upload' as const, field: 'draftPackage' as const, after: artifact.manifest.version }],
    blocking,
    ...(lastUpload && lastUpload.state && lastUpload.state !== 'uploaded'
      ? { recovery: { state: lastUpload.state, recordHash: objectHash(lastUpload) } } : {}),
  };
  return { ...base, approvalHash: edgeApprovalHash(base) };
}

export async function verifyEdge(target: EdgeTarget, hasCredentials: boolean, approved: EdgePlan, lastUpload: EdgeUploadRecord | null = null): Promise<EdgePlan> {
  const fresh = await planEdge(target, hasCredentials, lastUpload);
  if (fresh.approvalHash !== approved.approvalHash) throw new Error('plan is stale because the Edge package or product changed; run dashbye plan again');
  if (fresh.blocking.length) throw new Error(`Edge: ${fresh.blocking.join('; ')}`);
  return fresh;
}

type EdgeRecovery = {
  record?: EdgeUploadRecord | null;
  onRecord: (record: EdgeUploadRecord) => Promise<void>;
};

export async function uploadEdgeDraft(target: EdgeTarget,
  client: Pick<EdgeClient, 'uploadDraftPackage'> & Partial<Pick<EdgeClient, 'pollDraftPackage'>>,
  plan: EdgePlan, recovery: EdgeRecovery) {
  const record = recovery.record ?? null;
  const binding = { productIdHash: sha256(target.productId), artifactSha256: plan.artifactSha256 };
  const blocked = recoveryBlock(record, binding);
  if (blocked) throw new Error(`Edge: ${blocked}`);
  if (plan.productIdHash !== binding.productIdHash) throw new Error('Edge product changed after approval; run dashbye plan again');
  const bytes = new Uint8Array(await readFile(target.artifact));
  if (sha256(bytes) !== plan.artifactSha256) throw new Error('Edge package changed after approval; run dashbye plan again');
  const fresh = await planEdge(target, true, record);
  if (fresh.approvalHash !== plan.approvalHash) throw new Error('plan is stale because the Edge package or upload state changed; run dashbye plan again');
  if (fresh.blocking.length) throw new Error(`Edge: ${fresh.blocking.join('; ')}`);
  const save = recovery.onRecord;
  let outcome;
  if (record?.state === 'pending') {
    if (!client.pollDraftPackage) throw new Error('Edge upload status cannot be resumed; nothing was uploaded');
    outcome = await client.pollDraftPackage(target.productId, record.operationId);
  } else {
    // Persist intent before the request: a lost response must never authorize a
    // second POST merely because the next process has no operation identifier.
    await save({ ...binding, state: 'unknown' });
    outcome = await client.uploadDraftPackage(target.productId, bytes, {
      onAccepted: async operationId => { await save({ ...binding, state: 'pending', operationId }); },
    });
  }
  await save({ ...binding, state: outcome.status === 'Succeeded' ? 'uploaded' : 'failed' });
  return outcome.status === 'Succeeded'
    ? { result: 'draft_uploaded' as const, version: plan.version }
    : { result: 'upload_failed' as const, errorCode: outcome.errorCode };
}
