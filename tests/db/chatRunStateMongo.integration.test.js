import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMongoChatRunState, ensureChatRunStateIndexes, RUN_TTL_MS } from '../../src/db/chatRunState.js';

const port = Number(process.env.CHAT_RUN_TEST_MONGO_PORT);
const enabled = Number.isInteger(port) && port > 1024 && port <= 65535;

describe.skipIf(!enabled)('chat run contract on disposable Mongo', () => {
  let clients;
  let collections;
  const dbName = 'test_chat_run_' + randomUUID().replaceAll('-', '');
  const owner = { userId: 'owner', workspaceId: 'ws' };
  const input = { idempotencyKey: 'integration-key', requestDigest: 'a'.repeat(64) };

  beforeAll(async () => {
    clients = [1, 2].map(() => new MongoClient('mongodb://127.0.0.1:' + port, { serverSelectionTimeoutMS: 5_000 }));
    await Promise.all(clients.map((client) => client.connect()));
    collections = clients.map((client) => client.db(dbName).collection('chat_runs'));
    await ensureChatRunStateIndexes(collections[0]);
  });

  afterAll(async () => {
    await Promise.all(clients?.map((client) => client.close()) ?? []);
  });

  it('uses real Mongo indexes, scoped replay, revision CAS, and persisted receipts', async () => {
    const [a, b] = collections.map((collection) => createMongoChatRunState(collection));
    const results = await Promise.all([a.create(owner, input), b.create(owner, input)]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['created', 'replayed']);
    const [{ receipt: { runId } }] = results;
    expect(results[1].receipt.runId).toBe(runId);
    expect(await b.get({ ...owner, workspaceId: 'wrong' }, runId)).toBeNull();
    expect(await a.transition(owner, runId, { command: 'start', expectedRevision: 0 })).toMatchObject({
      outcome: 'applied', receipt: { state: 'running', revision: 1 },
    });
    const outcomes = await Promise.all([
      a.transition(owner, runId, { command: 'cancel', expectedRevision: 1 }),
      b.transition(owner, runId, { command: 'succeed', expectedRevision: 1 }),
    ]);
    expect(outcomes.map((x) => x.outcome).sort()).toEqual(['applied', 'conflict']);
    const indexes = await collections[1].listIndexes().toArray();
    expect(indexes).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'chat_run_id', unique: true }),
      expect.objectContaining({ name: 'chat_run_receipt_ttl', expireAfterSeconds: 0 }),
    ]));
  });

  it('has Mongo reject an expired mutation even when the adapter clock is stale', async () => {
    const store = createMongoChatRunState(collections[0], { clock: () => Date.now() - RUN_TTL_MS - 10_000 });
    const { receipt: { runId } } = await store.create(owner, { ...input, idempotencyKey: 'expired-key' });
    expect(await store.transition(owner, runId, { command: 'start', expectedRevision: 0 })).toEqual({ outcome: 'retry' });
    expect((await collections[1].findOne({ runId })).state).toBe('queued');
  });
});
