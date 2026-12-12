// Opt-in disposable Mongo integration only; no runtime registration or network outside loopback.
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createMongoArtifactLedger } from './mongo-artifact-ledger.mjs';

const port = Number(process.env.ARTIFACT_FIXTURE_PORT);
const db = process.env.ARTIFACT_FIXTURE_DB;
if (!Number.isInteger(port) || port < 1024 || port > 65535 ||
    !/^artifact_fixture_[a-f0-9]{32}$/.test(db ?? '')) {
  throw new Error('Specify a disposable local fixture port and unique artifact_fixture_<32 lowercase hex> database');
}
const { MongoClient } = await import(process.env.ARTIFACT_FIXTURE_DRIVER || 'mongodb');
const client = new MongoClient('mongodb://127.0.0.1:' + port + '/?directConnection=true&replicaSet=artifact_fixture',
  { serverSelectionTimeoutMS: 5000 });
const admin = client.db('admin');
const launch = (marker) => new Promise((resolve, reject) => {
  const child = fork(fileURLToPath(import.meta.url), [marker], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  let result;
  child.on('message', message => { result = message; });
  child.on('error', reject);
  child.on('exit', code => code === 0 && result ? resolve(result) : reject(new Error('Mongo fixture child failed')));
});

try {
  const hello = await admin.command({ hello: 1 });
  assert.equal(hello.setName, 'artifact_fixture');
  assert.equal(hello.isWritablePrimary, true);
  const collection = client.db(db).collection('ledger');
  const owner = { ownerId: 'synthetic-owner' };
  const repo = createMongoArtifactLedger({ collection, isWorkspaceOwner: (id, ws) =>
    id === owner.ownerId && ['alpha', 'beta'].includes(ws), makeId: randomUUID });
  if (process.argv[2]) {
    const workspace = process.argv[2];
    const results = [];
    for (let i = 0; i < 8; i++) {
      try {
        const row = await repo.reserve(owner, workspace, { filename: 'fixture.txt', byteLength: 1 });
        results.push(await repo.commitUpload(owner, workspace, row.artifact.id, row.internalUpload.writeToken, {
          objectKey: row.internalUpload.objectKey, versionId: 'fixture-version', sha256: 'a'.repeat(64), byteLength: 1,
        }));
      } catch (err) {
        if (err.status !== 429) throw err;
      }
    }
    process.send(results);
  } else {
    assert.equal(await collection.countDocuments({}), 0, 'Fixture database must be new');
    try {
      const [alpha, beta] = await Promise.all([launch('alpha'), launch('beta')]);
      assert.equal(alpha.length + beta.length, 10);
      assert.equal((await repo.list(owner, 'alpha')).length, alpha.length);
      assert.equal((await repo.list(owner, 'beta')).length, beta.length);
      const row = alpha[0] ?? beta[0];
      await assert.rejects(repo.findDownload(owner, row.workspaceId === 'alpha' ? 'beta' : 'alpha', row.id), { status: 404 });
      const fromNewClient = await repo.findDownload(owner, row.workspaceId, row.id);
      assert.equal(fromNewClient.versionId, 'fixture-version');
      assert.equal(fromNewClient.sha256, 'a'.repeat(64));
      assert.equal(fromNewClient.artifact.byteLength, 1);
      await repo.requestDelete(owner, row.workspaceId, row.id);
      const claim = await repo.claimCleanup(owner.ownerId, row.id);
      assert.equal(claim.versionId, fromNewClient.versionId);
      assert.equal(claim.objectKey, fromNewClient.internalObjectKey);
      assert.equal(await repo.completeCleanup(owner.ownerId, row.id, claim.cleanupToken), true);
      assert.equal((await repo.reserve(owner, 'alpha', { filename: 'fixture.txt', byteLength: 1 })).retention, 'temporary');
      console.log('PASS: two-process owner quota, private workspace scope, and cleanup release on disposable Mongo');
    } finally {
      await client.db(db).dropDatabase();
    }
  }
} finally {
  await client.close();
}
