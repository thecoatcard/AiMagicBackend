import { describe, expect, it, vi } from 'vitest';
import { decryptCredentialMaterial } from '../../src/credentials/envelope.js';
import { createEnvironmentKeyProvider } from '../../src/credentials/environmentKeyProvider.js';
import { stageLegacyCredentials } from '../../src/credentials/stageLegacyCredentials.js';

const keyProvider = createEnvironmentKeyProvider({
  keyId: 'staging-test',
  base64Key: Buffer.alloc(32, 9).toString('base64'),
});

function fixture(rows) {
  const records = [];
  const destination = {
    createIndex: vi.fn(async () => 'test-index'),
    findOne: vi.fn(async filter => records.find(record =>
      record.metadata.fingerprint === filter['metadata.fingerprint']) ?? null),
    insertOne: vi.fn(async record => {
      if (records.some(existing => existing.metadata.fingerprint === record.metadata.fingerprint)) {
        throw Object.assign(new Error('duplicate'), { code: 11000 });
      }
      records.push(record);
      return { acknowledged: true };
    }),
  };
  const db = { collection: name => ({
    api_keys: { find: () => rows },
    credentials: destination,
  })[name] };
  return { db, destination, records };
}

describe('legacy credential staging', () => {
  it('previews without writes, encrypts and quarantines copies, and reruns safely', async () => {
    const material = 'fixture-provider-key-one';
    const { db, destination, records } = fixture([
      { key: material, status: 'disabled', last_reason: 'key_revoked' },
      { key: 'fixture-provider-key-two', status: 'cooldown', cooldown_until: new Date(0) },
    ]);

    await expect(stageLegacyCredentials(db, { keyProvider }))
      .resolves.toMatchObject({ status: 'ready', pending: 2, staged: 0 });
    expect(destination.createIndex).not.toHaveBeenCalled();
    expect(destination.insertOne).not.toHaveBeenCalled();

    const report = await stageLegacyCredentials(db, { keyProvider, apply: true });
    expect(report).toMatchObject({ status: 'ready', staged: 2, reused: 0 });
    expect(destination.insertOne.mock.calls[0][1]).toEqual({ writeConcern: { w: 'majority' } });
    expect(records[0]).toMatchObject({
      state: 'staged', legacy_state: { status: 'disabled', quarantine_reason: 'key_revoked' },
    });
    expect(records[1]).toMatchObject({
      state: 'staged', legacy_state: { status: 'cooldown', cooldown_until: new Date(0) },
    });
    expect(records[0].quarantined).toBe(true);
    expect(records[1]).not.toHaveProperty('quarantined');
    expect(JSON.stringify({ records, report })).not.toContain(material);
    await expect(decryptCredentialMaterial(records[0], keyProvider)).resolves.toBe(material);
    await expect(stageLegacyCredentials(db, { keyProvider, apply: true }))
      .resolves.toMatchObject({ status: 'ready', staged: 0, reused: 2 });
  });

  it('refuses duplicate source records before touching the destination', async () => {
    const row = { key: 'fixture-provider-key-duplicate', status: 'active' };
    const { db, destination } = fixture([row, { ...row, status: 'disabled' }]);
    await expect(stageLegacyCredentials(db, { keyProvider, apply: true }))
      .resolves.toMatchObject({ status: 'blocked', duplicates: 1, staged: 0 });
    expect(destination.createIndex).not.toHaveBeenCalled();
    expect(destination.insertOne).not.toHaveBeenCalled();
  });

  it('never overwrites an active record or a staged copy with stale legacy state', async () => {
    const row = { key: 'fixture-provider-key-three', status: 'active' };
    const { db, destination, records } = fixture([row]);
    await stageLegacyCredentials(db, { keyProvider, apply: true });
    row.status = 'disabled';
    await expect(stageLegacyCredentials(db, { keyProvider, apply: true }))
      .resolves.toMatchObject({ status: 'blocked', conflicts: 1, staged: 0 });
    expect(records[0].legacy_state.status).toBe('active');
    records[0].state = 'active';
    await expect(stageLegacyCredentials(db, { keyProvider }))
      .resolves.toMatchObject({ status: 'blocked', conflicts: 1 });
    expect(destination.insertOne).toHaveBeenCalledOnce();
  });

  it('resumes after an interrupted batch and reuses an identical competing insert', async () => {
    const { db, destination, records } = fixture([
      { key: 'fixture-provider-key-four', status: 'active' },
      { key: 'fixture-provider-key-five', status: 'disabled' },
    ]);
    const insertOne = destination.insertOne.getMockImplementation();
    destination.insertOne
      .mockImplementationOnce(insertOne)
      .mockRejectedValueOnce(new Error('store offline'));
    await expect(stageLegacyCredentials(db, { keyProvider, apply: true })).rejects.toThrow('store offline');
    expect(records).toHaveLength(1);

    destination.insertOne.mockImplementationOnce(async record => {
      await insertOne(record);
      throw Object.assign(new Error('duplicate'), { code: 11000 });
    });
    await expect(stageLegacyCredentials(db, { keyProvider, apply: true }))
      .resolves.toMatchObject({ status: 'ready', staged: 0, reused: 2 });
  });

  it('copies valid stats and probe history, drops malformed values, and ignores later runtime stats', async () => {
    const at = new Date(1000);
    const { db, records } = fixture([
      {
        key: 'fixture-provider-key-six', status: 'active',
        stats: { calls: 5, success: 4, fail: 1, extra: 9 },
        last_test: { ok: true, status: 200, reason: 'ok', model: 'm1', latency_ms: 12, at, key: 'leak' },
      },
      {
        key: 'fixture-provider-key-seven', status: 'active',
        stats: { calls: -1, success: 1.5, fail: '2' }, last_test: 'bad',
      },
      { key: 'fixture-provider-key-eight', status: 'active', stats: [1, 2], last_test: [] },
    ]);
    const report = await stageLegacyCredentials(db, { keyProvider, apply: true });
    expect(report).toMatchObject({ status: 'ready', staged: 3 });
    expect(records[0].legacy_state.stats).toEqual({ calls: 5, success: 4, fail: 1 });
    expect(records[0].legacy_state.last_test)
      .toEqual({ ok: true, status: 200, reason: 'ok', model: 'm1', latency_ms: 12, at });
    expect(records[1].legacy_state).not.toHaveProperty('stats');
    expect(records[1].legacy_state).not.toHaveProperty('last_test');
    expect(records[2].legacy_state).not.toHaveProperty('stats');
    expect(records[2].legacy_state).not.toHaveProperty('last_test');

    records[0].legacy_state.stats.calls = 50;
    records[0].legacy_state.last_test = { ok: false };
    await expect(stageLegacyCredentials(db, { keyProvider, apply: true }))
      .resolves.toMatchObject({ status: 'ready', staged: 0, reused: 3, conflicts: 0 });
  });
});
