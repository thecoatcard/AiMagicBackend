import { describe, expect, it, vi } from 'vitest';
import { buildGatewayUsageEvent, normalizeGatewayUsage } from '../../../src/db/gatewayUsageEvents.js';
import { PERSIST_DEAD_STREAM, PERSIST_STREAM } from '../../../src/gateway/fast/fastStore.js';
import { gatewayPersistBacklogGauge, setGatewayPersistBacklogMetrics } from '../../../src/metrics/index.js';
import { PERSIST_BACKLOG_ALERT, getPersistBacklog, isPersistBacklogHigh, persistJob, persistJobs, processEntries, toInputUsage } from '../../../src/gateway/fast/persistWorker.js';

const requestId = '7eb7fae2-ad22-4106-831a-8a4945814aa2';
const attemptId = 'a1111111-1111-4111-8111-111111111111';
const credentialId = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';

const job = {
  request_id: requestId, account_email: 'user@test.com', installation_id: 'inst-1', product: 'dictation',
  operation: 'dictation_cleanup', idempotency_key: 'key-1', payload_hash: 'h', state: 'SUCCEEDED',
  created_at: '2026-12-03T10:00:00.000Z', finished_at: '2026-12-03T10:00:02.000Z',
  attempts: [{ attempt_id: attemptId, attempt_number: 1, credential_id: credentialId, started_at: '2026-12-03T10:00:00.500Z',
    status: 'SUCCEEDED', latency_ms: 900, retries: 0, usage: { source: 'observed', input_tokens: 3 } }],
  usage: null,
};

const requestId2 = '8eb7fae2-ad22-4106-831a-8a4945814aa3';
const attemptId2 = 'b2222222-2222-4222-8222-222222222222';
const job2 = {
  ...job, request_id: requestId2, idempotency_key: 'key-2',
  attempts: [{ ...job.attempts[0], attempt_id: attemptId2 }],
};

function fakeDb({ insertMany, find } = {}) {
  const collections = {};
  const collection = () => ({
    bulkWrite: vi.fn(async () => ({ acknowledged: true })),
    insertMany: vi.fn(insertMany ?? (async () => ({ acknowledged: true }))),
    find: vi.fn(() => ({ toArray: async () => (find ? find() : []) })),
  });
  return { collection: vi.fn(name => (collections[name] ??= collection())) };
}

const duplicateError = (code = 11000) => Object.assign(new Error('bulk write error'), {
  code: 11000, writeErrors: [{ code, index: 0 }],
});

const quotaJob = {
  ...job,
  quota: { units: { requests: 1, tokens: 10, concurrent: 1 }, quota_ttl_seconds: 60, lease_ttl_seconds: 120, lease_token: 'tok-1' },
};

describe('persistJobs quota fields', () => {
  it('persistJobs stores the quota window on the request', async () => {
    const db = fakeDb();
    await persistJobs([quotaJob], { db });
    const { update } = db.collection('gateway_requests').bulkWrite.mock.calls[0][0][0].updateOne;
    const created = new Date(job.created_at);
    expect(update.$setOnInsert).toMatchObject({
      quota_units: quotaJob.quota.units, quota_lease_token: 'tok-1', quota_reserved_at: created,
      quota_expires_at: new Date(created.getTime() + 60_000),
      quota_lease_expires_at: new Date(created.getTime() + 120_000),
      quota_retain_until: new Date(created.getTime() + 120_000),
    });
    expect(update.$set).toEqual({ state: 'SUCCEEDED', updated_at: new Date(job.finished_at), quota_released_at: new Date(job.finished_at) });
  });

  it('keeps the lease of an unresolved fast request', async () => {
    const db = fakeDb();
    await persistJobs([{ ...quotaJob, state: 'UNRESOLVED' }], { db });
    const { update } = db.collection('gateway_requests').bulkWrite.mock.calls[0][0][0].updateOne;
    expect(update.$set).not.toHaveProperty('quota_released_at');
    expect(update.$setOnInsert).toHaveProperty('quota_retain_until');
  });
});

describe('persistJobs', () => {
  it('stores an explicit release on an unresolved API request for quota recovery', async () => {
    const db = fakeDb();
    await persistJobs([{
      ...quotaJob, product: 'api', operation: 'api_chat', state: 'UNRESOLVED', quota_released: true,
    }], { db });
    const { update } = db.collection('gateway_requests').bulkWrite.mock.calls[0][0][0].updateOne;
    expect(update.$set).toMatchObject({ state: 'UNRESOLVED', quota_released_at: new Date(job.finished_at) });
    expect(update.$setOnInsert.quota_units).toEqual(quotaJob.quota.units);
  });

  it('stores the API key ID on the request and every attempt usage event', async () => {
    const db = fakeDb();
    const api_key_id = '0f58fea4-8b51-41ad-861b-5b4ffa62ec7d';
    await persistJob({
      ...job, product: 'api', operation: 'api_chat', api_key_id,
      attempts: [
        { ...job.attempts[0], status: 'FAILED', retry_planned: true },
        { ...job.attempts[0], attempt_id: attemptId2, attempt_number: 2, retries: 1 },
      ],
    }, { db });
    const { update } = db.collection('gateway_requests').bulkWrite.mock.calls[0][0][0].updateOne;
    const [events] = db.collection('gateway_usage_events').insertMany.mock.calls[0];
    expect(update.$setOnInsert).toHaveProperty('api_key_id', api_key_id);
    expect(events.map(event => event.api_key_id)).toEqual([api_key_id, api_key_id]);
  });

  it('writes each collection once for a batch', async () => {
    const db = fakeDb();
    await persistJobs([job, job2], { db });
    expect(db.collection.mock.calls.map(([name]) => name)).toEqual([
      'gateway_usage_events', 'gateway_requests', 'gateway_provider_attempts',
    ]);

    const requests = db.collection('gateway_requests').bulkWrite;
    expect(requests).toHaveBeenCalledTimes(1);
    const [requestOps] = requests.mock.calls[0];
    expect(requestOps).toHaveLength(2);
    expect(requestOps[0].updateOne.filter).toEqual({ request_id: requestId });
    expect(requestOps[0].updateOne.upsert).toBe(true);
    expect(requestOps[0].updateOne.update.$setOnInsert).toMatchObject({
      request_id: requestId, account_email: 'user@test.com', installation_id: 'inst-1', product: 'dictation',
      operation: 'dictation_cleanup', idempotency_key: 'key-1', payload_hash: 'h', created_at: new Date(job.created_at),
    });
    expect(requestOps[0].updateOne.update.$set).toEqual({ state: 'SUCCEEDED', updated_at: new Date(job.finished_at) });
    expect(requestOps[0].updateOne.update.$setOnInsert).not.toHaveProperty('api_key_id');

    const attempts = db.collection('gateway_provider_attempts').bulkWrite;
    expect(attempts).toHaveBeenCalledTimes(1);
    const [attemptOps] = attempts.mock.calls[0];
    expect(attemptOps).toHaveLength(2);
    expect(attemptOps[0].updateOne.filter).toEqual({ request_id: requestId, attempt_number: 1 });
    expect(attemptOps[0].updateOne.update.$setOnInsert).toEqual({
      attempt_id: attemptId, request_id: requestId, attempt_number: 1, credential_id: credentialId,
      created_at: new Date(job.attempts[0].started_at),
    });
    expect(attemptOps[0].updateOne.update.$set).toEqual({
      state: 'SUCCEEDED', updated_at: new Date(job.finished_at), finished_at: new Date(job.finished_at),
    });

    const events = db.collection('gateway_usage_events').insertMany;
    expect(events).toHaveBeenCalledTimes(1);
    const [docs, options] = events.mock.calls[0];
    expect(docs).toHaveLength(2);
    expect(docs[0]._id).toBe(`attempt-final:${attemptId}`);
    expect(docs[0]).not.toHaveProperty('api_key_id');
    expect(options).toEqual({ ordered: false, writeConcern: { w: 'majority' } });
  });

  it('stores the attempt UTC dates without changing the request date, including on replay', async () => {
    const first = '2026-12-03T23:59:59.900Z';
    const second = '2026-12-04T00:00:00.300Z';
    const requestFinish = '2026-12-04T00:00:00.500Z';
    const acrossMidnight = { ...job, created_at: '2026-12-03T23:59:59.500Z', finished_at: requestFinish, attempts: [
      { ...job.attempts[0], started_at: '2026-12-03T23:59:59.700Z', finished_at: first,
        status: 'FAILED', retry_planned: true },
      { ...job.attempts[0], attempt_id: attemptId2, attempt_number: 2, retries: 1,
        started_at: '2026-12-04T00:00:00.100Z', finished_at: second },
    ] };
    const log = { warn: vi.fn() };
    let saved;
    const db = fakeDb({
      insertMany: async docs => {
        if (saved) throw Object.assign(duplicateError(), { writeErrors: docs.map((_, index) => ({ code: 11000, index })) });
        saved = docs;
      },
      find: () => saved,
    });
    await persistJob(acrossMidnight, { db, log });
    await persistJob(JSON.parse(JSON.stringify(acrossMidnight)), { db, log });
    const requestWrites = db.collection('gateway_requests').bulkWrite.mock.calls;
    expect(requestWrites[0][0][0].updateOne.update.$set.updated_at).toEqual(new Date(requestFinish));
    expect(requestWrites[1]).toEqual(requestWrites[0]);
    const writes = db.collection('gateway_provider_attempts').bulkWrite.mock.calls;
    expect(writes[0][0].map(({ updateOne }) => [updateOne.update.$set.updated_at, updateOne.update.$set.finished_at]))
      .toEqual([[new Date(first), new Date(first)], [new Date(second), new Date(second)]]);
    expect(writes[1]).toEqual(writes[0]);
    expect(saved.map(({ _id, occurred_at }) => [_id, occurred_at]))
      .toEqual([['attempt-final:' + attemptId, new Date(first)], ['attempt-final:' + attemptId2, new Date(second)]]);
    expect(db.collection('gateway_usage_events').insertMany.mock.calls[1][0]).toEqual(saved);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('builds the usage event with the shared builder', async () => {
    const db = fakeDb();
    await persistJobs([job], { db });
    const [docs] = db.collection('gateway_usage_events').insertMany.mock.calls[0];
    expect(docs[0]).toEqual(buildGatewayUsageEvent({
      attemptId, requestId, credentialId, accountEmail: 'user@test.com', product: 'dictation',
      operation: 'dictation_cleanup', status: 'SUCCEEDED', occurredAt: new Date(job.finished_at),
      latencyMs: 900, retries: 0, usage: { source: 'observed', inputTokens: 3 },
    }));
  });

  it('skips the attempt and event writes for jobs without attempts', async () => {
    const db = fakeDb();
    await persistJob({ ...job, attempts: [] }, { db });
    expect(db.collection('gateway_requests').bulkWrite).toHaveBeenCalledTimes(1);
    expect(db.collection('gateway_provider_attempts').bulkWrite).not.toHaveBeenCalled();
    expect(db.collection('gateway_usage_events').insertMany).not.toHaveBeenCalled();
  });

  it('writes the same operations again when the job is replayed', async () => {
    const db = fakeDb();
    await persistJob(job, { db });
    await persistJob(job, { db });
    const { mock } = db.collection('gateway_requests').bulkWrite;
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[0]).toEqual(mock.calls[1]);
  });

  it('treats an existing identical usage event as already written', async () => {
    const event = buildGatewayUsageEvent({
      attemptId, requestId, credentialId, accountEmail: 'user@test.com', product: 'dictation',
      operation: 'dictation_cleanup', status: 'SUCCEEDED', occurredAt: new Date(job.finished_at),
      latencyMs: 900, retries: 0, usage: { source: 'observed', inputTokens: 3 },
    });
    const db = fakeDb({ insertMany: async () => { throw duplicateError(); }, find: () => [event] });
    await expect(persistJobs([job], { db })).resolves.toBeUndefined();
    const [filter, options] = db.collection('gateway_usage_events').find.mock.calls[0];
    expect(filter).toEqual({ _id: { $in: [`attempt-final:${attemptId}`] } });
    expect(options).toEqual({ readConcern: { level: 'majority' }, readPreference: 'primary' });
  });

  it('rejects a conflicting usage event without changing immutable or mutable state', async () => {
    const existing = { _id: 'attempt-final:' + attemptId, status: 'FAILED' };
    const db = fakeDb({ insertMany: async () => { throw duplicateError(); }, find: () => [existing] });
    await expect(persistJobs([job], { db })).rejects.toMatchObject({ code: 'USAGE_EVENT_CONFLICT' });
    expect(existing).toEqual({ _id: 'attempt-final:' + attemptId, status: 'FAILED' });
    expect(db.collection('gateway_usage_events').bulkWrite).not.toHaveBeenCalled();
    expect(db.collection('gateway_requests').bulkWrite).not.toHaveBeenCalled();
    expect(db.collection('gateway_provider_attempts').bulkWrite).not.toHaveBeenCalled();
  });

  it('does not race differing duplicates already in the incoming batch', async () => {
    const db = fakeDb();
    const duplicate = { ...job, attempts: [{ ...job.attempts[0], latency_ms: 901 }] };
    await expect(persistJobs([job, duplicate], { db })).rejects.toMatchObject({ code: 'USAGE_EVENT_CONFLICT' });
    expect(db.collection('gateway_usage_events').insertMany).not.toHaveBeenCalled();
    expect(db.collection('gateway_requests').bulkWrite).not.toHaveBeenCalled();
  });

  it('fails when a duplicate usage event is not majority committed yet', async () => {
    const db = fakeDb({ insertMany: async () => { throw duplicateError(); }, find: () => [] });
    await expect(persistJobs([job], { db })).rejects.toThrow('not majority committed');
  });

  it('rethrows a usage event write error that is not a duplicate', async () => {
    const db = fakeDb({ insertMany: async () => { throw duplicateError(121); } });
    await expect(persistJobs([job], { db })).rejects.toMatchObject({ writeErrors: [{ code: 121 }] });
  });

  it('turns stored usage back into the form the usage event writer accepts', () => {
    const stored = normalizeGatewayUsage({ source: 'observed', inputTokens: 3, outputTokens: 5, cachedInputTokens: 1 });
    expect(stored).toHaveProperty('input_tokens', 3);
    expect(normalizeGatewayUsage(toInputUsage(stored))).toEqual(stored);
    expect(toInputUsage(null)).toBeNull();
  });
});

function fakeRedis() {
  const chain = { xack: vi.fn(() => chain), xdel: vi.fn(() => chain), xadd: vi.fn(() => chain), exec: vi.fn(async () => []) };
  return { chain, multi: vi.fn(() => chain), xpending: vi.fn(async () => []), eval: vi.fn() };
}

const entry = (id, value = job) => [id, ['job', typeof value === 'string' ? value : JSON.stringify(value)]];

describe('processEntries', () => {
  function conflictFixture() {
    const existing = buildGatewayUsageEvent({
      attemptId, requestId, credentialId, accountEmail: job.account_email, product: job.product, operation: job.operation,
      status: 'FAILED', occurredAt: new Date(job.finished_at), latencyMs: 900, retries: 0,
      usage: { source: 'observed', inputTokens: 3 },
    });
    const stored = new Map([[existing._id, existing]]);
    let requested;
    const db = fakeDb({
      insertMany: async docs => {
        const duplicates = [];
        docs.forEach((doc, index) => {
          if (stored.has(doc._id)) duplicates.push({ code: 11000, index });
          else stored.set(doc._id, doc);
        });
        if (duplicates.length) throw Object.assign(duplicateError(), { writeErrors: duplicates });
      },
      find: () => requested._id.$in.map(id => stored.get(id)).filter(Boolean),
    });
    const read = db.collection('gateway_usage_events').find.getMockImplementation();
    db.collection('gateway_usage_events').find.mockImplementation((filter, options) => {
      requested = filter;
      return read(filter, options);
    });
    const log = { error: vi.fn(), warn: vi.fn() };
    return { db, stored, existing, log, options: {
      persistMany: jobs => persistJobs(jobs, { db }), persistOne: value => persistJob(value, { db }), log,
    } };
  }

  it('acks a genuine identical replay without quarantine', async () => {
    const redis = fakeRedis();
    const { options } = conflictFixture();
    const matching = { ...job, state: 'FAILED', attempts: [{ ...job.attempts[0], status: 'FAILED' }] };
    await processEntries(redis, [entry('1-0', matching)], options);
    expect(redis.chain.xack).toHaveBeenCalledExactlyOnceWith(PERSIST_STREAM, 'gateway-persist', '1-0');
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it('quarantines only the conflicting original job and finishes unrelated jobs', async () => {
    const redis = fakeRedis();
    const { db, stored, existing, log, options } = conflictFixture();
    redis.eval.mockResolvedValueOnce('77-0').mockResolvedValueOnce(0);
    await processEntries(redis, [entry('1-0', job), entry('2-0', job2)], options);
    const [script, ...args] = redis.eval.mock.calls[0];
    expect(args).toEqual([2, PERSIST_STREAM, PERSIST_DEAD_STREAM, 'gateway-persist', '1-0', 'USAGE_EVENT_CONFLICT', JSON.stringify(job)]);
    expect(script.indexOf("redis.call('XPENDING'")).toBeLessThan(script.indexOf("redis.call('XADD'"));
    expect(script.indexOf("redis.call('XADD'")).toBeLessThan(script.indexOf("redis.call('XACK'"));
    expect(script.indexOf("redis.call('XACK'")).toBeLessThan(script.indexOf("redis.call('XDEL'"));
    expect(script).toContain('if #pending == 0 then return 0 end');
    expect(redis.chain.xack).toHaveBeenCalledExactlyOnceWith(PERSIST_STREAM, 'gateway-persist', '2-0');
    const writes = db.collection('gateway_requests').bulkWrite.mock.calls;
    expect(writes[0][0].map(op => op.updateOne.filter.request_id)).toEqual([requestId2]);
    expect(writes).toHaveLength(1);
    expect(stored.get(existing._id)).toEqual(existing);
    expect(log.error).toHaveBeenCalledExactlyOnceWith('[gateway] persist usage event conflict quarantined', {
      id: '1-0', code: 'USAGE_EVENT_CONFLICT',
    });
    expect(log.warn).not.toHaveBeenCalled();
    await processEntries(redis, [entry('1-0', job)], options);
    expect(log.error).toHaveBeenCalledOnce();
    expect(redis.chain.xack).toHaveBeenCalledOnce();
  });

  it.each(['rejection', 'missing acknowledgement'])('leaves quarantine %s pending for later review', async kind => {
    const redis = fakeRedis();
    const { log, options } = conflictFixture();
    if (kind === 'rejection') redis.eval.mockRejectedValueOnce(new Error('private backend details'));
    else redis.eval.mockResolvedValueOnce(null);
    await processEntries(redis, [entry('1-0', job), entry('2-0', job2)], options);
    expect(redis.chain.xack).toHaveBeenCalledExactlyOnceWith(PERSIST_STREAM, 'gateway-persist', '2-0');
    expect(redis.chain.xdel).toHaveBeenCalledExactlyOnceWith(PERSIST_STREAM, '2-0');
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledExactlyOnceWith('[gateway] persist usage conflict quarantine unconfirmed', {
      id: '1-0', code: 'USAGE_EVENT_CONFLICT',
    });
  });

  it('acks every entry in one transaction when the batch succeeds', async () => {
    const redis = fakeRedis();
    const persistMany = vi.fn(async () => {});
    const persistOne = vi.fn();
    await processEntries(redis, [entry('1-0'), entry('2-0'), entry('3-0')], { persistMany, persistOne, log: {} });
    expect(persistMany).toHaveBeenCalledTimes(1);
    expect(persistMany.mock.calls[0][0]).toHaveLength(3);
    expect(persistOne).not.toHaveBeenCalled();
    expect(redis.multi).toHaveBeenCalledTimes(1);
    expect(redis.chain.xack).toHaveBeenCalledWith(PERSIST_STREAM, 'gateway-persist', '1-0', '2-0', '3-0');
    expect(redis.chain.xdel).toHaveBeenCalledWith(PERSIST_STREAM, '1-0', '2-0', '3-0');
    expect(redis.chain.exec).toHaveBeenCalledTimes(1);
  });

  it('falls back to one job at a time when the batch write fails', async () => {
    const redis = fakeRedis();
    const persistMany = vi.fn(async () => { throw new Error('mongo down'); });
    const persistOne = vi.fn(async (value) => { if (value.idempotency_key === 'bad') throw new Error('still failing'); });
    const log = { warn: vi.fn(), error: vi.fn() };
    await processEntries(redis, [entry('1-0'), entry('2-0', { ...job, idempotency_key: 'bad' }), entry('3-0')],
      { persistMany, persistOne, log });
    expect(persistOne).toHaveBeenCalledTimes(3);
    const acked = redis.chain.xack.mock.calls.map(call => call[2]);
    expect(acked).toEqual(['1-0', '3-0']);
    expect(log.warn).toHaveBeenCalledWith('[gateway] persist job failed, will retry', { id: '2-0', deliveries: 1 });
  });

  it('sends an unreadable entry straight to the dead stream', async () => {
    const redis = fakeRedis();
    const persistMany = vi.fn(async () => {});
    await processEntries(redis, [entry('1-0'), entry('2-0', 'not json'), entry('3-0')],
      { persistMany, persistOne: vi.fn(), log: { error: vi.fn() } });
    expect(redis.chain.xadd).toHaveBeenCalledTimes(1);
    expect(redis.chain.xadd.mock.calls[0][0]).toBe(PERSIST_DEAD_STREAM);
    expect(persistMany.mock.calls[0][0]).toHaveLength(2);
    expect(redis.chain.xack).toHaveBeenCalledWith(PERSIST_STREAM, 'gateway-persist', '1-0', '3-0');
  });
});

describe('getPersistBacklog', () => {
  it('returns actual zero and counts when both Redis probes answer', async () => {
    const redis = { xlen: vi.fn(async () => 4), xpending: vi.fn(async () => [0, null, null, null]) };
    await expect(getPersistBacklog(redis)).resolves.toEqual({ length: 4, pending: 0 });
    expect(redis.xlen).toHaveBeenCalledWith(PERSIST_STREAM);
    expect(redis.xpending).toHaveBeenCalledWith(PERSIST_STREAM, 'gateway-persist');
  });

  it('keeps length and backlog alert when XPENDING fails or has no count', async () => {
    const length = PERSIST_BACKLOG_ALERT + 1;
    for (const xpending of [async () => { throw new Error('probe unavailable'); }, async () => []]) {
      const backlog = await getPersistBacklog({ xlen: async () => length, xpending });
      expect(backlog).toEqual({ length, pending: null });
      expect(isPersistBacklogHigh(backlog)).toBe(true);
    }
  });

  it('keeps the pending count when only XLEN fails', async () => {
    const redis = { xlen: () => { throw new Error('probe unavailable'); }, xpending: async () => ['3'] };
    await expect(getPersistBacklog(redis)).resolves.toEqual({ length: null, pending: 3 });
  });

  it('clears a stale gauge sample while its probe is unknown, then restores a known zero', async () => {
    const gaugeSamples = async () => (await gatewayPersistBacklogGauge.get()).values
      .map(({ labels, value }) => [labels.kind, value]);
    try {
      setGatewayPersistBacklogMetrics({ length: 4, pending: 0 });
      expect(await gaugeSamples()).toEqual([['length', 4], ['pending', 0]]);
      setGatewayPersistBacklogMetrics({ length: 7, pending: null });
      expect(await gaugeSamples()).toEqual([['length', 7]]);
      setGatewayPersistBacklogMetrics({ length: null, pending: 0 });
      expect(await gaugeSamples()).toEqual([['pending', 0]]);
    } finally {
      setGatewayPersistBacklogMetrics({ length: null, pending: null });
    }
  });
});

describe('isPersistBacklogHigh', () => {
  it('is true only when the stream is longer than the alert threshold', () => {
    expect(isPersistBacklogHigh({ length: PERSIST_BACKLOG_ALERT })).toBe(false);
    expect(isPersistBacklogHigh({ length: PERSIST_BACKLOG_ALERT + 1 })).toBe(true);
    expect(isPersistBacklogHigh({ length: null })).toBe(false);
  });
});
