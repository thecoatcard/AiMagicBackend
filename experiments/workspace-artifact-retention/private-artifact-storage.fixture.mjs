import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateArtifactStorage } from './private-artifact-storage.mjs';

const sha256Fixture = '2689367b205c16ce32ed4200942b8b8b1e262dfc70d9bc9fbc77c49699a4f1df';
const artifact = { id: 'file', byteLength: 2, expiresAt: 100 };
function fixture(overrides = {}) {
  const calls = [];
  const ledger = {
    async reserve(_actor, _workspace, metadata) {
      calls.push(['reserve', metadata]);
      return metadata.byteLength >= 5_000_000 ? { retention: 'download-only' } : {
        retention: 'temporary', artifact,
        internalUpload: { objectKey: 'private', writeToken: 'token', leaseUntil: 50 },
      };
    },
    async commitUpload(_actor, _workspace, _id, _token, receipt) {
      assert.deepEqual(receipt, { objectKey: 'private', versionId: 'v1', sha256: sha256Fixture, byteLength: 2 });
      calls.push('commit'); return artifact;
    },
    async findDownload() { calls.push('find'); return { artifact, internalObjectKey: 'private', versionId: 'v1', sha256: sha256Fixture }; },
    async markExpired() { calls.push('mark'); },
    async confirmAbandonedUploadFenced() { calls.push('fence'); },
    async claimCleanup() { calls.push('claim'); return { objectKey: 'private', versionId: 'v1', cleanupToken: 'token', expiresAt: 100 }; },
    async completeCleanup() { calls.push('complete'); return true; },
    ...overrides.ledger,
  };
  const objectStore = {
    async putVerifiedOnce({ sha256, bytes, objectKey, writeToken }) {
      assert.equal(objectKey, 'private');
      assert.equal(writeToken, 'token');
      assert.equal(sha256, '2689367b205c16ce32ed4200942b8b8b1e262dfc70d9bc9fbc77c49699a4f1df');
      calls.push('put');
      return { versionId: 'v1', sha256, byteLength: bytes.byteLength };
    },
    async readBounded({ maxBytes, versionId, sha256 }) { assert.equal(versionId, 'v1'); assert.equal(sha256, sha256Fixture); assert.equal(maxBytes, 2); calls.push('read'); return Buffer.from('ok'); },
    async deleteAndConfirmAbsent({ versionId }) { assert.equal(versionId, 'v1'); calls.push('delete'); return { confirmedAbsent: true }; },
    ...overrides.objectStore,
  };
  return { storage: createPrivateArtifactStorage({ ledger, objectStore, now: overrides.now ?? (() => 0) }), calls };
}
const input = { filename: 'note.txt', bytes: Buffer.from('ok') };

test('only verified immutable put commits and returns public metadata', async () => {
  const { storage, calls } = fixture();
  assert.deepEqual(await storage.retain({}, 'workspace', input), { retention: 'temporary', artifact });
  assert.deepEqual(calls, [['reserve', { filename: 'note.txt', byteLength: 2 }], 'put', 'commit']);
});

test('oversized bytes never reach storage; ambiguous or wrong receipt never becomes ready', async () => {
  const { storage, calls } = fixture({ objectStore: { async putVerifiedOnce() { return { sha256: 'wrong' }; } } });
  assert.deepEqual(await storage.retain({}, 'workspace', { ...input, bytes: new Uint8Array(5_000_000) }),
    { retention: 'download-only' });
  await assert.rejects(storage.retain({}, 'workspace', input), /integrity/);
  assert.equal(calls.length, 2);
});

test('reads bound size and reauthorize; expiry while reading hides bytes', async () => {
  const { storage, calls } = fixture();
  assert.deepEqual(await storage.download({}, 'workspace', 'file'), { artifact, bytes: Buffer.from('ok') });
  assert.deepEqual(calls, ['find', 'read', 'find']);
  const later = fixture({ now: () => artifact.expiresAt });
  await assert.rejects(later.storage.download({}, 'workspace', 'file'), { status: 404 });
});

test('worker waits for claim and confirmed absence before freeing quota', async () => {
  const { storage, calls } = fixture();
  assert.equal(await storage.clean('owner', 'file'), true);
  assert.deepEqual(calls, ['mark', 'fence', 'claim', 'delete', 'complete']);
  const unconfirmed = fixture({ objectStore: { async deleteAndConfirmAbsent() { return { confirmedAbsent: false }; } } });
  assert.equal(await unconfirmed.storage.clean('owner', 'file'), false);
  assert.equal(unconfirmed.calls.includes('complete'), false);
  const unfenced = fixture({ ledger: { async claimCleanup() {} } });
  assert.equal(await unfenced.storage.clean('owner', 'file'), false);
  assert.equal(unfenced.calls.includes('delete'), false);
});
