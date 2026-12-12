import { describe, expect, it, vi } from 'vitest';
import { createMongoChatRunState, ensureChatRunStateIndexes, RUN_TTL_MS } from '../../src/db/chatRunState.js';

const USER = { userId: 'owner', workspaceId: 'workspace-a' };
const INPUT = { idempotencyKey: 'a-key', requestDigest: 'a'.repeat(64) };

function setup() {
  let now = 1_700_000_000_000;
  let serverNow = () => now;
  const docs = new Map();
  const match = (filter, document) => Object.entries(filter).every(([k, value]) =>
    k === '$expr' ? document.expiresAt > serverNow() : document[k] === value,
  );
  const collection = {
    createIndexes: vi.fn(async () => []),
    findOne: vi.fn(async (filter) => structuredClone([...docs.values()].find((d) => match(filter, d)) ?? null)),
    insertOne: vi.fn(async (doc) => {
      if (docs.has(doc._id)) throw Object.assign(new Error('duplicate'), { code: 11000 });
      docs.set(doc._id, structuredClone(doc));
    }),
    findOneAndUpdate: vi.fn(async (filter, [pipeline]) => {
      const doc = [...docs.values()].find((d) => match(filter, d));
      if (!doc) return null;
      doc.state = pipeline.$set.state;
      doc.updatedAt = serverNow();
      doc.revision += 1;
      return structuredClone(doc);
    }),
  };
  const store = createMongoChatRunState(collection, { clock: () => now });
  return { collection, store, docs, advance: (ms) => { now += ms; }, skewServer: (ms) => { serverNow = () => now + ms; } };
}

describe('Mongo chat run store, injected collection contract', () => {
  it('installs unique receipt lookup and date TTL indexes', async () => {
    const { collection } = setup();
    await ensureChatRunStateIndexes(collection);
    expect(collection.createIndexes).toHaveBeenCalledWith([
      expect.objectContaining({ key: { runId: 1 }, unique: true }),
      expect.objectContaining({ key: { purgeAt: 1 }, expireAfterSeconds: 0 }),
    ]);
  });

  it('replays across adapter instances, including concurrent duplicate inserts, without leaking metadata', async () => {
    const { collection, store, docs } = setup();
    const next = createMongoChatRunState(collection, { clock: () => 1_700_000_000_000 });
    const [a, b] = await Promise.all([store.create(USER, INPUT), next.create(USER, INPUT)]);
    expect([a.outcome, b.outcome]).toEqual(['created', 'replayed']);
    expect(b.receipt).toEqual(a.receipt);
    expect(Object.keys(b.receipt).sort()).toEqual(['createdAt', 'expiresAt', 'revision', 'runId', 'state', 'updatedAt']);
    expect([...docs.values()][0].purgeAt).toBeInstanceOf(Date);
    expect(await next.create(USER, { ...INPUT, requestDigest: 'b'.repeat(64) })).toEqual({ outcome: 'conflict' });
    expect(await next.get({ ...USER, userId: 'different' }, a.receipt.runId)).toBeNull();
    expect(await next.transition({ ...USER, workspaceId: 'ws-b' }, a.receipt.runId, {
      command: 'cancel', expectedRevision: 0,
    })).toEqual({ outcome: 'not_found' });
  });

  it('only permits one write in a stale-revision race and enforces cancellation acknowledgement', async () => {
    const { collection, store } = setup();
    const { receipt: { runId } } = await store.create(USER, INPUT);
    const transition = (command, expectedRevision) => store.transition(USER, runId, { command, expectedRevision });
    expect((await transition('start', 0)).outcome).toBe('applied');
    const results = await Promise.all([transition('cancel', 1), transition('succeed', 1)]);
    expect(results.map((r) => r.outcome)).toEqual(['applied', 'conflict']);
    expect((await transition('succeed', 2)).outcome).toBe('invalid_transition');
    expect((await transition('acknowledge_cancel', 2)).receipt.state).toBe('cancelled');
    expect(collection.findOneAndUpdate.mock.calls[1][0]).toMatchObject({
      scope: JSON.stringify([USER.userId, USER.workspaceId]),
      runId, revision: 1, state: 'running',
      $expr: { $gt: ['$expiresAt', { $toLong: '$$NOW' }] },
    });
  });

  it('does not mutate after the Mongo deadline, even if the application clock still permits it', async () => {
    const { store, skewServer } = setup();
    const { receipt: { runId } } = await store.create(USER, INPUT);
    skewServer(RUN_TTL_MS);
    expect(await store.transition(USER, runId, { command: 'start', expectedRevision: 0 })).toEqual({ outcome: 'retry' });
    expect((await store.get(USER, runId)).state).toBe('queued');
  });

  it('hides purged receipts during TTL lag and only permits re-use after actual deletion', async () => {
    const { store, advance, docs } = setup();
    const { receipt: { runId } } = await store.create(USER, INPUT);
    advance(RUN_TTL_MS);
    expect((await store.get(USER, runId)).state).toBe('expired');
    expect((await store.create(USER, INPUT)).outcome).toBe('replayed');
    advance(RUN_TTL_MS);
    expect(await store.get(USER, runId)).toBeNull();
    expect(await store.create(USER, INPUT)).toEqual({ outcome: 'retention_pending' });
    docs.clear();
    expect((await store.create(USER, INPUT)).receipt.runId).not.toBe(runId);
  });

  it('does not turn database failures into fabricated success', async () => {
    const { store, collection } = setup();
    collection.insertOne.mockRejectedValueOnce(new Error('write unavailable'));
    await expect(store.create(USER, INPUT)).rejects.toThrow('write unavailable');
  });
});
