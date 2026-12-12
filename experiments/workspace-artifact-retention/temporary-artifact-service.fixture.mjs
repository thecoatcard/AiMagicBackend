import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  TTL_MS, RETENTION_THRESHOLD_BYTES, OWNER_BUDGET_FILES,
  InMemoryMetadataRepository, InMemoryObjectStore, createTemporaryArtifactService,
} from './temporary-artifact-service.mjs';

const alice = { ownerId: 'alice' };
const bob = { ownerId: 'bob' };
const format = (payload = 'synthetic') => ({ name: 'note', format: 'text', bytes: Buffer.from(payload) });
function fixture(objects = new InMemoryObjectStore()) {
  let time = 1_800_000_000_000, id = 0;
  const repo = new InMemoryMetadataRepository();
  return {
    repo, objects, advance: ms => time += ms, now: () => time,
    service: createTemporaryArtifactService({
      repository: repo, objects, makeId: () => 'a' + ++id, now: () => time,
      isWorkspaceOwner: async (owner, workspace) => owner === 'alice'
        ? ['w1', 'w2'].includes(workspace) : owner === 'bob' && workspace === 'w3',
    }),
  };
}

test('temporary create, scoped list/download, and delete expose no object key', async () => {
  const { service, repo, now } = fixture();
  const { retention, artifact } = await service.create(alice, 'w1', format());
  assert.equal(retention, 'temporary');
  assert.deepEqual(artifact, { id: 'a1', workspaceId: 'w1', filename: 'note.txt', byteLength: 9, expiresAt: now() + TTL_MS });
  assert.deepEqual(await service.list(alice, 'w1'), [artifact]);
  assert.deepEqual(await service.list(bob, 'w3'), []);
  assert.equal(Object.hasOwn(repo.get(artifact.id), 'bytes'), false);
  const download = await service.download(alice, 'w1', artifact.id);
  assert.equal(download.bytes.toString(), 'synthetic');
  assert.deepEqual(download.headers, {
    'content-type': 'application/octet-stream',
    'content-disposition': 'attachment; filename="note.txt"',
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  });
  for (const [actor, workspace] of [[bob, 'w1'], [bob, 'w3'], [alice, 'w2'], [{ ...alice, isSupportSession: true }, 'w1']]) {
    await assert.rejects(service.download(actor, workspace, artifact.id), {status: 404});
    await assert.rejects(service.delete(actor, workspace, artifact.id), {status: 404});
  }
  await service.delete(alice, 'w1', artifact.id);
  assert.deepEqual(await service.list(alice, 'w1'), []);
  await assert.rejects(service.download(alice, 'w1', artifact.id), {status: 404});
});

test('strict size threshold gives download-only without any reservation/byte write', async () => {
  const objects = new InMemoryObjectStore();
  let puts = 0;
  const put = objects.put.bind(objects);
  objects.put = (...args) => { puts++; return put(...args); };
  const { service, repo } = fixture(objects);
  const big = Buffer.alloc(RETENTION_THRESHOLD_BYTES, 65);
  assert.deepEqual(await service.create(alice, 'w1', { ...format(), bytes: big }), { retention: 'download-only' });
  assert.equal(puts, 0);
  assert.equal(repo.get('a1'), undefined);
  const retained = await service.create(alice, 'w1', { ...format(), bytes: big.subarray(0, -1) });
  assert.equal(retained.retention, 'temporary');
  assert.equal(retained.artifact.byteLength, RETENTION_THRESHOLD_BYTES - 1);
  assert.equal(puts, 1);
  await assert.rejects(service.create(alice, 'w1', { ...format(), name: 'one\n' }), {status: 400});
  await assert.rejects(service.create(alice, 'w1', { ...format(), format: 'json' }), {status: 400});
  await assert.rejects(service.create(alice, 'w1', { ...format(), bytes: Buffer.from([0xff, 0xfe]) }), {status: 400});
  await assert.rejects(service.create(alice, 'w1', { ...format(), format: 'html' }), {status: 400});
});

test('expiry is enforced at the exact ms, independently of cleanup', async () => {
  const { service, advance, objects, repo } = fixture();
  const { artifact } = await service.create(alice, 'w1', format());
  advance(TTL_MS - 1);
  assert.equal((await service.download(alice, 'w1', artifact.id)).bytes.toString(), 'synthetic');
  advance(1);
  await assert.rejects(service.download(alice, 'w1', artifact.id), {status: 404});
  assert.deepEqual(await service.list(alice, 'w1'), []);
  assert.ok(await objects.get(repo.get(artifact.id).objectKey));
  await service.sweepExpired();
  assert.equal(repo.get(artifact.id), undefined);
  assert.equal(await objects.get('generated/' + artifact.id), undefined);
});

test('in-flight read cannot disclose an artifact expired while reading bytes', async () => {
  const objects = new InMemoryObjectStore();
  const realGet = objects.get.bind(objects);
  const { service, advance } = fixture(objects);
  const { artifact } = await service.create(alice, 'w1', format());
  objects.get = async key => { advance(TTL_MS); return realGet(key); };
  await assert.rejects(service.download(alice, 'w1', artifact.id), {status: 404});
});

test('atomic reservation counts pending files across user workspaces; owner budgets are distinct', async () => {
  const objects = new InMemoryObjectStore();
  const put = objects.put.bind(objects);
  let release;
  const gate = new Promise(resolve => {release = resolve;});
  objects.put = async (...args) => { await gate; return put(...args); };
  const { service, repo } = fixture(objects);
  const requests = Array.from({length: 11}, (_, i) => service.create(alice, i % 2 ? 'w1' : 'w2', format()));
  const settled = Promise.allSettled(requests);
  await new Promise(resolve => setImmediate(resolve));
  const all = [...repo.byWorkspace('alice', 'w1'), ...repo.byWorkspace('alice', 'w2')];
  assert.equal(all.length, OWNER_BUDGET_FILES);
  assert.ok(all.every(row => row.state === 'pending'));
  assert.equal((await service.list(alice, 'w1')).length, 0);
  const separate = service.create(bob, 'w3', format());
  release();
  const answers = await settled;
  assert.equal(answers.filter(o => o.status === 'fulfilled').length, OWNER_BUDGET_FILES);
  assert.equal(answers.find(o => o.status === 'rejected').reason.status, 429);
  assert.equal((await separate).retention, 'temporary');
});

test('the total retained byte budget applies even below the file-count limit', async () => {
  const { service } = fixture();
  const bytes = Buffer.alloc(RETENTION_THRESHOLD_BYTES - 1, 65);
  for (let i = 0; i < 4; i++) await service.create(alice, 'w1', { ...format(), bytes });
  await assert.rejects(service.create(alice, 'w2', { ...format(), bytes: Buffer.alloc(5, 65) }), { status: 429 });
  assert.equal((await service.create(alice, 'w2', { ...format(), bytes: Buffer.alloc(4, 65) })).retention, 'temporary');
});

test('failed cleanup leaves a hidden tombstone and reserves quota until bytes are gone', async () => {
  const objects = new InMemoryObjectStore();
  const realDelete = objects.delete.bind(objects);
  objects.delete = async () => { throw Error('synthetic temporary delete outage'); };
  const { service, repo } = fixture(objects);
  const created = [];
  for (let i = 0; i < OWNER_BUDGET_FILES; i++) created.push((await service.create(alice, 'w1', format())).artifact);
  const { id } = created[0];
  await service.delete(alice, 'w1', id);
  assert.equal(repo.get(id).state, 'deleting');
  await assert.rejects(service.download(alice, 'w1', id), {status: 404});
  await assert.rejects(service.create(alice, 'w2', format()), {status: 429});
  objects.delete = realDelete;
  await service.sweepExpired();
  assert.equal(repo.get(id), undefined);
  assert.equal(await objects.get('generated/' + id), undefined);
  assert.equal((await service.create(alice, 'w2', format())).retention, 'temporary');
});

test('successful put observed as a failure still removes the object and reservation', async () => {
  const objects = new InMemoryObjectStore();
  const put = objects.put.bind(objects);
  objects.put = async (...args) => { await put(...args); throw Error('synthetic ambiguous put result'); };
  const { service, repo } = fixture(objects);
  await assert.rejects(service.create(alice, 'w1', format()), /ambiguous/);
  assert.equal(repo.get('a1'), undefined);
  assert.equal(await objects.get('generated/a1'), undefined);
});