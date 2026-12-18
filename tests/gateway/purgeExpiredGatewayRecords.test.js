import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { purgeExpiredGatewayRecords } from '../../src/gateway/purgeExpiredGatewayRecords.js';
import { ensureRetentionIndexes } from '../../src/db/retentionIndexes.js';

const mongoUrl = process.env.GATEWAY_TEST_MONGO_URL;
const now = new Date('2027-01-01T00:00:00Z');
const old = days => new Date(now.getTime() - days * 86_400_000);

describe('purge validation', () => {
  it('rejects unbounded pages and shorter retention', async () => {
    await expect(purgeExpiredGatewayRecords({}, { pageSize: 0 })).rejects.toThrow(TypeError);
    await expect(purgeExpiredGatewayRecords({}, { maxPages: 1e9 })).rejects.toThrow(TypeError);
    await expect(purgeExpiredGatewayRecords({}, { retentionDays: { audit_log: 1 } })).rejects.toThrow(TypeError);
  });
});

describe.skipIf(!mongoUrl)('gateway retention purge (real MongoDB)', () => {
  let client;
  let db;
  let transactional;
  beforeAll(async () => {
    const url = new URL(mongoUrl);
    if (url.hostname !== '127.0.0.1' || !url.port) throw new Error('Use a disposable loopback MongoDB');
    client = await new MongoClient(mongoUrl).connect();
    db = client.db(`purge_test_${Date.now()}`);
    const hello = await db.command({ hello: 1 });
    transactional = Boolean(hello.setName || hello.msg === 'isdbgrid');
    await ensureRetentionIndexes(db);
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  it('keeps non-terminal and unfinished records and purges old terminal ones in bounded pages', async () => {
    const at = old(120);
    await db.collection('gateway_requests').insertMany([
      ...Array.from({ length: 5 }, (_, i) => ({ request_id: `old-${i}`, state: 'SUCCEEDED', updated_at: at })),
      { request_id: 'dispatching', state: 'DISPATCHING', updated_at: at },
      { request_id: 'unresolved', state: 'UNRESOLVED', updated_at: at },
      { request_id: 'open-attempt', state: 'FAILED', updated_at: at },
      { request_id: 'recent', state: 'SUCCEEDED', updated_at: old(1) },
    ]);
    await db.collection('gateway_provider_attempts').insertMany([
      { attempt_id: 'a1', request_id: 'open-attempt', state: 'UNRESOLVED', updated_at: at },
      { attempt_id: 'a2', request_id: 'old-0', state: 'SUCCEEDED', updated_at: at },
      { attempt_id: 'a3', request_id: 'old-1', state: 'SUCCEEDED', updated_at: at },
      { attempt_id: 'a4', request_id: 'old-2', state: 'STARTED', updated_at: at },
    ]);
    await db.collection('gateway_usage_events').insertMany([
      { _id: 'attempt-final:a2', status: 'SUCCEEDED', occurred_at: at },
      { _id: 'attempt-final:old', status: 'SUCCEEDED', occurred_at: old(401) },
      { _id: 'attempt-final:unresolved', status: 'UNRESOLVED', occurred_at: old(401) },
    ]);
    await db.collection('installations').insertMany([
      { installation_id: 'i1', state: 'revoked', revoked_at: old(401) },
      { installation_id: 'i2', state: 'active', revoked_at: null },
    ]);
    await db.collection('audit_log').insertMany([{ created_at: old(731) }, { created_at: old(10) }]);

    const preview = await purgeExpiredGatewayRecords(db, { now });
    expect(preview.mode).toBe('dry-run');
    expect(preview.collections.gateway_requests).toMatchObject({ eligible: 4, protected: 2, deleted: 0 });
    expect(await db.collection('gateway_requests').countDocuments()).toBe(9);

    // Two small pages per run: unfinished attempts keep their request records protected.
    const first = await purgeExpiredGatewayRecords(db, { now, apply: true, pageSize: 2, maxPages: 2 });
    expect(first.collections.gateway_requests).toMatchObject({ scanned: 4, deleted: 3, protected: 1, exhausted: false });
    const second = await purgeExpiredGatewayRecords(db, { now, apply: true, pageSize: 2, maxPages: 5 });
    expect(second.collections.gateway_requests).toMatchObject({ deleted: 1, protected: 2, exhausted: true });
    const rerun = await purgeExpiredGatewayRecords(db, { now, apply: true });
    expect(rerun.collections.gateway_requests.deleted).toBe(0);

    const ids = (name, key) => db.collection(name).find().toArray().then(rows => rows.map(r => r[key]).sort());
    expect(await ids('gateway_requests', 'request_id')).toEqual(['dispatching', 'old-2', 'open-attempt', 'recent', 'unresolved']);
    // a4 is STARTED and a1 is UNRESOLVED. a3 has no usage event yet. Only a2 may go.
    expect(await ids('gateway_provider_attempts', 'attempt_id')).toEqual(['a1', 'a3', 'a4']);
    expect(await ids('gateway_usage_events', '_id')).toEqual(['attempt-final:a2', 'attempt-final:unresolved']);
    expect(await ids('installations', 'installation_id')).toEqual(['i2']);
    expect(await db.collection('audit_log').countDocuments()).toBe(1);
  });

  it('deletes matching Live checkpoints and terminal parents together, or leaves both intact on standalone', async () => {
    const at = old(120);
    await db.collection('gateway_live_sessions').insertMany([
      { _id: 's-done', state: 'SUCCEEDED', updated_at: at },
      { _id: 's-open', state: 'OPEN', updated_at: at },
    ]);
    await db.collection('gateway_live_checkpoints').insertMany([
      { _id: 'c1', session_id: 's-done' }, { _id: 'c2', session_id: 's-open' },
    ]);
    const run = purgeExpiredGatewayRecords(db, { now, apply: true, pageSize: 2 });
    if (transactional) {
      await expect(run).resolves.toMatchObject({ collections: { gateway_live_sessions: { deleted: 1 } } });
    } else {
      await expect(run).rejects.toThrow();
    }
    const ids = async name => (await db.collection(name).find().toArray()).map(row => row._id).sort();
    expect(await ids('gateway_live_sessions')).toEqual(transactional ? ['s-open'] : ['s-done', 's-open']);
    expect(await ids('gateway_live_checkpoints')).toEqual(transactional ? ['c2'] : ['c1', 'c2']);
  });
});
