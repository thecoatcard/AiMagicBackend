import test from 'node:test';
import assert from 'node:assert/strict';
import { createMongoArtifactLedger } from './mongo-artifact-ledger.mjs';
import { TTL_MS, RETENTION_THRESHOLD_BYTES, OWNER_BUDGET_BYTES, OWNER_BUDGET_FILES } from './temporary-artifact-service.mjs';

// Models only the documented unique _id and conditional single-document write semantics.
// Each find snapshots its result before yielding, deliberately triggering stale reads.
class SyntheticCollection {
  documents = new Map();
  conflicts = 0;
  duplicateInserts = 0;
  alwaysConflict = false;

  async findOne({ _id }, options) {
    assert.equal(options.readPreference, 'primary');
    assert.deepEqual(options.readConcern, { level: 'majority' });
    const snapshot = structuredClone(this.documents.get(_id) ?? null);
    await new Promise(resolve => setImmediate(resolve));
    return snapshot;
  }
  async insertOne(value, options) {
    assert.deepEqual(options.writeConcern, { w: 'majority' });
    if (this.documents.has(value._id)) {
      this.duplicateInserts++;
      throw Object.assign(new Error('duplicate synthetic _id'), { code: 11000 });
    }
    this.documents.set(value._id, structuredClone(value));
  }
  async updateOne({ _id, revision }, { $set, $inc }, options) {
    assert.deepEqual(options.writeConcern, { w: 'majority' });
    const current = this.documents.get(_id);
    if (this.alwaysConflict || current?.revision !== revision) {
      this.conflicts++;
      return { matchedCount: 0 };
    }
    this.documents.set(_id, { _id, revision: current.revision + $inc.revision, rows: structuredClone($set.rows) });
    return { matchedCount: 1 };
  }
}

const alice = { ownerId: 'alice' }, bob = { ownerId: 'bob' };
const request = (byteLength = 24) => ({ filename: 'draft.md', byteLength });
function fixtures() {
  const collection = new SyntheticCollection();
  let at = 1_800_000_000_000;
  let uploadStopped = false;
  const ownership = { alice: ['home', 'other'], bob: ['bobs-home'] };
  const proofCalls = [];
  const independent = label => {
    let counter = 0;
    return createMongoArtifactLedger({
      collection, now: () => at, makeId: () => label + '-' + ++counter,
      isWorkspaceOwner: async (owner, workspace) => ownership[owner]?.includes(workspace) === true,
      proveUploadStopped: async input => { proofCalls.push(input); return uploadStopped; },
    });
  };
  return { a: independent('worker-a'), b: independent('worker-b'), collection, proofCalls,
    now: () => at, advance: ms => { at += ms; }, prove: () => { uploadStopped = true; } };
}

test('atomic shared owner caps hold across independent adapters and workspaces', async () => {
  const { a, b, collection } = fixtures();
  const writes = Array.from({ length: 14 }, (_, n) => {
    const adapter = n % 2 ? a : b;
    return adapter.reserve(alice, n % 2 ? 'home' : 'other', request());
  });
  const outcomes = await Promise.allSettled(writes);
  assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, OWNER_BUDGET_FILES);
  assert.ok(outcomes.filter(r => r.status === 'rejected').every(r => r.reason.status === 429));
  assert.ok(collection.conflicts > 0);
  assert.ok(collection.duplicateInserts > 0);
  assert.ok(collection.documents.get('alice').rows.every(x => x.state === 'pending'));
  assert.deepEqual(await a.list(alice, 'home'), []);
  assert.equal((await b.reserve(bob, 'bobs-home', request())).retention, 'temporary');
});

test('strict 5 MB cutover never writes, while aggregate bytes are atomically capped', async () => {
  const { a, b, collection } = fixtures();
  assert.deepEqual(await a.reserve(alice, 'home', request(RETENTION_THRESHOLD_BYTES)), { retention: 'download-only' });
  assert.equal(collection.documents.size, 0);
  const almost = RETENTION_THRESHOLD_BYTES - 1;
  for (let i = 0; i < 4; i++) await a.reserve(alice, 'home', request(almost));
  const attempts = await Promise.allSettled([
    a.reserve(alice, 'home', request(4)), b.reserve(alice, 'other', request(4)),
  ]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.status, 429);
  assert.equal(collection.documents.get('alice').rows.reduce((sum, row) => sum + row.byteLength, 0), OWNER_BUDGET_BYTES);
});

const receipt = r => ({ objectKey: r.internalUpload.objectKey, sha256: 'a'.repeat(64), versionId: 'v1', byteLength: r.artifact.byteLength });

test('server-facing scope and safe metadata hold; file bytes and write leases are not public metadata', async () => {
  const { a, b, collection, now } = fixtures();
  const r = await a.reserve(alice, 'home', { ...request(), bytes: Buffer.from('not persisted'), objectKey: '/never/use/this' });
  const id = r.artifact.id;
  assert.equal(r.artifact.expiresAt, now() + TTL_MS);
  assert.notEqual(r.internalUpload.objectKey, '/never/use/this');
  assert.doesNotMatch(JSON.stringify(collection.documents.get('alice')), /not persisted/);
  assert.equal(Object.hasOwn(collection.documents.get('alice').rows[0], 'bytes'), false);
  await assert.rejects(a.commitUpload(alice, 'other', id, r.internalUpload.writeToken, receipt(r)), {status: 404});
  await assert.rejects(a.commitUpload(alice, 'home', id, 'wrong-token'), {status: 404});
  for (const invalid of [undefined, {...receipt(r), objectKey: 'other'}, {...receipt(r), versionId: 'null'},
    {...receipt(r), sha256: 'wrong'}, {...receipt(r), byteLength: 1 + r.artifact.byteLength}]) {
    await assert.rejects(a.commitUpload(alice, 'home', id, r.internalUpload.writeToken, invalid), {status: 404});
  }
  assert.deepEqual(await a.commitUpload(alice, 'home', id, r.internalUpload.writeToken, receipt(r)), r.artifact);
  assert.deepEqual(await a.list(alice, 'home'), [r.artifact]);
  assert.deepEqual(await b.findDownload(alice, 'home', id), {
    artifact: r.artifact, internalObjectKey: r.internalUpload.objectKey, versionId: 'v1', sha256: 'a'.repeat(64),
  });
  await assert.rejects(a.commitUpload(alice, 'home', id, r.internalUpload.writeToken, { ...receipt(r), versionId: 'stale' }), {status: 404});
  for (const [actor, workspace] of [[alice, 'other'], [bob, 'home'], [bob, 'bobs-home'], [{...alice, isSupportSession:true}, 'home']]) {
    await assert.rejects(a.findDownload(actor, workspace, id), {status: 404});
    await assert.rejects(a.requestDelete(actor, workspace, id), {status: 404});
  }
  for (const filename of ['../draft.md','bad.html','CON.txt','bad.md\n','file']) {
    await assert.rejects(a.reserve(alice, 'home', {...request(),filename}), {status: 400});
  }
});

test('downloadability stops at exact expiry before any cleanup, with reservation held', async () => {
  const { a, b, collection, advance } = fixtures();
  const r = await a.reserve(alice, 'home', request());
  await a.commitUpload(alice, 'home', r.artifact.id, r.internalUpload.writeToken, receipt(r));
  advance(TTL_MS - 1);
  assert.ok(await a.findDownload(alice, 'home', r.artifact.id));
  advance(1);
  await assert.rejects(a.findDownload(alice, 'home', r.artifact.id), {status: 404});
  assert.deepEqual(await a.list(alice, 'home'), []);
  assert.equal(collection.documents.get('alice').rows[0].state, 'ready');
  assert.equal(await b.markExpired('alice', r.artifact.id), true);
  assert.equal(collection.documents.get('alice').rows[0].state, 'deleting');
});

test('abandoned write remains hidden, cannot commit, and retains quota even with fencing but no immutable identity', async () => {
  const { a, b, advance, now, prove, proofCalls, collection } = fixtures();
  const r = await a.reserve(alice, 'home', request());
  advance(r.internalUpload.leaseUntil - now());
  await assert.rejects(b.commitUpload(alice, 'home', r.artifact.id, r.internalUpload.writeToken, receipt(r)), {status: 404});
  assert.equal(await b.markExpired('alice', r.artifact.id), true);
  assert.equal(await a.confirmAbandonedUploadFenced('alice', r.artifact.id), false);
  assert.equal(await a.claimCleanup('alice', r.artifact.id), undefined);
  assert.equal(collection.documents.get('alice').rows.length, 1);
  prove();
  assert.equal(await a.confirmAbandonedUploadFenced('alice', r.artifact.id), true);
  assert.deepEqual(proofCalls.at(-1), {objectKey:r.internalUpload.objectKey, writeToken:r.internalUpload.writeToken});
  assert.equal(await b.claimCleanup('alice', r.artifact.id), undefined);
  assert.equal(await a.completeCleanup('alice', r.artifact.id, 'not-a-lease'), false);
  assert.equal(collection.documents.get('alice').rows.length, 1);
});

test('only one live cleanup lease can authorize release; stale tokens fail after takeover', async () => {
  const { a, b, collection, advance, now } = fixtures();
  const r = await a.reserve(alice, 'home', request());
  await b.commitUpload(alice, 'home', r.artifact.id, r.internalUpload.writeToken, receipt(r));
  await a.requestDelete(alice, 'home', r.artifact.id);
  await assert.rejects(b.findDownload(alice, 'home', r.artifact.id), {status: 404});
  const claims = await Promise.all([a.claimCleanup('alice', r.artifact.id), b.claimCleanup('alice', r.artifact.id)]);
  assert.equal(claims.filter(Boolean).length, 1);
  const first = claims.find(Boolean);
  assert.equal(first.versionId, 'v1');
  advance(first.expiresAt - now());
  assert.equal(await a.completeCleanup('alice', r.artifact.id, first.cleanupToken), false);
  const next = await b.claimCleanup('alice', r.artifact.id);
  assert.notEqual(next.cleanupToken, first.cleanupToken);
  assert.equal(await a.completeCleanup('alice', r.artifact.id, first.cleanupToken), false);
  assert.equal(collection.documents.get('alice').rows.length, 1);
  assert.equal(await a.completeCleanup('alice', r.artifact.id, next.cleanupToken), true);
  assert.equal(collection.documents.get('alice').rows.length, 0);
});

test('repeated revision conflicts are bounded and fail closed with no unreserved file', async () => {
  const { a, collection } = fixtures();
  await a.reserve(alice, 'home', request());
  collection.alwaysConflict = true;
  await assert.rejects(a.reserve(alice, 'other', request()), {status: 503});
  assert.equal(collection.conflicts, 32);
  assert.equal(collection.documents.get('alice').rows.length, 1);
});