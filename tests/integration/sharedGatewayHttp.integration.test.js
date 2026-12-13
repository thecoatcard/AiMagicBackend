import { randomBytes, randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config.js';
import { closeDb, getDb } from '../../src/db/client.js';
import { createEncryptedCredential } from '../../src/db/credentials.js';
import { gatewayQuotaJournal } from '../../src/db/gatewayQuotaJournal.js';
import { generateApiKey, hashApiKey } from '../../src/developer/apiKeys.js';
import { ensureGatewayExecutionIndexes } from '../../src/gateway/executionIndexes.js';
import { flushFastFinishes } from '../../src/gateway/fast/executeFastRequest.js';
import { keyRing } from '../../src/gateway/fast/keyRing.js';
import { sharedAccountQuotaKey } from '../../src/gateway/sharedAccountQuota.js';
import { enableGatewayQuotaRecovery } from '../../src/redis/gatewayReservation.js';
import { clearSystemConfigCache } from '../../src/redis/systemConfig.js';
import { developerApiRoutes } from '../../src/routes/developerApi.js';
import { gatewayInferenceRoutes } from '../../src/routes/gatewayInference.js';

let redis;
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => redis }));

const redisUrl = process.env.GATEWAY_TEST_REDIS_URL;
const mongoUrl = process.env.GATEWAY_SHARED_TEST_MONGO_URL;

function loopbackFixture(raw, protocol) {
  const url = new URL(raw);
  if (url.protocol !== protocol || url.hostname !== '127.0.0.1' || !url.port) {
    throw new Error('Shared gateway tests require dedicated local fixtures with explicit ports');
  }
}

describe.skipIf(!redisUrl || !mongoUrl)('shared quota across HTTP app and Developer API routes', () => {
  const saved = { ...config };
  const accountEmail = 'pilot@example.test';
  const dbName = 'aimagic_shared_test_' + randomUUID().replaceAll('-', '');
  let app;
  let db;
  let disableRecovery;
  let apiKey;
  let credentialId;
  const fakeChat = vi.fn(async () => ({ status: 'SUCCEEDED', value: 'fixture reply' }));
  const fakeEmbed = vi.fn(async () => ({ status: 'SUCCEEDED', value: { embeddings: [[0.1, 0.2]] } }));

  function prepared(profile, dispatch) {
    return {
      credentialId, maxProviderMs: 1_000, dispatch,
      reservation: {
        limits: profile.limits, units: { requests: 1, tokens: 5, concurrent: 1 },
        quotaTtlSeconds: 3600, leaseTtlSeconds: 15,
      },
    };
  }

  beforeAll(async () => {
    loopbackFixture(redisUrl, 'redis:');
    loopbackFixture(mongoUrl, 'mongodb:');
    Object.assign(config, {
      mongodbUri: mongoUrl, mongodbName: dbName, developerApiEnabled: true, developerApiPublic: false,
      developerKeyPepper: randomBytes(48).toString('base64url'),
      credentialKmsActiveKeyId: 'fixture', credentialKmsActiveKeyBase64: randomBytes(32).toString('base64'),
      credentialKmsPreviousKeysJson: '{}', gatewaySharedPoolMode: 'shadow', fastPathFor: () => false,
    });
    // ioredis uses the database in the URL before the options object. Keep
    // fixture overrides and flushdb isolated from the developer API in DB 9.
    redis = new Redis(new URL('/11', redisUrl).href, { connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null });
    await redis.ping();
    await redis.flushdb();
    clearSystemConfigCache();
    await redis.hset('system:config', 'developer_api_hourly_requests', '2', 'developer_api_hourly_tokens', '15');
    db = await getDb();
    await ensureGatewayExecutionIndexes();
    const credential = await createEncryptedCredential({
      material: 'local-fixture-provider-key', scope: { products: ['api', 'flow'] },
    });
    credentialId = credential.credential_id;
    await keyRing.refreshApi();
    disableRecovery = enableGatewayQuotaRecovery(gatewayQuotaJournal);
    apiKey = generateApiKey();
    const keyHash = hashApiKey(apiKey);
    const record = {
      keyId: randomUUID(), accountEmail, scopes: ['chat', 'embeddings'], revoked: false,
      account: { plan: 'premium', role: 'user', status: 'active', developerApiAccess: true, premiumExpiresAt: null },
    };
    app = Fastify();
    app.register(developerApiRoutes, {
      prefix: '/api/v1', lookupKey: async digest => digest === keyHash ? record : undefined,
      gateway: {
        prepare: async ({ profile }) => prepared(profile, fakeChat),
        prepareEmbed: async ({ profile }) => prepared(profile, fakeEmbed),
      },
    });
    app.register(async scope => {
      scope.addHook('preHandler', async request => {
        // Synthetic installation identity, confined to this loopback fixture.
        request.user = { email: accountEmail, product: 'flow', sessionVersion: 'v2',
          installationId: request.headers['x-fixture-installation'] };
      });
      scope.register(gatewayInferenceRoutes, { prepare: async ({ profile }) => prepared(profile, fakeChat) });
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await flushFastFinishes();
    disableRecovery?.();
    if (db?.databaseName === dbName) await db.dropDatabase();
    await closeDb();
    redis?.disconnect();
    clearSystemConfigCache();
    Object.assign(config, saved);
  });

  function appChat(id, installation = 'flow-fixture-one') {
    return app.inject({ method: 'POST', url: '/v1/ai/generate',
      headers: { 'idempotency-key': id, 'x-fixture-installation': installation },
      payload: { operation: 'flow_cleanup', model: 'text_fast', input: { text: 'fixture prompt' } },
    });
  }

  function apiCall(path, id, payload) {
    return app.inject({ method: 'POST', url: '/api/v1/' + path,
      headers: { 'idempotency-key': id, authorization: 'Bearer ' + apiKey }, payload,
    });
  }

  it('records mixed traffic in shadow, then enforces the same counters and owner switches', async () => {
    expect((await appChat('app-1')).statusCode).toBe(200);
    expect((await apiCall('chat/completions', 'api-1', {
      model: 'aimagic-fast', messages: [{ role: 'user', content: 'fixture prompt' }],
    })).statusCode).toBe(200);
    await flushFastFinishes();
    expect(await redis.get(sharedAccountQuotaKey(accountEmail))).toMatch(/^\d+,2,10$/);

    config.gatewaySharedPoolMode = 'enforce';
    const embedding = { model: 'aimagic-embed', input: 'fixture text' };
    const denied = await apiCall('embeddings', 'api-2', embedding);
    expect(denied.statusCode).toBe(429);
    expect(denied.headers['x-ratelimit-remaining-tokens']).toBe('5');

    await redis.hset('system:config', 'developer_api_hourly_requests_enabled', '0');
    clearSystemConfigCache();
    expect((await apiCall('embeddings', 'api-2', embedding)).statusCode).toBe(200);
    await flushFastFinishes();
    expect((await appChat('app-2', 'flow-fixture-two')).statusCode).toBe(429);

    await redis.hset('system:config', 'developer_api_hourly_tokens_enabled', '0');
    clearSystemConfigCache();
    expect((await appChat('app-3', 'flow-fixture-two')).statusCode).toBe(200);
    expect(await redis.get(sharedAccountQuotaKey(accountEmail))).toMatch(/^\d+,4,20$/);
    expect(fakeChat).toHaveBeenCalledTimes(3);
    expect(fakeEmbed).toHaveBeenCalledTimes(1);
  });
});
