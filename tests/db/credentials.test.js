import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptCredentialMaterial } from '../../src/credentials/envelope.js';
import { createEnvironmentKeyProvider, createEnvironmentKeyRing } from '../../src/credentials/environmentKeyProvider.js';

const state = vi.hoisted(() => ({ credentials: [] }));
const db = vi.hoisted(() => {
  const same = (item, filter) => Object.entries(filter).every(([key, value]) =>
    value && typeof value === 'object' && '$ne' in value ? item[key] !== value.$ne : item[key] === value);
  const collection = {
    insertOne: vi.fn(async record => {
      if (state.credentials.some(item => item.credential_id === record.credential_id || item.metadata.fingerprint === record.metadata.fingerprint)) {
        const error = new Error('duplicate key'); error.code = 11000; throw error;
      }
      state.credentials.push({ ...record });
      return { insertedId: record.credential_id };
    }),
    findOne: vi.fn(async filter => state.credentials.find(item => same(item, filter)) ?? null),
    findOneAndUpdate: vi.fn(),
    aggregate: vi.fn(),
    countDocuments: vi.fn(async () => 0),
    updateOne: vi.fn(async (filter, update) => {
      const record = state.credentials.find(item => same(item, filter));
      if (!record) return { acknowledged: true, modifiedCount: 0 };
      Object.assign(record, update.$set);
      return { acknowledged: true, modifiedCount: 1 };
    }),
    createIndex: vi.fn().mockResolvedValue('ok'),
  };
  return { collection: vi.fn(name => {
    if (name !== 'credentials') throw new Error(`Unexpected collection ${name}`);
    return collection;
  }) };
});

vi.mock('../../src/db/client.js', () => ({ getDb: vi.fn(async () => db) }));

import {
  acquireGatewayCredential,
  createEncryptedCredential,
  disableCredential,
  cooldownCredential,
  confirmCredentialHealth,
  ensureCredentialIndexes,
  getGatewayKeyHealthCounts,
  quarantineCredential,
  getActiveCredentialMaterial,
  getGatewayCredentialLeaseRemainingMs,
  releaseGatewayCredential,
  rotateCredentialWrappingKeys,
} from '../../src/db/credentials.js';

const provider = () => createEnvironmentKeyProvider({ keyId: 'local-v1', base64Key: Buffer.alloc(32, 4).toString('base64') });

beforeEach(() => {
  state.credentials.length = 0;
  vi.clearAllMocks();
});

describe('encrypted credential repository', () => {
  it('persists no plaintext and decrypts only for an active credential lookup', async () => {
    const record = await createEncryptedCredential({ material: 'AIza-secret', scope: { products: ['web'] } }, { keyProvider: provider() });
    expect(JSON.stringify(state.credentials[0])).not.toContain('AIza-secret');
    await expect(getActiveCredentialMaterial(record.credential_id, { keyProvider: provider() })).resolves.toBe('AIza-secret');
  });

  it('denies a quarantined credential even though its state is still active', async () => {
    const record = await createEncryptedCredential({ material: 'AIza-secret' }, { keyProvider: provider() });
    state.credentials[0].quarantined = true;
    await expect(getActiveCredentialMaterial(record.credential_id, { keyProvider: provider() })).resolves.toBeNull();
  });

  it('denies a disabled credential before attempting decryption', async () => {
    const record = await createEncryptedCredential({ material: 'AIza-secret' }, { keyProvider: provider() });
    await expect(disableCredential(record.credential_id)).resolves.toBe(true);
    await expect(getActiveCredentialMaterial(record.credential_id, { keyProvider: provider() })).resolves.toBeNull();
  });

  it('creates uniqueness and state indexes without a retention TTL', async () => {
    await ensureCredentialIndexes();
    const calls = db.collection('credentials').createIndex.mock.calls;
    expect(calls).toContainEqual([{ credential_id: 1 }, { unique: true }]);
    expect(calls).toContainEqual([{ owner: 1, kind: 1, state: 1, 'scope.products': 1, credential_id: 1 }]);
    expect(calls.some(([, options]) => options?.expireAfterSeconds !== undefined)).toBe(false);
  });
});

describe('gateway credential leases', () => {
  const credentialId = 'c6e96d60-fd57-45d5-9fd1-f0ac11cc6f29';
  const leaseToken = '7abae3ea-1219-4fc4-b3c5-286f21d00dee';
  const lease = { credentialId, leaseToken, product: 'web' };
  const collection = db.collection('credentials');
  const scope = { owner: 'platform', kind: 'provider_api_key', state: 'active',
    quarantined: { $ne: true }, 'scope.products': { $type: 'array', $eq: 'web' } };
  const identity = {
    credential_id: credentialId, 'gateway_lease.token': leaseToken, 'gateway_lease.product': 'web',
  };
  const majorityPrimary = { readConcern: { level: 'majority' }, readPreference: 'primary' };

  it('atomically selects an opaque ID from the explicitly scoped active pool using server time', async () => {
    collection.findOneAndUpdate.mockResolvedValueOnce({ ok: 1, value: { credential_id: credentialId } });
    const handle = await acquireGatewayCredential({ product: 'web', ttlMs: 5000 });
    expect(handle).toEqual({ credentialId, product: 'web', leaseToken: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(collection.findOneAndUpdate).toHaveBeenCalledWith(
      {
        ...scope,
        gateway_cooldown_until: { $not: { $gt: expect.any(Date) } },
        $expr: { $or: [
          { $eq: [{ $type: '$gateway_lease' }, 'missing'] },
          { $and: [
            { $eq: [{ $type: '$gateway_lease.expires_at' }, 'date'] },
            { $lte: ['$gateway_lease.expires_at', '$$NOW'] },
          ] },
        ] },
      },
      [{ $set: { gateway_lease: {
        token: handle.leaseToken, product: 'web',
        expires_at: { $dateAdd: { startDate: '$$NOW', unit: 'millisecond', amount: 5000 } },
      } } }],
      {
        sort: { credential_id: 1 },
        projection: { _id: 0, credential_id: 1 },
        writeConcern: { w: 'majority' },
        returnDocument: 'after',
        includeResultMetadata: true,
      },
    );
  });

  it('pins a requested credential, returns null for no match, and rejects unacknowledged writes', async () => {
    collection.findOneAndUpdate
      .mockResolvedValueOnce({ ok: 1, value: null })
      .mockResolvedValueOnce({ ok: 0 });
    const request = { product: 'web', ttlMs: 1000, credentialId: credentialId.toUpperCase() };
    await expect(acquireGatewayCredential(request)).resolves.toBeNull();
    expect(collection.findOneAndUpdate.mock.calls[0][0]).toMatchObject({ credential_id: credentialId });
    await expect(acquireGatewayCredential(request)).rejects.toThrow('not acknowledged');
  });

  it('does not read or decrypt for a mismatched ID and checks the exact live scoped token for a match', async () => {
    const otherId = 'd21990fc-adcf-4e24-a31f-95bae36969df';
    const keyProvider = provider();
    await expect(getActiveCredentialMaterial(otherId, { lease, keyProvider })).resolves.toBeNull();
    expect(collection.findOne).not.toHaveBeenCalled();

    collection.findOne.mockResolvedValueOnce(null);
    await expect(getActiveCredentialMaterial(credentialId, { lease, keyProvider })).resolves.toBeNull();
    expect(collection.findOne).toHaveBeenCalledWith({
      ...scope, ...identity,
      $expr: { $and: [
        { $eq: [{ $type: '$gateway_lease.expires_at' }, 'date'] },
        { $gt: ['$gateway_lease.expires_at', '$$NOW'] },
      ] },
    }, majorityPrimary);

    const encrypted = await createEncryptedCredential({ material: 'leased-secret' }, { keyProvider });
    collection.findOne.mockResolvedValueOnce(encrypted);
    await expect(getActiveCredentialMaterial(credentialId, { lease, keyProvider })).resolves.toBe('leased-secret');
  });

  it('reports remaining time conservatively from a live scoped server-time read', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValueOnce(112.5);
    collection.aggregate
      .mockReturnValueOnce({ next: async () => ({ remaining_ms: 1000 }) })
      .mockReturnValueOnce({ next: async () => null });
    try {
      await expect(getGatewayCredentialLeaseRemainingMs(lease)).resolves.toBe(987);
      await expect(getGatewayCredentialLeaseRemainingMs(lease)).resolves.toBe(0);
      expect(collection.aggregate).toHaveBeenCalledWith([
        { $match: expect.objectContaining({ ...scope, ...identity }) },
        { $project: { _id: 0, remaining_ms: { $subtract: ['$gateway_lease.expires_at', '$$NOW'] } } },
      ], majorityPrimary);
    } finally {
      now.mockRestore();
    }
  });

  it('releases only an exact token and fails closed if the write is not acknowledged', async () => {
    collection.updateOne
      .mockResolvedValueOnce({ acknowledged: true, modifiedCount: 1 })
      .mockResolvedValueOnce({ acknowledged: true, modifiedCount: 0 })
      .mockResolvedValueOnce({ acknowledged: false, modifiedCount: 0 });
    await expect(releaseGatewayCredential(lease)).resolves.toBe(true);
    await expect(releaseGatewayCredential(lease)).resolves.toBe(false);
    await expect(releaseGatewayCredential(lease)).rejects.toThrow('not acknowledged');
    expect(collection.updateOne).toHaveBeenCalledWith(
      identity,
      { $unset: { gateway_lease: '' } },
      { writeConcern: { w: 'majority' } },
    );
  });

  it('rejects invalid filters before querying Mongo', async () => {
    await expect(acquireGatewayCredential({ product: 'web', ttlMs: 0 })).rejects.toThrow('ttlMs');
    await expect(acquireGatewayCredential({ product: { $exists: true }, ttlMs: 1000 })).rejects.toThrow('product');
    await expect(releaseGatewayCredential({ ...lease, product: { $exists: true } })).rejects.toThrow('product');
    await expect(getGatewayCredentialLeaseRemainingMs({ ...lease, leaseToken: 'raw' })).rejects.toThrow('leaseToken');
    expect(collection.findOneAndUpdate).not.toHaveBeenCalled();
    expect(collection.aggregate).not.toHaveBeenCalled();
    expect(collection.updateOne).not.toHaveBeenCalled();
  });
});

describe('wrapping-key rotation', () => {
  const oldKey = Buffer.alloc(32, 4).toString('base64');
  const newKey = Buffer.alloc(32, 5).toString('base64');
  const rotatingRing = createEnvironmentKeyRing({
    activeKeyId: 'local-v2',
    activeBase64Key: newKey,
    previousKeysJson: JSON.stringify({ 'local-v1': oldKey }),
  });

  async function setup() {
    const active = await createEncryptedCredential({ material: 'test-credential-a' }, { keyProvider: provider() });
    const disabled = await createEncryptedCredential({ material: 'test-credential-b' }, { keyProvider: provider() });
    await disableCredential(disabled.credential_id);
    const records = state.credentials.map((record, index) => ({
      ...structuredClone(record), _id: index,
    }));
    // Model separate Mongo copies plus the dotted-field CAS.
    const matches = (record, filter) => Object.entries(filter).every(([path, value]) =>
      path.split('.').reduce((node, key) => node?.[key], record) === value);
    const collection = {
      find: filter => records.filter(record => matches(record, filter)).map(record => structuredClone(record)),
      countDocuments: async filter => records.filter(record => matches(record, filter)).length,
      updateOne: vi.fn(async (filter, { $set }) => {
        const record = records.find(candidate => matches(candidate, filter));
        if (!record) return { modifiedCount: 0 };
        record.material.kek_key_id = $set['material.kek_key_id'];
        record.material.wrapped_dek = $set['material.wrapped_dek'];
        record.updated_at = $set.updated_at;
        return { modifiedCount: 1 };
      }),
    };
    return { active, records, collection, rotationDb: { collection: () => collection } };
  }

  it('previews with zero writes, rewraps both states, and safely reruns after restart', async () => {
    const { active, records, collection, rotationDb } = await setup();
    const options = { fromKeyId: 'local-v1', keyProvider: rotatingRing };
    await expect(rotateCredentialWrappingKeys(rotationDb, options))
      .resolves.toEqual({ checked: 2, rotated: 0, changedConcurrently: 0, remaining: 2 });
    expect(collection.updateOne).not.toHaveBeenCalled();

    await expect(rotateCredentialWrappingKeys(rotationDb, { ...options, apply: true }))
      .resolves.toEqual({ checked: 2, rotated: 2, changedConcurrently: 0, remaining: 0 });
    expect(records[0].material).toMatchObject({
      ciphertext: active.material.ciphertext,
      auth_tag: active.material.auth_tag,
      kek_key_id: 'local-v2',
    });
    expect(records[0].key_version).toBe(active.key_version);
    expect(records[1].state).toBe('disabled');
    const newOnly = createEnvironmentKeyProvider({ keyId: 'local-v2', base64Key: newKey });
    await expect(decryptCredentialMaterial(records[0], newOnly)).resolves.toBe('test-credential-a');
    await expect(rotateCredentialWrappingKeys(rotationDb, { ...options, apply: true }))
      .resolves.toEqual({ checked: 0, rotated: 0, changedConcurrently: 0, remaining: 0 });
  });

  it('reports concurrent changes and leaves a recoverable remainder', async () => {
    const { collection, rotationDb } = await setup();
    collection.updateOne.mockResolvedValueOnce({ modifiedCount: 0 });

    await expect(rotateCredentialWrappingKeys(rotationDb, {
      fromKeyId: 'local-v1', keyProvider: rotatingRing, apply: true,
    })).resolves.toEqual({ checked: 2, rotated: 1, changedConcurrently: 1, remaining: 1 });
  });

  it('fails before writing when stored wrapping material is invalid', async () => {
    const { records, collection, rotationDb } = await setup();
    records[0].material.wrapped_dek = '';

    await expect(rotateCredentialWrappingKeys(rotationDb, {
      fromKeyId: 'local-v1', keyProvider: rotatingRing, apply: true,
    })).rejects.toMatchObject({ code: 'CREDENTIAL_KMS_INVALID_RESPONSE' });
    expect(collection.updateOne).not.toHaveBeenCalled();
  });
});

describe('gateway key health', () => {
  const collection = db.collection('credentials');

  it('quarantines a credential so the active-credential lookup denies it', async () => {
    const record = await createEncryptedCredential({ material: 'AIza-secret' }, { keyProvider: provider() });
    await expect(quarantineCredential(record.credential_id, 'KEY_LEAKED')).resolves.toBe(true);
    expect(state.credentials[0]).toMatchObject({ quarantined: true, quarantine_reason: 'KEY_LEAKED' });
    await expect(getActiveCredentialMaterial(record.credential_id, { keyProvider: provider() })).resolves.toBeNull();
    await expect(quarantineCredential('not-a-uuid', 'KEY_LEAKED')).rejects.toThrow(TypeError);
  });

  it('requires a matching durable marker or a credential already outside rotation', async () => {
    const record = await createEncryptedCredential({ material: 'fixture-credential' }, { keyProvider: provider() });
    const operation = '2a9f0f2c-9b0e-4b1e-8d5b-3f2f6f7e1a11';
    const unrelated = 'c6e96d60-fd57-45d5-9fd1-f0ac11cc6f29';
    expect(await confirmCredentialHealth(record.credential_id, operation)).toBe(false);
    state.credentials[0].gateway_health_cooldown_operation = unrelated;
    expect(await confirmCredentialHealth(record.credential_id, operation)).toBe(false);
    expect(await confirmCredentialHealth(record.credential_id, unrelated)).toBe(true);
    await quarantineCredential(record.credential_id, 'KEY_REJECTED', { operationId: operation });
    expect(await confirmCredentialHealth(record.credential_id, operation)).toBe(true);
    expect(collection.findOne).toHaveBeenLastCalledWith(expect.any(Object), expect.objectContaining({
      readConcern: { level: 'majority' }, projection: expect.not.objectContaining({ material: 1 }),
    }));
  });

  it('sets a server-time cooldown and rejects a bad duration', async () => {
    const id = 'c6e96d60-fd57-45d5-9fd1-f0ac11cc6f29';
    await cooldownCredential(id, 60_000);
    const [filter, update] = collection.updateOne.mock.calls[0];
    expect(filter).toMatchObject({ credential_id: id, owner: 'platform', kind: 'provider_api_key' });
    expect(update[0].$set.gateway_cooldown_until.$dateAdd).toMatchObject({ startDate: '$$NOW', amount: 60_000 });
    await expect(cooldownCredential(id, 0)).rejects.toThrow(TypeError);
  });

  it('reports counts only, with no ids or key material', async () => {
    collection.countDocuments.mockResolvedValueOnce(10).mockResolvedValueOnce(7).mockResolvedValueOnce(2)
      .mockResolvedValueOnce(1).mockResolvedValueOnce(3).mockResolvedValueOnce(3);
    await expect(getGatewayKeyHealthCounts()).resolves.toEqual({
      total: 10, active: 7, quarantined: 2, cooling: 1, leased: 3, free: 3,
    });
  });
});
