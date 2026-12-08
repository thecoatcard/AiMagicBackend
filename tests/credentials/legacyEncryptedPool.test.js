import { Readable } from 'node:stream';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockRedis } from '../helpers/mocks.js';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const RAW = 'AIzaSyRawProviderKeyForTestOnly1234567890';

const { mockDb, mockPool, collections } = vi.hoisted(() => {
  const collections = {};
  const make = () => ({
    findOne: vi.fn(), find: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([]) })),
    updateOne: vi.fn().mockResolvedValue({}), deleteOne: vi.fn().mockResolvedValue({}),
  });
  return {
    collections,
    mockDb: { collection: vi.fn(name => (collections[name] ??= make())) },
    mockPool: { instance: null },
  };
});
const mockRedis = createMockRedis();

vi.mock('../../src/config.js', () => ({
  config: { legacyCredentialMode: 'encrypted', requestTimeoutMs: 30000, geminiKeys: ['should-not-seed'] },
}));
vi.mock('../../src/db/client.js', () => ({ getDb: vi.fn().mockResolvedValue(mockDb) }));
vi.mock('../../src/db/credentials.js', async importOriginal => ({
  ...await importOriginal(),
  getLegacyCredentialMaterial: vi.fn(),
}));
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => mockRedis }));
vi.mock('../../src/services/notifications.js', () => ({ notifyAdminKeyPoolLow: vi.fn() }));
vi.mock('undici', () => ({
  Pool: vi.fn().mockImplementation(function () {
    mockPool.instance = this;
    this.request = vi.fn();
  }),
}));

import { getLegacyCredentialMaterial, LEGACY_POOL_FILTER } from '../../src/db/credentials.js';
import { upsertApiKey, removeApiKey, getAllApiKeys, getApiKey, recordKeyTest, incrementApiKeyStats } from '../../src/db/apiKeys.js';
import { isLegacyCredentialId, resolveLegacyProviderKey } from '../../src/credentials/legacyProviderKey.js';
import { addKey, seedKeysFromEnv, getKey, cooldownKey, disableKey, evictUnavailableKey, removeKey, restoreExpiredKeys, clearAllCooldowns, syncApiKeysWithDb } from '../../src/redis/keyPool.js';
import { GATEWAY_CAPABILITY_PROFILES } from '../../src/gateway/capabilityPolicy.js';
import { createKeyRing } from '../../src/gateway/fast/keyRing.js';
import { createGatewayWiring } from '../../src/gateway/gatewayWiring.js';
import { batchEmbedContents, embedContent, generateContent, streamGenerateContent } from '../../src/services/gemini.js';

beforeEach(() => {
  vi.clearAllMocks();
  for (const name of Object.keys(collections)) delete collections[name];
});

describe('encrypted legacy credential store', () => {
  const scope = { credential_id: ID, ...LEGACY_POOL_FILTER };

  it('writes state to the encrypted record and never to api_keys', async () => {
    await upsertApiKey(ID, { status: 'disabled', reason: 'key_invalid' });
    expect(collections.api_keys).toBeUndefined();
    expect(collections.credentials.updateOne).toHaveBeenCalledWith(
      scope,
      { $set: expect.objectContaining({ 'legacy_state.status': 'disabled', 'legacy_state.last_reason': 'key_invalid' }) },
      expect.any(Object),
    );
    expect(collections.credentials.updateOne.mock.calls[0][2]).not.toHaveProperty('upsert');
  });

  it('retires a removed credential from the legacy pool only, without deleting ciphertext or disabling the gateway', async () => {
    await removeApiKey(ID);
    expect(collections.credentials.deleteOne).not.toHaveBeenCalled();
    const set = collections.credentials.updateOne.mock.calls[0][1].$set;
    expect(set).toMatchObject({ 'legacy_state.status': 'removed', legacy_removed_at: expect.any(Date) });
    expect(set).not.toHaveProperty('state');
    expect(LEGACY_POOL_FILTER['legacy_state.status']).toEqual({ $ne: 'removed' });
  });

  it('flags leaked and revoked credentials as quarantined for the gateway, but not weaker failures', async () => {
    await upsertApiKey(ID, { status: 'disabled', reason: 'key_leaked' });
    await upsertApiKey(ID, { status: 'disabled', reason: 'key_revoked' });
    await upsertApiKey(ID, { status: 'disabled', reason: 'key_invalid' });
    await upsertApiKey(ID, { status: 'cooldown', reason: '429_rate_limit' });
    const sets = collections.credentials.updateOne.mock.calls.map(call => call[1].$set);
    expect(sets[0]).toMatchObject({ quarantined: true, 'legacy_state.last_reason': 'key_leaked' });
    expect(sets[1]).toMatchObject({ quarantined: true });
    expect(sets[2]).not.toHaveProperty('quarantined');
    expect(sets[3]).not.toHaveProperty('quarantined');
  });

  it('returns pool rows keyed by credential ID with quarantine reasons preserved', async () => {
    collections.credentials = {
      find: vi.fn(() => ({
        toArray: vi.fn().mockResolvedValue([{
          credential_id: ID,
          legacy_state: { status: 'disabled', cooldown_until: null, quarantine_reason: 'key_leaked' },
        }]),
      })),
      findOne: vi.fn().mockResolvedValue({ credential_id: ID, legacy_state: { status: 'active' } }),
      updateOne: vi.fn(),
    };
    expect(await getAllApiKeys()).toEqual([expect.objectContaining({ key: ID, status: 'disabled', last_reason: 'key_leaked' })]);
    expect(collections.credentials.find.mock.calls[0][1].projection).not.toHaveProperty('material');
    expect(await getApiKey(ID)).toMatchObject({ key: ID, status: 'active' });
  });

  it('records probe results and stats under legacy_state', async () => {
    await recordKeyTest(ID, { ok: true, status: 200, reason: null, model: 'm', latencyMs: 5 });
    await incrementApiKeyStats(ID, { calls: 1, fail: 1 });
    const [, probe] = collections.credentials.updateOne.mock.calls[0];
    expect(probe.$set['legacy_state.last_test']).toMatchObject({ ok: true, status: 200, latency_ms: 5 });
    const [, stats] = collections.credentials.updateOne.mock.calls[1];
    expect(stats.$inc).toEqual({ 'legacy_state.stats.calls': 1, 'legacy_state.stats.fail': 1 });
  });
});

describe('transport key resolution', () => {
  it('decrypts only credential IDs and passes other keys through', async () => {
    getLegacyCredentialMaterial.mockResolvedValue(RAW);
    expect(isLegacyCredentialId(ID)).toBe(true);
    expect(isLegacyCredentialId('AIzaLeasedGatewayKey')).toBe(false);
    expect(await resolveLegacyProviderKey(ID)).toBe(RAW);
    expect(await resolveLegacyProviderKey('AIzaLeasedGatewayKey')).toBe('AIzaLeasedGatewayKey');
    expect(getLegacyCredentialMaterial).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the credential is not in the legacy pool', async () => {
    getLegacyCredentialMaterial.mockResolvedValue(null);
    await expect(resolveLegacyProviderKey(ID)).rejects.toMatchObject({ code: 'CREDENTIAL_UNAVAILABLE' });
  });

  it('sends the decrypted key to the provider and never the ID', async () => {
    getLegacyCredentialMaterial.mockResolvedValue(RAW);
    mockPool.instance.request.mockResolvedValue({ statusCode: 200, body: { json: async () => ({}) } });
    await generateContent(ID, 'model', 'hello', { keyIsMaterial: true });
    await streamGenerateContent(ID, 'model', 'hello');
    await embedContent(ID, 'model', 'hello');
    await batchEmbedContents(ID, 'model', ['hello', 'world']);
    expect(getLegacyCredentialMaterial).toHaveBeenCalledTimes(4);
    expect(mockPool.instance.request.mock.calls.map(([call]) => call.headers['x-goog-api-key'])).toEqual([RAW, RAW, RAW, RAW]);
  });

  it('does not call the provider when decryption fails', async () => {
    getLegacyCredentialMaterial.mockRejectedValue(Object.assign(new Error('kms down'), { code: 'CREDENTIAL_KMS_UNAVAILABLE' }));
    await expect(generateContent(ID, 'model', 'hello')).rejects.toMatchObject({ code: 'CREDENTIAL_KMS_UNAVAILABLE' });
    expect(mockPool.instance.request).not.toHaveBeenCalled();
  });
});

describe('Developer API transport with cached credential material', () => {
  const credentialId = '406a6935-2393-4ff1-a5d0-721d351fda86';
  const dimensions = GATEWAY_CAPABILITY_PROFILES.api.api_embed.embed.dimensions;
  const vector = Array(dimensions).fill(0);
  const textResult = { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'fixture response' }] } }] };
  const textInput = { text: 'fixture prompt' };

  it.each([
    { prepare: 'prepare', operation: 'api_generate', model: 'text_fast', input: textInput, data: textResult, path: ':generateContent' },
    { prepare: 'prepareStream', operation: 'api_chat', model: 'text_fast', input: textInput, data: textResult, path: ':streamGenerateContent?alt=sse' },
    { prepare: 'prepareEmbed', operation: 'api_embed', model: 'embed_default', input: { texts: ['one'] },
      data: { embedding: { values: vector } }, path: ':embedContent' },
    { prepare: 'prepareEmbed', operation: 'api_embed', model: 'embed_default', input: { texts: ['one', 'two'] },
      data: { embeddings: [{ values: vector }, { values: vector }] }, path: ':batchEmbedContents' },
  ])('passes UUID-shaped material through $path without a legacy lookup', async ({ prepare, operation, model, input, data, path }) => {
    const listIds = vi.fn(async product => product === 'api' ? [credentialId] : []);
    const loadMaterial = vi.fn(async () => ID);
    const ring = createKeyRing({ listIds, loadMaterial });
    await ring.refreshApi();
    getLegacyCredentialMaterial.mockResolvedValue(RAW);
    const streaming = prepare === 'prepareStream';
    const frame = streaming ? 'data: ' + JSON.stringify(data) + '\n\n' : JSON.stringify(data);
    mockPool.instance.request.mockResolvedValueOnce({ statusCode: 200, body: Readable.from([Buffer.from(frame)]) });

    const wiring = createGatewayWiring({ ring });
    const prepared = await wiring[prepare]({
      profile: GATEWAY_CAPABILITY_PROFILES.api[operation],
      user: { product: 'api', email: 'fixture@example.invalid' },
      input: { operation, model, input },
    });
    expect(prepared.credentialId).toBe(credentialId);
    const dispatch = streaming ? prepared.createDispatch({ start: vi.fn(), delta: vi.fn() }) : prepared.dispatch;
    const signal = new AbortController().signal;
    const result = await dispatch({ credentialId, credentialKey: ring.cachedMaterial(credentialId), signal });
    expect(result.status).toBe('SUCCEEDED');
    expect(mockPool.instance.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      path: expect.stringContaining(path), headers: expect.objectContaining({ 'x-goog-api-key': ID }),
    }));
    expect(getLegacyCredentialMaterial).not.toHaveBeenCalled();
    expect(listIds).toHaveBeenCalledExactlyOnceWith('api');
    expect(loadMaterial).toHaveBeenCalledExactlyOnceWith(credentialId);

    const withoutMaterial = await dispatch({ credentialId, signal });
    expect(withoutMaterial.status).toBe('FAILED');
    expect(mockPool.instance.request).toHaveBeenCalledOnce();
    expect(mockDb.collection).not.toHaveBeenCalled();
  });
});

describe('encrypted Redis pool', () => {
  it('uses its own namespace so legacy raw-key lists stay untouched', async () => {
    mockRedis.rpoplpush.mockResolvedValue(ID);
    expect(await getKey()).toBe(ID);
    expect(mockRedis.rpoplpush).toHaveBeenCalledWith('gemini_creds', 'gemini_creds');
  });

  it('refuses raw key imports and environment reseeding', async () => {
    await expect(addKey(RAW)).rejects.toMatchObject({ code: 'RAW_KEY_IMPORT_DISABLED' });
    await seedKeysFromEnv(['should-not-seed']);
    expect(mockRedis.eval).not.toHaveBeenCalled();
  });
});

describe('legacy decrypt lookup', () => {
  it('refuses disabled, removed and quarantined records but allows cooldown', async () => {
    const real = await vi.importActual('../../src/db/credentials.js');
    collections.credentials = { findOne: vi.fn().mockResolvedValue(null) };
    await expect(real.getLegacyCredentialMaterial(ID)).resolves.toBeNull();
    const filter = collections.credentials.findOne.mock.calls[0][0];
    expect(filter).toMatchObject({ credential_id: ID, quarantined: { $ne: true } });
    expect(filter['legacy_state.status']).toEqual({ $nin: ['disabled', 'removed'] });
    expect(filter['legacy_state.status'].$nin).not.toContain('cooldown');
    expect(filter.state).toEqual({ $in: ['staged', 'active'] });
  });
});

describe('encrypted pool removal guards', () => {
  const OTHER = '1a2b3c4d-0000-4000-8000-00000000abcd';
  const alias = id => expect.stringMatching(new RegExp(`^${id.slice(0, 4)}\u2026[0-9a-f]{6}\u2026${id.slice(-4)}$`));

  beforeEach(() => { mockRedis.hmget = vi.fn().mockResolvedValue([]); });

  it('guards cooldown with the reverse map so a removed ID is not re-added', async () => {
    await cooldownKey(ID, 1000, '429_rate_limit');
    const [script, numKeys, active, cooldown, reverse, id, , aliasArg] = mockRedis.eval.mock.calls[0];
    expect(script).toContain("HGET', KEYS[3], ARGV[#ARGV]");
    expect([numKeys, active, cooldown, reverse, id]).toEqual([3, 'gemini_creds', 'gemini_creds_cooldown', 'gemini_creds_reverse', ID]);
    expect(aliasArg).toEqual(alias(ID));
  });

  it('guards disable the same way', async () => {
    mockRedis.hget.mockResolvedValue(ID);
    await disableKey(ID, 'key_leaked');
    expect(mockRedis.eval.mock.calls[0][0]).toContain('KEYS[3]');
    expect(mockRedis.eval.mock.calls[0][1]).toBe(3);
  });

  it('removes from Redis before touching the database', async () => {
    mockRedis.hget.mockResolvedValue(ID);
    expect(await removeKey('0f8f\u2026abcdef\u2026950e')).toEqual({ removed: true });
    const dbOrder = collections.credentials.updateOne.mock.invocationCallOrder[0];
    expect(mockRedis.hdel.mock.invocationCallOrder[0]).toBeLessThan(dbOrder);
    expect(mockRedis.lrem.mock.invocationCallOrder[0]).toBeLessThan(dbOrder);
    expect(collections.credentials.updateOne.mock.calls[0][1].$set).toMatchObject({ 'legacy_state.status': 'removed' });
  });

  it('evicts an unavailable ID from Redis only', async () => {
    await evictUnavailableKey(ID);
    expect(mockRedis.hdel).toHaveBeenCalledWith('gemini_creds_reverse', alias(ID));
    expect(mockRedis.lrem).toHaveBeenCalledWith('gemini_creds', 0, ID);
    expect(mockRedis.zrem).toHaveBeenCalledWith('gemini_creds_cooldown', ID);
    expect(collections.credentials).toBeUndefined();
  });

  it('drops cooldown entries missing from the reverse map before restoring', async () => {
    mockRedis.zrangebyscore.mockResolvedValue([ID, OTHER]);
    mockRedis.hmget.mockResolvedValue([ID, null]);
    for (const restore of [restoreExpiredKeys, clearAllCooldowns]) {
      mockRedis.zrem.mockClear();
      await restore();
      expect(mockRedis.zrem).toHaveBeenCalledWith('gemini_creds_cooldown', OTHER);
    }
  });

  it('clears Redis state when no legacy credential is left in the database', async () => {
    expect(await syncApiKeysWithDb()).toBe(true);
    expect(mockRedis.del).toHaveBeenCalledWith('gemini_creds', 'gemini_creds_cooldown', 'gemini_creds_reverse');
  });
});
