import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backfillQuarantinedCredentials } from '../../src/credentials/backfillQuarantinedCredentials.js';

const REASONS = ['key_leaked', 'key_revoked'];

function fixture(docs) {
  const needsFlag = d => d.quarantined !== true &&
    REASONS.some(r => d.legacy_state?.quarantine_reason === r || d.legacy_state?.last_reason === r);
  const find = () => {
    let max = Infinity;
    const cursor = {
      sort: () => cursor,
      limit: n => { max = n; return cursor; },
      toArray: async () => docs.filter(needsFlag).slice(0, max).map(d => ({ _id: d._id })),
    };
    return cursor;
  };
  const updateMany = async (filter, update) => {
    const hit = docs.filter(d => filter._id.$in.includes(d._id) && needsFlag(d));
    hit.forEach(d => Object.assign(d, update.$set));
    return { acknowledged: true, modifiedCount: hit.length };
  };
  return { collection: () => ({ find, updateMany }) };
}

describe('quarantine backfill (unit)', () => {
  it('previews, applies in bounded runs, and reruns as a no-op', async () => {
    const docs = [
      { _id: 1, legacy_state: { quarantine_reason: 'key_leaked' } },
      { _id: 2, legacy_state: { last_reason: 'key_revoked' } },
      { _id: 3, legacy_state: { quarantine_reason: null } },
    ];
    const db = fixture(docs);
    await expect(backfillQuarantinedCredentials(db))
      .resolves.toEqual({ status: 'ready', matched: 2, updated: 0, more: false });
    expect(docs.some(d => d.quarantined)).toBe(false);
    await expect(backfillQuarantinedCredentials(db, { apply: true, limit: 1 }))
      .resolves.toMatchObject({ matched: 1, updated: 1, more: true });
    await expect(backfillQuarantinedCredentials(db, { apply: true }))
      .resolves.toMatchObject({ matched: 1, updated: 1, more: false });
    await expect(backfillQuarantinedCredentials(db, { apply: true }))
      .resolves.toMatchObject({ matched: 0, updated: 0 });
    expect(docs[2]).not.toHaveProperty('quarantined');
  });

  it('rejects an unbounded limit', async () => {
    await expect(backfillQuarantinedCredentials(fixture([]), { limit: 0 })).rejects.toThrow(TypeError);
    await expect(backfillQuarantinedCredentials(fixture([]), { limit: 1e9 })).rejects.toThrow(TypeError);
  });
});

const mongoUrl = process.env.GATEWAY_TEST_MONGO_URL;
describe.skipIf(!mongoUrl)('quarantine backfill (real MongoDB)', () => {
  let client;
  let db;
  beforeAll(async () => {
    const url = new URL(mongoUrl);
    if (url.hostname !== '127.0.0.1' || !url.port) throw new Error('Use a disposable loopback MongoDB');
    client = await new MongoClient(mongoUrl).connect();
    db = client.db(`backfill_test_${Date.now()}`);
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  it('flags only compromised records and never reports material', async () => {
    const material = { ciphertext: 'secret-envelope' };
    await db.collection('credentials').insertMany([
      { _id: 'a', material, legacy_state: { quarantine_reason: 'key_leaked' } },
      { _id: 'b', material, legacy_state: { last_reason: 'key_revoked' } },
      { _id: 'c', material, legacy_state: { quarantine_reason: null, status: 'cooldown' } },
      { _id: 'd', material, quarantined: true, legacy_state: { quarantine_reason: 'key_leaked' } },
    ]);
    const preview = await backfillQuarantinedCredentials(db);
    expect(preview).toEqual({ status: 'ready', matched: 2, updated: 0, more: false });
    const first = await backfillQuarantinedCredentials(db, { apply: true, limit: 1 });
    expect(first).toMatchObject({ matched: 1, updated: 1, more: true });
    const second = await backfillQuarantinedCredentials(db, { apply: true });
    expect(second).toMatchObject({ matched: 1, updated: 1, more: false });
    expect(JSON.stringify([preview, first, second])).not.toContain('secret-envelope');
    const flagged = await db.collection('credentials').find({ quarantined: true }).project({ _id: 1 }).toArray();
    expect(flagged.map(d => d._id).sort()).toEqual(['a', 'b', 'd']);
    await expect(backfillQuarantinedCredentials(db, { apply: true }))
      .resolves.toMatchObject({ matched: 0, updated: 0 });
  });
});
