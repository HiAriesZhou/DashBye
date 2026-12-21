import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { parseEdgeUploadRecord, planEdge, uploadEdgeDraft, verifyEdge, type EdgeUploadRecord } from '../src/stores/edge/index.js';
import { EdgeClient } from '../src/stores/edge/api.js';

const productId = '11111111-1111-4111-8111-111111111111';

async function edgeZip(version = '1.2.0') {
  const dir = await mkdtemp(join(tmpdir(), 'dashbye-edge-'));
  await mkdir(join(dir, 'dist'));
  const path = join(dir, 'dist/x-edge.zip');
  await writeFile(path, zipSync({ 'manifest.json': strToU8(JSON.stringify({ manifest_version: 3, name: 'X', version, description: 'X' })) }));
  return { dir, target: { artifact: path, productId, language: 'English' } };
}

test('plans an Edge draft package upload without values', async () => {
  const { target } = await edgeZip();
  const plan = await planEdge(target, true);
  assert.equal(plan.schema, 'dashbye/edge-plan/v1');
  assert.deepEqual(plan.operations, [{ area: 'package', action: 'upload', field: 'draftPackage', after: '1.2.0' }]);
  assert.deepEqual(plan.blocking, []);
  assert.doesNotMatch(JSON.stringify(plan), new RegExp(productId));
  assert.match(plan.approvalHash, /^[0-9a-f]{64}$/);
});

test('blocks without Edge API credentials or with a build directory', async () => {
  const { dir, target } = await edgeZip();
  assert.match((await planEdge(target, false)).blocking.join(), /Edge API credentials/);
  await mkdir(join(dir, 'build'));
  await writeFile(join(dir, 'build/manifest.json'), JSON.stringify({ manifest_version: 3, name: 'X', version: '1.2.0', description: 'X' }));
  assert.match((await planEdge({ ...target, artifact: join(dir, 'build') }, true)).blocking.join(), /ZIP/);
});

test('refuses a stale plan before any upload', async () => {
  const { target } = await edgeZip();
  const plan = await planEdge(target, true);
  await writeFile(target.artifact, zipSync({ 'manifest.json': strToU8(JSON.stringify({ manifest_version: 3, name: 'X', version: '1.2.1', description: 'X' })) }));
  await assert.rejects(verifyEdge(target, true, plan), /plan is stale/);
});

test('uploads the approved bytes to the draft and reports the operation outcome', async () => {
  const { target } = await edgeZip();
  const plan = await planEdge(target, true);
  const seen: Array<[string, number]> = [];
  const ok = { uploadDraftPackage: async (id: string, bytes: Uint8Array) => { seen.push([id, bytes.length]); return { status: 'Succeeded' as const, errorCode: null }; } };
  assert.deepEqual(await uploadEdgeDraft(target, ok, plan, { onRecord: async () => {} }), { result: 'draft_uploaded', version: '1.2.0' });
  assert.equal(seen[0]![0], productId);
  const failed = { uploadDraftPackage: async () => ({ status: 'Failed' as const, errorCode: 'InvalidPackage' }) };
  assert.deepEqual(await uploadEdgeDraft(target, failed, plan, { onRecord: async () => {} }), { result: 'upload_failed', errorCode: 'InvalidPackage' });
});

test('refuses a package replaced after approval', async () => {
  const { target } = await edgeZip();
  const plan = await planEdge(target, true);
  await writeFile(target.artifact, new Uint8Array([1, 2, 3]));
  let uploaded = false;
  await assert.rejects(uploadEdgeDraft(target, { uploadDraftPackage: async () => { uploaded = true; return { status: 'Succeeded', errorCode: null }; } }, plan, { onRecord: async () => {} }), /changed after approval/);
  assert.equal(uploaded, false);
});

test('a package already uploaded to the draft is not uploaded again until it changes', async () => {
  const { target } = await edgeZip();
  const first = await planEdge(target, true);
  const uploaded = { productIdHash: first.productIdHash, artifactSha256: first.artifactSha256 };
  const again = await planEdge(target, true, uploaded);
  assert.deepEqual(again.operations, []);
  assert.notEqual(again.approvalHash, first.approvalHash);
  assert.deepEqual((await planEdge(target, true, { ...uploaded, artifactSha256: 'other' })).operations.length, 1);
  assert.deepEqual((await planEdge(target, true, { ...uploaded, productIdHash: 'other' })).operations.length, 1);
});

// Keep these probes on the existing entry point so they fail on the old code's
// behavior, rather than failing to compile because a recovery helper is absent.
const recoverUpload = uploadEdgeDraft as (...args: any[]) => ReturnType<typeof uploadEdgeDraft>;

test('an accepted upload survives a polling timeout and the next run only reads its status', async () => {
  const { target } = await edgeZip();
  const plan = await planEdge(target, true);
  let record: any = null;
  const methods: string[] = [];
  let complete = false;
  const impl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    methods.push(method);
    if (method === 'POST') {
      assert.equal(record?.state, 'unknown', 'save upload intent before sending');
      return new Response(null, { status: 202, headers: { Location: 'op-pending' } });
    }
    assert.equal(record?.state, 'pending', 'save the operation before polling');
    return Response.json({ status: complete ? 'Succeeded' : 'InProgress' });
  }) as typeof fetch;
  const api = new EdgeClient({ clientId: 'synthetic-client', apiKey: 'synthetic-key' }, impl);
  const client = {
    uploadDraftPackage: (id: string, bytes: Uint8Array, options: object = {}) => api.uploadDraftPackage(id, bytes, { ...options, sleep: async () => {}, polls: 1 }),
    pollDraftPackage: (id: string, operation: string) => (api as any).pollDraftPackage(id, operation, { sleep: async () => {}, polls: 1 }),
  };
  const onRecord = async (value: unknown) => { record = value; };
  await assert.rejects(recoverUpload(target, client, plan, { record, onRecord }), /did not finish processing/);
  assert.equal(record.state, 'pending');
  assert.equal(record.operationId, 'op-pending');
  complete = true;
  const resumed = await planEdge(target, true, record);
  assert.notEqual(resumed.approvalHash, plan.approvalHash);
  await assert.rejects(verifyEdge(target, true, plan, record), /plan is stale/);
  assert.deepEqual(await recoverUpload(target, client, resumed, { record, onRecord }), { result: 'draft_uploaded', version: '1.2.0' });
  assert.equal(record.state, 'uploaded');
  assert.deepEqual(methods, ['POST', 'GET', 'GET']);
});

test('an upload with an unknown outcome is blocked instead of sent again', async () => {
  const { target } = await edgeZip();
  const plan = await planEdge(target, true);
  const record = { productIdHash: plan.productIdHash, artifactSha256: plan.artifactSha256, state: 'unknown' as const };
  assert.match((await planEdge(target, true, record)).blocking.join(), /outcome is unknown/);
  let sent = false;
  await assert.rejects(recoverUpload(target, { uploadDraftPackage: async () => { sent = true; return { status: 'Succeeded', errorCode: null }; } }, plan,
    { record, onRecord: async () => {} }), /outcome is unknown/);
  assert.equal(sent, false);
});

test('a pending operation for different package bytes cannot be overwritten', async () => {
  const { target } = await edgeZip();
  const first = await planEdge(target, true);
  const pending = { productIdHash: first.productIdHash, artifactSha256: 'other', state: 'pending' as const, operationId: 'op-earlier' };
  assert.match((await planEdge(target, true, pending)).blocking.join(), /pending/);
  let sent = false;
  await assert.rejects(recoverUpload(target, { uploadDraftPackage: async () => { sent = true; return { status: 'Succeeded', errorCode: null }; } }, first,
    { record: pending, onRecord: async () => {} }), /pending/);
  assert.equal(sent, false);
});

test('missing acceptance information keeps an unknown record and blocks the next upload', async () => {
  const { target } = await edgeZip();
  const plan = await planEdge(target, true);
  let record: EdgeUploadRecord | null = null;
  const methods: string[] = [];
  const impl = (async (_input: string | URL | Request, init?: RequestInit) => {
    methods.push(init?.method ?? 'GET');
    return new Response(null, { status: 202 });
  }) as typeof fetch;
  const client = new EdgeClient({ clientId: 'synthetic-client', apiKey: 'synthetic-key' }, impl);
  const onRecord = async (value: EdgeUploadRecord) => { record = value; };
  await assert.rejects(uploadEdgeDraft(target, client, plan, { record, onRecord }), /did not return an operation/);
  assert.equal((record as EdgeUploadRecord | null)?.state, 'unknown');
  await assert.rejects(uploadEdgeDraft(target, client, plan, { record, onRecord }), /outcome is unknown/);
  assert.deepEqual(methods, ['POST']);
});

test('a failed upload cannot be retried until a fresh plan binds the failed outcome', async () => {
  const { target } = await edgeZip();
  const first = await planEdge(target, true);
  let record: EdgeUploadRecord | null = null;
  let uploads = 0;
  const client = { uploadDraftPackage: async () => { uploads += 1; return { status: 'Failed' as const, errorCode: 'InvalidPackage' }; } };
  const onRecord = async (value: EdgeUploadRecord) => { record = value; };
  assert.deepEqual(await uploadEdgeDraft(target, client, first, { record, onRecord }), { result: 'upload_failed', errorCode: 'InvalidPackage' });
  assert.equal((record as EdgeUploadRecord | null)?.state, 'failed');
  await assert.rejects(uploadEdgeDraft(target, client, first, { record, onRecord }), /plan is stale/);
  assert.equal(uploads, 1);
  const approvedAgain = await planEdge(target, true, record);
  await uploadEdgeDraft(target, client, approvedAgain, { record, onRecord });
  assert.equal(uploads, 2);
});

test('a record write failure stops before any new request', async () => {
  const { target } = await edgeZip();
  const plan = await planEdge(target, true);
  let uploads = 0;
  const client = { uploadDraftPackage: async () => { uploads += 1; return { status: 'Succeeded' as const, errorCode: null }; } };
  await assert.rejects(uploadEdgeDraft(target, client, plan, {
    onRecord: async () => { throw new Error('cannot save upload intent'); },
  }), /cannot save upload intent/);
  assert.equal(uploads, 0);
});

test('reads legacy uploaded records and rejects corrupt or unsafe recovery records', () => {
  const binding = { productIdHash: 'a'.repeat(64), artifactSha256: 'b'.repeat(64) };
  assert.equal(parseEdgeUploadRecord(null), null);
  assert.deepEqual(parseEdgeUploadRecord(binding), { ...binding, state: 'uploaded' });
  assert.deepEqual(parseEdgeUploadRecord({ ...binding, state: 'pending', operationId: 'op-1' }), { ...binding, state: 'pending', operationId: 'op-1' });
  for (const invalid of [{}, { ...binding, state: 'pending' }, { ...binding, state: 'pending', operationId: '../other' }, { ...binding, state: 'ignored' }]) {
    assert.throws(() => parseEdgeUploadRecord(invalid), /invalid Edge upload record/);
  }
});
