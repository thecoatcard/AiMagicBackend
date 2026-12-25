import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { Queue } from 'bullmq';
import { batchStatusRoutes } from '../../src/routes/queue.js';
import { createBatch, getBatch } from '../../src/db/batches.js';
import { chargeBatchUsage } from '../../src/db/batchUsageSettlement.js';
import { runBatchExecutionOnce } from '../../src/queue/batchExecution.js';
import { runBatchQueueRecovery } from '../../src/queue/batchQueueRecovery.js';
import { readBatchQueueIntent } from '../../src/db/batchQueueIntent.js';
import Redis from 'ioredis';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let mongo;
let db;
let redis;
const provider = vi.hoisted(() => ({
  generateContent: vi.fn(), embedContent: vi.fn(), batchEmbedContents: vi.fn(),
}));
vi.mock('../../src/db/client.js', () => ({ getDb: async () => db }));
vi.mock('../../src/redis/client.js', async original => ({ ...await original(), getRedis: () => redis }));
vi.mock('../../src/services/gemini.js', () => provider);
vi.mock('../../src/credentials/keyProvider.js', async () => {
  const { createEnvironmentKeyProvider } = await import('../../src/credentials/environmentKeyProvider.js');
  const keyProvider = createEnvironmentKeyProvider({
    keyId: 'local-gateway-test', base64Key: Buffer.alloc(32, 12).toString('base64'),
  });
  return { getCredentialKeyProvider: () => keyProvider };
});

import { executeGatewayRequest } from '../../src/gateway/executeGatewayRequest.js';
import { fastAdmit } from '../../src/gateway/fast/fastStore.js';
import { config } from '../../src/config.js';
import { sharedProviderPool } from '../../src/gateway/sharedProviderPool.js';
import { createGeminiTextDispatch } from '../../src/gateway/geminiTextAdapter.js';
import { createGeminiEmbedDispatch } from '../../src/gateway/geminiEmbedAdapter.js';
import { gatewayInferenceRoutes } from '../../src/routes/gatewayInference.js';
import { gatewayUsageRoutes } from '../../src/routes/gatewayUsage.js';
import {
  acquireGatewayCredential, createEncryptedCredential, disableCredential, getGatewayCredentialLeaseRemainingMs,
} from '../../src/db/credentials.js';
import { runGatewayReconciliationPage } from '../../src/gateway/gatewayReconciliationWorker.js';
import { claimAdmissionDispatch, confirmAdmissionReservation, createOrGetAdmission } from '../../src/db/admissions.js';
import { appendGatewayUsageEvent } from '../../src/db/gatewayUsageEvents.js';
import { beginProviderAttempt } from '../../src/db/providerAttempts.js';
import { getGatewayReservationRemainingMs, reserveGatewayQuota } from '../../src/redis/gatewayReservation.js';

const mongoUrl = process.env.GATEWAY_TEST_MONGO_URL;
const redisUrl = process.env.GATEWAY_TEST_REDIS_URL;
const secondaryRedisUrl = process.env.GATEWAY_TEST_FAILOVER_REDIS_URL;
const SUITE_REDIS_DB = 14;

function validateFixture(value, protocol) {
  const url = new URL(value);
  if (url.protocol !== protocol || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Set gateway test URLs to disposable loopback stores with explicit ports');
  }
}

function input() {
  return {
    request: {
      accountEmail: `gateway-fixture-${randomUUID()}@example.test`,
      installationId: randomUUID(),
      product: 'web',
      operation: 'generate',
      idempotencyKey: randomUUID(),
      payload: { prompt: 'fixture' },
    },
    reservation: {
      limits: { requests: 1, tokens: 10, concurrent: 1 },
      units: { requests: 1, tokens: 5, concurrent: 1 },
      quotaTtlSeconds: 30,
      leaseTtlSeconds: 15,
    },
    credentialId: randomUUID(),
    maxProviderMs: 1000,
  };
}

describe.skipIf(!mongoUrl || !redisUrl)('gateway execution with disposable MongoDB and Redis', () => {
  beforeAll(async () => {
    validateFixture(mongoUrl, 'mongodb:');
    validateFixture(redisUrl, 'redis:');
    mongo = new MongoClient(mongoUrl, { serverSelectionTimeoutMS: 3000 });
    await mongo.connect();
    db = mongo.db(`gateway_test_${randomUUID().replaceAll('-', '')}`);
    redis = new Redis(new URL('/' + SUITE_REDIS_DB, redisUrl).href, {
      connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null,
    });
    await redis.ping();
  });

  beforeEach(async () => {
    const collections = await db.collections();
    await Promise.all(collections.map(collection => collection.deleteMany({})));
    vi.clearAllMocks();
  });

  afterAll(async () => {
    redis?.disconnect();
    await db?.dropDatabase();
    await mongo?.close();
  });

  it.skipIf(!secondaryRedisUrl)('recovers accepted jobs after a Redis cutover without executing previously claimed jobs', async () => {
    validateFixture(secondaryRedisUrl, 'redis:');
    const secondary = new Redis(new URL('/15', secondaryRedisUrl).href, {
      connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null,
    });
    const name = 'fixture-' + randomUUID();
    const first = new Queue(name, { connection: redis });
    const next = new Queue(name, { connection: secondary });
    try {
      const batchId = randomUUID(), jobIds = [randomUUID(), randomUUID()];
      const userEmail = 'batch-recovery@example.invalid';
      const definitions = jobIds.map((requestId, index) => ({
        name: 'fixture', opts: { jobId: requestId },
        data: { requestId, batchId, userEmail, prompt_index: index, prompt: 'synthetic recovery prompt' },
      }));
      await db.collection('users').insertOne({ email: userEmail, status: 'active', usage: { total_requests: 0 } });
      await createBatch(batchId, { jobIds, userEmail, total: jobIds.length });
      await chargeBatchUsage({ batchId, userEmail, jobIds, definitions });
      await first.addBulk(definitions);
      const dispatch = vi.fn(async () => ({ text: 'synthetic result' }));
      await runBatchExecutionOnce(await first.getJob(jobIds[0]), dispatch);
      expect(await next.getJobState(jobIds[1])).toBe('unknown');
      const app = Fastify();
      try {
        app.addHook('onRequest', async request => { request.user = { email: userEmail, role: 'user' }; });
        await app.register(batchStatusRoutes, { getStatusQueue: () => { throw new Error('Fixture queue outage'); } });
        const path = '/v1/queue/batch/' + batchId;
        const during = await app.inject(path);
        expect(during.statusCode).toBe(200);
        expect(during.json().jobs).toMatchObject([
          { state: 'completed', result: { text: 'synthetic result' } },
          { state: 'waiting', code: 'BATCH_QUEUE_RECOVERING' },
        ]);
        expect((await app.inject(path + '/results/' + jobIds[0])).statusCode).toBe(200);
      } finally { await app.close(); }

      expect(await runBatchQueueRecovery({ db, queue: next })).toMatchObject({ republished: 1, handedOff: 0, retry: 0 });
      expect(await next.getJobState(jobIds[0])).toBe('unknown');
      expect(await next.getJobState(jobIds[1])).toBe('waiting');
      expect((await getBatch(batchId, userEmail)).admission_status).toBe('accepted');
      await runBatchExecutionOnce(await next.getJob(jobIds[1]), dispatch);
      const later = new Date(Date.now() + 15_000);
      expect(await runBatchQueueRecovery({ db, queue: next, now: later })).toMatchObject({ republished: 0, handedOff: 1, retry: 0 });
      expect(await readBatchQueueIntent(batchId, userEmail, { db })).toMatchObject({ state: 'handed_off' });
      expect(await db.collection('batch_queue_intents').findOne({ _id: batchId })).not.toHaveProperty('definitions');
      expect(dispatch).toHaveBeenCalledTimes(2);
    } finally {
      await Promise.all([first.close(), next.close()]);
      secondary.disconnect();
    }
  });

  it('uses one durable fence when the same scope switches between fast and normal execution', async () => {
    const fastInput = input();
    const accepted = await fastAdmit(fastInput);
    expect(accepted).toMatchObject({ status: 'created' });
    const dispatch = vi.fn();
    await expect(executeGatewayRequest({ ...fastInput, dispatch })).resolves.toMatchObject({
      status: 'replayed', requestId: accepted.requestId,
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(await db.collection('gateway_requests').countDocuments({ request_id: accepted.requestId })).toBe(1);

    const normalInput = input();
    const normal = await createOrGetAdmission(normalInput.request);
    await expect(fastAdmit(normalInput)).resolves.toMatchObject({
      status: 'replayed', requestId: normal.admission.request_id,
    });
    await expect(fastAdmit({ ...normalInput, request: { ...normalInput.request, payload: { prompt: 'changed fixture' } } }))
      .resolves.toMatchObject({ status: 'conflict', requestId: normal.admission.request_id });
  });

  it('keeps the shared Mongo lease exclusive across products and honors pool exclusions', async () => {
    const oldMode = config.gatewaySharedPoolMode;
    config.gatewaySharedPoolMode = 'enforce';
    try {
      const common = await createEncryptedCredential({ material: 'fixture-common-pool', scope: { products: ['api', 'flow'] } });
      const alternate = await createEncryptedCredential({ material: 'fixture-alternate-pool', scope: { products: ['api'] } });
      await createEncryptedCredential({ material: 'fixture-coatcard-only', scope: { products: ['coatcard'] } });
      const options = { credentialId: common.credential_id, ttlMs: 10_000, excludeIds: [alternate.credential_id] };
      const leases = await Promise.all(['flow', 'api'].map(product => sharedProviderPool.acquire({ ...options, product })));
      expect(leases.filter(Boolean)).toHaveLength(1);
      const first = leases.find(Boolean);
      expect(first).toMatchObject({ product: 'shared', credentialId: common.credential_id });
      expect(await sharedProviderPool.read(first)).toBe('fixture-common-pool');

      const substitute = await sharedProviderPool.acquire({ product: 'api', credentialId: common.credential_id, ttlMs: 10_000 });
      expect(substitute?.credentialId).toBe(alternate.credential_id);
      await sharedProviderPool.release(first);
      const current = await sharedProviderPool.acquire({ ...options, product: 'api' });
      expect(current?.credentialId).toBe(common.credential_id);
      expect(current?.leaseToken).not.toBe(first.leaseToken);
      expect(await sharedProviderPool.release(first)).toBe(false);
      expect(await sharedProviderPool.read(current)).toBe('fixture-common-pool');
      await sharedProviderPool.release(current);
      await sharedProviderPool.release(substitute);
    } finally {
      config.gatewaySharedPoolMode = oldMode;
    }
  });

  it('runs one adapter under concurrent retries and writes one final event', async () => {
    const fixture = input();
    const active = await createEncryptedCredential({
      material: 'fixture-credential-for-concurrent-retry', scope: { products: ['web'] },
    });
    fixture.credentialId = active.credential_id;
    const dispatch = vi.fn(async ({ requestId, attemptId, signal }) => {
      expect(signal.aborted).toBe(false);
      const started = await db.collection('gateway_provider_attempts').findOne({
        request_id: requestId, attempt_id: attemptId, state: 'STARTED',
      });
      expect(started).not.toBeNull();
      return { status: 'SUCCEEDED', value: 'stub response', usage: { source: 'observed', inputTokens: 5 } };
    });
    const results = await Promise.all(Array.from({ length: 5 }, () => executeGatewayRequest({ ...fixture, dispatch })));
    expect(dispatch).toHaveBeenCalledOnce();
    const succeeded = results.find(result => result.status === 'succeeded');
    expect(succeeded).toMatchObject({ value: 'stub response' });
    const requestId = succeeded.requestId;
    expect(results.filter(result => result.status === 'replayed')).toHaveLength(4);
    expect(await db.collection('gateway_usage_events').findOne({ request_id: requestId })).toMatchObject({
      status: 'SUCCEEDED',
      usage: { source: 'observed', input_tokens: 5 },
    });
    expect(await db.collection('gateway_usage_events').countDocuments({ request_id: requestId })).toBe(1);
    expect(await executeGatewayRequest({ ...fixture, dispatch })).toEqual({ status: 'replayed', requestId, state: 'SUCCEEDED' });
  });

  it('reuses a disconnected Flow generate caller slot while retaining the exact provider fence and consumed quota', async () => {
    const fixture = input();
    fixture.request.product = 'flow';
    fixture.request.operation = 'flow_solve';
    fixture.reservation.limits = { requests: 2, tokens: 10, concurrent: 1 };
    fixture.maxProviderMs = 10000;
    const first = await createEncryptedCredential({ material: 'fixture-disconnected-first', scope: { products: ['flow'] } });
    const second = await createEncryptedCredential({ material: 'fixture-disconnected-second', scope: { products: ['flow'] } });
    fixture.credentialId = first.credential_id;
    const controller = new AbortController();
    let held;
    const dispatch = vi.fn(async ({ credentialLease }) => {
      held = credentialLease;
      controller.abort();
      return { status: 'SUCCEEDED', value: 'late result' };
    });
    const aborted = await executeGatewayRequest({ ...fixture, signal: controller.signal, releaseConcurrencyOnDisconnect: true, dispatch });
    expect(aborted.status).toBe('unresolved');
    expect(dispatch).toHaveBeenCalledOnce();
    await (await import('../../src/gateway/executeGatewayRequest.js')).flushGatewayReleases();
    expect(await getGatewayCredentialLeaseRemainingMs(held)).toBeGreaterThan(0);
    expect(await executeGatewayRequest({ ...fixture, dispatch })).toMatchObject({ status: 'replayed', state: 'UNRESOLVED' });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(await db.collection('gateway_usage_events').countDocuments({ request_id: aborted.requestId })).toBe(1);
    const chargeCheck = await reserveGatewayQuota({ ...fixture.reservation, limits: { requests: 1, tokens: 10, concurrent: 1 },
      accountEmail: fixture.request.accountEmail, installationId: fixture.request.installationId, product: 'flow', reservationId: randomUUID() });
    expect(chargeCheck).toMatchObject({ allowed: false, reason: 'requests' });
    const freshDispatch = vi.fn(async () => ({ status: 'SUCCEEDED', value: 'fresh response' }));
    const fresh = await executeGatewayRequest({ ...fixture, credentialId: second.credential_id,
      request: { ...fixture.request, idempotencyKey: randomUUID() }, dispatch: freshDispatch });
    expect(fresh).toMatchObject({ status: 'succeeded', value: 'fresh response' });
    expect(freshDispatch).toHaveBeenCalledOnce();
    expect(await getGatewayCredentialLeaseRemainingMs(held)).toBeGreaterThan(0);
    await (await import('../../src/gateway/executeGatewayRequest.js')).flushGatewayReleases();
    const exhausted = await executeGatewayRequest({ ...fixture, credentialId: second.credential_id,
      request: { ...fixture.request, idempotencyKey: randomUUID() }, dispatch: freshDispatch });
    expect(exhausted).toMatchObject({ status: 'denied', reason: 'requests' });
    expect(freshDispatch).toHaveBeenCalledOnce();
  });

  it.skipIf(!secondaryRedisUrl)('fences the same credential across independent Redis instances', async () => {
    validateFixture(secondaryRedisUrl, 'redis:');
    expect(secondaryRedisUrl).not.toBe(redisUrl);
    const fixture = input();
    const active = await createEncryptedCredential({
      material: 'fixture-credential-for-redis-switch', scope: { products: ['web'] },
    });
    fixture.credentialId = active.credential_id;
    fixture.maxProviderMs = 5000;
    fixture.reservation.limits = { requests: 3, tokens: 30, concurrent: 1 };

    const firstRedis = redis;
    const secondary = new Redis(new URL('/' + SUITE_REDIS_DB, secondaryRedisUrl).href, {
      connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null,
    });
    let started;
    let complete;
    const entered = new Promise(resolve => { started = resolve; });
    const response = new Promise(resolve => { complete = resolve; });
    let first;
    const dispatch = vi.fn(async () => ({ status: 'SUCCEEDED', value: 'provider fixture' }));
    try {
      await secondary.ping();
      first = executeGatewayRequest({ ...fixture, dispatch: async () => {
        started();
        return response;
      } });
      await Promise.race([
        entered,
        first.then(result => { throw new Error(`First dispatch ended early: ${result.status}`); }),
      ]);
      redis = secondary;
      const request = { ...fixture.request, idempotencyKey: randomUUID() };
      const concurrent = await executeGatewayRequest({ ...fixture, request, dispatch });
      expect(concurrent.status).toBe('unavailable');
      expect(dispatch).not.toHaveBeenCalled();

      complete({ status: 'SUCCEEDED', value: 'first response' });
      expect((await first).status).toBe('succeeded');
      const next = await executeGatewayRequest({
        ...fixture, request: { ...request, idempotencyKey: randomUUID() }, dispatch,
      });
      expect(next.status).toBe('succeeded');
      expect(dispatch).toHaveBeenCalledOnce();
    } finally {
      complete({ status: 'FAILED' });
      await first;
      redis = firstRedis;
      secondary.disconnect();
    }
  });

  it('recovers a committed event when the executor stopped before terminal state writes', async () => {
    const fixture = input();
    const credential = await createEncryptedCredential({
      material: 'fixture-only-recovery-credential', scope: { products: ['web'] },
    });
    const credentialId = credential.credential_id;
    const { admission } = await createOrGetAdmission(fixture.request);
    const requestId = admission.request_id;
    const scope = {
      ...fixture.reservation,
      accountEmail: admission.account_email,
      installationId: admission.installation_id,
      product: admission.product,
      reservationId: requestId,
    };
    const { leaseToken } = await reserveGatewayQuota(scope);
    const identity = { requestId, leaseToken };
    expect((await confirmAdmissionReservation(identity)).status).toBe('transitioned');
    expect((await claimAdmissionDispatch(identity)).status).toBe('transitioned');
    const credentialLease = await acquireGatewayCredential({ credentialId, product: 'web', ttlMs: 10_000 });
    expect(credentialLease).not.toBeNull();
    const attempt = await beginProviderAttempt({
      requestId, attemptNumber: 1, credentialId, credentialLeaseToken: credentialLease.leaseToken,
    });
    expect(await getGatewayReservationRemainingMs({ ...scope, leaseToken })).toBeGreaterThan(0);
    // Simulate the final event committing before either state write.
    expect((await appendGatewayUsageEvent({
      attemptId: attempt.attempt_id,
      requestId,
      credentialId,
      accountEmail: admission.account_email,
      product: admission.product,
      operation: admission.operation,
      occurredAt: new Date(),
      status: 'FAILED',
      retries: 0,
      usage: { source: 'observed', inputTokens: 3 },
    })).status).toBe('created');
    const stranded = await createOrGetAdmission({ ...fixture.request, idempotencyKey: randomUUID() });
    const strandedId = stranded.admission.request_id;
    const strandedScope = { ...scope, reservationId: strandedId, limits: { requests: 3, tokens: 30, concurrent: 2 } };
    const strandedQuota = await reserveGatewayQuota(strandedScope);
    expect(strandedQuota.allowed).toBe(true);
    const strandedIdentity = { requestId: strandedId, leaseToken: strandedQuota.leaseToken };
    expect((await confirmAdmissionReservation(strandedIdentity)).status).toBe('transitioned');
    expect((await claimAdmissionDispatch(strandedIdentity)).status).toBe('transitioned');

    await expect(runGatewayReconciliationPage({ before: new Date(Date.now() + 1000) })).resolves.toEqual({
      nextCursor: null, counts: { reconciled: 1, not_ready: 1 },
    });
    expect(await db.collection('gateway_requests').findOne({ request_id: requestId })).toMatchObject({ state: 'FAILED' });
    expect(await db.collection('gateway_requests').findOne({ request_id: strandedId })).toMatchObject({ state: 'DISPATCHING' });
    expect(await db.collection('gateway_provider_attempts').findOne({ request_id: requestId })).toMatchObject({
      state: 'FAILED',
    });
    expect(await db.collection('gateway_usage_events').countDocuments({ request_id: requestId })).toBe(1);
    expect(await db.collection('gateway_usage_events').countDocuments({ request_id: strandedId })).toBe(0);
    expect(await getGatewayReservationRemainingMs({ ...scope, leaseToken })).toBe(0);
    expect(await getGatewayCredentialLeaseRemainingMs(credentialLease)).toBe(0);
  });

  it('runs the HTTP handler through real admission and hides provider-only fields', async () => {
    const fixture = input();
    const material = 'fixture-only-provider-credential';
    const { credential_id: credentialId } = await createEncryptedCredential({ material, scope: { products: ['web'] } });
    provider.generateContent.mockResolvedValue({
      status: 200,
      data: {
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'fixture answer' }] } }],
        usageMetadata: { promptTokenCount: 4, rawPayload: 'private provider data' },
      },
    });
    const app = Fastify();
    app.addHook('preHandler', async request => {
      request.user = { email: fixture.request.accountEmail, installationId: fixture.request.installationId,
        product: 'web', sessionVersion: 'v2' };
    });
    app.register(gatewayInferenceRoutes, {
      profiles: { web: { chat_text: { models: ['chat'], tools: [] } } },
      prepare: async ({ input: parsed }) => ({
        reservation: fixture.reservation, credentialId, maxProviderMs: 1000,
        dispatch: createGeminiTextDispatch({
          providerModel: 'gemini-fixture', text: parsed.input.text, maxOutputTokens: 5, maxResponseBytes: 8192,
        }),
      }),
    });
    try {
      const body = { operation: 'chat_text', model: 'chat', input: { text: 'fixture' } };
      const send = (payload, idempotencyKey = fixture.request.idempotencyKey) => app.inject({
        method: 'POST',
        url: '/v1/ai/generate',
        headers: { 'idempotency-key': idempotencyKey },
        payload,
      });
      const first = await send(body);
      expect(first.statusCode).toBe(200);
      const id = first.json().request_id;
      expect(first.json()).toEqual({
        request_id: id, model_used: 'chat', text: 'fixture answer', usage: { source: 'observed', input_tokens: 4 },
      });
      const repeat = await send(body);
      expect(repeat.statusCode).toBe(200);
      expect(repeat.json()).toEqual({ request_id: id, state: 'SUCCEEDED' });
      const conflict = await send({ ...body, input: { text: 'changed input' } });
      expect(conflict.statusCode).toBe(409);
      expect(provider.generateContent).toHaveBeenCalledOnce();
      expect(provider.generateContent.mock.calls[0].slice(0, 3)).toEqual([material, 'gemini-fixture', 'fixture']);
      expect(JSON.stringify(await db.collection('credentials').findOne({ credential_id: credentialId }))).not.toContain(material);

      // A disabled record is denied by the adapter before contacting Gemini.
      await disableCredential(credentialId);
      fixture.request.installationId = randomUUID();
      const disabled = await send(body, randomUUID());
      expect(disabled.statusCode).toBe(503);
      expect(disabled.json().code).toBe('GATEWAY_UNAVAILABLE');
      expect(provider.generateContent).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it('executes a batch embed once and records absent provider usage separately', async () => {
    const fixture = input();
    const { credential_id: credentialId } = await createEncryptedCredential({
      material: 'fixture-only-embedding-credential', scope: { products: ['web'] },
    });
    provider.batchEmbedContents.mockResolvedValue({
      status: 200,
      data: { embeddings: [{ values: [1, 2] }, { values: [3, 4] }] },
    });

    const app = Fastify();
    app.addHook('preHandler', async request => {
      request.user = { email: fixture.request.accountEmail, installationId: fixture.request.installationId,
        product: 'web', sessionVersion: 'v2' };
    });
    app.register(gatewayInferenceRoutes, {
      profiles: { web: { embed_text: { kind: 'embed', models: ['vector'], tools: [] } } },
      prepareEmbed: async ({ input: parsed }) => ({
        reservation: fixture.reservation, credentialId, maxProviderMs: 1000,
        dispatch: createGeminiEmbedDispatch({
          providerModel: 'gemini-embedding-fixture', texts: parsed.input.texts, dimensions: 2, maxResponseBytes: 8192,
        }),
      }),
    });
    try {
      const payload = { operation: 'embed_text', model: 'vector', input: { texts: ['one', 'two'] } };
      const send = body => app.inject({
        method: 'POST', url: '/v1/ai/embed', payload: body,
        headers: { 'idempotency-key': fixture.request.idempotencyKey },
      });
      const first = await send(payload);
      expect(first.statusCode).toBe(200);
      const id = first.json().request_id;
      expect(first.json()).toEqual({ request_id: id, model_used: 'vector', embeddings: [[1, 2], [3, 4]] });
      expect((await send(payload)).json()).toEqual({ request_id: id, state: 'SUCCEEDED' });
      expect((await send({ ...payload, input: { texts: ['two', 'one'] } })).statusCode).toBe(409);
      expect(provider.batchEmbedContents).toHaveBeenCalledOnce();
      expect(provider.embedContent).not.toHaveBeenCalled();
      expect(await db.collection('gateway_usage_events').findOne({ request_id: id }))
        .toMatchObject({ operation: 'embed_text', status: 'SUCCEEDED', usage: null });
    } finally {
      await app.close();
    }
  });

  it('paginates actual usage rows and summarizes only the authenticated account and product', async () => {
    const accountEmail = `usage-${randomUUID()}@example.test`;
    const accountId=randomUUID().replaceAll('-','').slice(0,24),installationId=randomUUID();
    const credentialId = randomUUID();
    const occurredAt = new Date('2026-01-15T16:00:00Z');
    const add = (usage, scope = {}) => appendGatewayUsageEvent({
      attemptId: randomUUID(), requestId: randomUUID(), accountEmail,accountId,installationId,domain:'inference',product: 'web',
      operation: 'chat_text', credentialId, retries: 0, status: 'SUCCEEDED', occurredAt, usage, ...scope,
    });
    await Promise.all([
      add({ source: 'observed', inputTokens: 7, outputTokens: 0 }),
      add({ source: 'estimated', inputTokens: 4 }),
      add(null),
      add({ source: 'observed', inputTokens: 999 }, { product: 'flow' }),
      add({ source: 'observed', inputTokens: 999 }, { accountEmail: 'someone-else@example.test',accountId:'b'.repeat(24) }),
    ]);
    const app = Fastify();
    app.addHook('preHandler', async request => {
      request.user = {accountId,email: accountEmail, installationId, product: 'web', sessionVersion: 'v2' };request.headers.authorization='Bearer fixture';
    });
    app.register(gatewayUsageRoutes,{validateIdentity:async()=>({valid:true,accountId,verifiedAccountId:accountId,email:accountEmail,installationId,product:'web'})});
    try {
      const ids = [];
      let cursor;
      for (let page = 0; page < 3; page++) {
        const query = new URLSearchParams({ limit: '1' });
        if (cursor) query.set('cursor', cursor);
        const response = await app.inject({ url: `/v1/ai/usage/events?${query}` });
        expect(response.statusCode).toBe(200);
        expect(response.body).not.toContain(credentialId);
        const { events, next_cursor } = response.json();
        expect(events).toHaveLength(1);
        ids.push(events[0].event_id);
        cursor = next_cursor;
      }
      expect(new Set(ids).size).toBe(3);
      expect(cursor).toBeNull();

      const query = new URLSearchParams({ from: '2026-01-15T00:00:00Z', to: '2026-01-16T00:00:00Z' });
      const summary = await app.inject({ url: `/v1/ai/usage?${query}` });
      expect(summary.statusCode).toBe(200);
      expect(summary.json()).toMatchObject({
        observed: { event_count: 1, counters: { input_tokens: 7, output_tokens: 0 } },
        estimated: { event_count: 1, counters: { input_tokens: 4 } },
        missing: { event_count: 1 },
      });
    } finally {
      await app.close();
    }
  });
});
