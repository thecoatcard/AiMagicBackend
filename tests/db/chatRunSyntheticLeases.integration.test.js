import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMongoChatRunState, createMongoSyntheticProgressLeases, ensureChatRunStateIndexes } from '../../src/db/chatRunState.js';

const port = Number(process.env.CHAT_RUN_TEST_MONGO_PORT);
const enabled = Number.isInteger(port) && port > 1024 && port <= 65535;
const owner = { userId: 'fixture-owner', workspaceId: 'fixture-private' };
const foreign = { ...owner, workspaceId: 'foreign-workspace' };
const input = () => ({ idempotencyKey: randomUUID(), requestDigest: 'b'.repeat(64) });
const fence = (claim, revision = claim.progress.revision) => ({ token: claim.token, expectedRevision: revision });

describe.skipIf(!enabled)('disposable Mongo inert progress leases', () => {
  let clients, collection, metadata, first, second;
  const dbName = 'test_chat_leases_' + randomUUID().replaceAll('-', '');

  beforeAll(async () => {
    clients = await Promise.all([1, 2].map(() =>
      new MongoClient('mongodb://127.0.0.1:' + port, { serverSelectionTimeoutMS: 5_000 }).connect(),
    ));
    collection = clients[0].db(dbName).collection('chat_runs');
    await ensureChatRunStateIndexes(collection);
    metadata = createMongoChatRunState(collection);
    first = createMongoSyntheticProgressLeases(collection);
    second = createMongoSyntheticProgressLeases(clients[1].db(dbName).collection('chat_runs'));
  });
  afterAll(async () => { await Promise.all(clients?.map((client) => client.close()) ?? []); });

  const seed = async () => (await metadata.seedSyntheticProgress(owner, input())).receipt.runId;
  const timeoutLease = (runId) => collection.updateOne({ runId }, { $set: { leaseDeadline: Date.now() - 1_000 } });

  it('does not claim generic runs, cross-workspace references or change operations upon replay', async () => {
    const ref = input();
    const generic = (await metadata.create(owner, ref)).receipt.runId;
    expect(await first.claim(owner, generic)).toEqual({ outcome: 'unavailable' });
    expect(await metadata.seedSyntheticProgress(owner, ref)).toEqual({ outcome: 'conflict' });
    const id = await seed();
    expect(await first.claim(foreign, id)).toEqual({ outcome: 'unavailable' });
    expect(await metadata.transition(owner, id, { command: 'start', expectedRevision: 0 }))
      .toMatchObject({ outcome: 'invalid_transition' });
  });

  it('grants only one claim and allows only ordered fenced progress across independent clients after takeover', async () => {
    const id = await seed();
    const initial = await Promise.all([first.claim(owner, id), second.claim(owner, id)]);
    expect(initial.map(r => r.outcome).sort()).toEqual(['claimed', 'unavailable']);
    const claim = initial.find(r => r.outcome === 'claimed');
    expect(await second.complete(owner, id, fence(claim))).toEqual({ outcome: 'unavailable' });
    expect(await second.checkpoint(owner, id, { ...fence(claim), step: 2 })).toEqual({ outcome: 'unavailable' });
    const step1 = await first.checkpoint(owner, id, { ...fence(claim), step: 1 });
    expect(step1.progress).toMatchObject({ step: 1, attempts: 1 });
    await timeoutLease(id);
    expect(await first.checkpoint(owner, id, { ...fence(claim, step1.progress.revision), step: 2 }))
      .toEqual({ outcome: 'unavailable' });
    const renewed = await second.claim(owner, id);
    expect(renewed.outcome).toBe('claimed');
    expect(renewed.token).not.toBe(claim.token);
    expect(renewed.progress).toMatchObject({ step: 1, attempts: 2 });
    expect(await first.checkpoint(owner, id, { ...fence(claim, renewed.progress.revision), step: 2 }))
      .toEqual({ outcome: 'unavailable' });
    const step2 = await second.checkpoint(owner, id, { ...fence(renewed), step: 2 });
    const step3 = await second.checkpoint(owner, id, { ...fence(renewed, step2.progress.revision), step: 3 });
    const done = await second.complete(owner, id, fence(renewed, step3.progress.revision));
    expect(done.progress).toMatchObject({ state: 'succeeded', step: 3, attempts: 2 });
    expect(await second.complete(owner, id, fence(renewed, done.progress.revision))).toEqual({ outcome: 'unavailable' });
    expect(Object.keys(await metadata.get(owner, id)).sort()).toEqual(
      ['createdAt', 'expiresAt', 'revision', 'runId', 'state', 'updatedAt'],
    );
    expect(await collection.findOne({ runId: id })).not.toHaveProperty('leaseToken');
  });

  it('caps lease claims and makes exhaustion terminal', async () => {
    const id = await seed();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const result = await first.claim(owner, id);
      expect(result.progress.attempts).toBe(attempt);
      await timeoutLease(id);
    }
    expect(await second.claim(owner, id)).toMatchObject({ outcome: 'exhausted', progress: { state: 'failed', attempts: 3 } });
    expect(await first.claim(owner, id)).toEqual({ outcome: 'unavailable' });
  });

  it('stops checkpoint and completion immediately on cancellation; only the live fence can acknowledge it', async () => {
    const id = await seed();
    const claim = await first.claim(owner, id);
    const cancelled = await metadata.transition(owner, id, { command: 'cancel', expectedRevision: claim.progress.revision });
    expect(cancelled.receipt.state).toBe('cancel_requested');
    const expectedRevision = cancelled.receipt.revision;
    expect(await first.checkpoint(owner, id, { ...fence(claim, expectedRevision), step: 1 })).toEqual({ outcome: 'unavailable' });
    expect(await first.complete(owner, id, fence(claim, expectedRevision))).toEqual({ outcome: 'unavailable' });
    expect(await second.claim(owner, id)).toEqual({ outcome: 'unavailable' });
    expect(await second.settleCancelled(owner, id, { expectedRevision })).toEqual({ outcome: 'unavailable' });
    expect(await second.acknowledgeCancel(owner, id, { token: randomUUID(), expectedRevision })).toEqual({ outcome: 'unavailable' });
    expect(await first.acknowledgeCancel(owner, id, fence(claim, expectedRevision)))
      .toMatchObject({ outcome: 'applied', progress: { state: 'cancelled' } });
  });

  it('can reconcile cancellation after a lost worker lease but cannot act after run expiry', async () => {
    const id = await seed();
    const claim = await first.claim(owner, id);
    const requested = await metadata.transition(owner, id, { command: 'cancel', expectedRevision: claim.progress.revision });
    await timeoutLease(id);
    expect(await first.acknowledgeCancel(owner, id, fence(claim, requested.receipt.revision))).toEqual({ outcome: 'unavailable' });
    expect(await second.settleCancelled(owner, id, { expectedRevision: requested.receipt.revision }))
      .toMatchObject({ outcome: 'applied', progress: { state: 'cancelled' } });
    const expired = await seed();
    await collection.updateOne({ runId: expired }, { $set: { expiresAt: Date.now() - 1_000 } });
    expect(await first.claim(owner, expired)).toEqual({ outcome: 'unavailable' });
    expect((await metadata.get(owner, expired)).state).toBe('expired');
  });
});
