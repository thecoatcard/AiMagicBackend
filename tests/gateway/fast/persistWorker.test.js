import { describe, expect, it, vi } from 'vitest';
import { buildGatewayUsageEvent, normalizeGatewayUsage } from '../../../src/db/gatewayUsageEvents.js';
import { PERSIST_DEAD_STREAM, PERSIST_STREAM } from '../../../src/gateway/fast/fastStore.js';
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
  return { collection: name => (collections[name] ??= collection()) };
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
  it('counts reporting only for acknowledged usage writes with attempt events', async () => {
    const freshness = { observe: vi.fn() };
    const db = fakeDb();
    db.collection('gateway_usage_events').insertMany.mockResolvedValueOnce({ acknowledged: false });
    await expect(persistJobs([job], { db, freshness })).rejects.toThrow('not acknowledged');
    expect(db.collection('gateway_requests').bulkWrite).not.toHaveBeenCalled();
    expect(freshness.observe).not.toHaveBeenCalled();
    await persistJobs([{ ...job, attempts: [] }], { db, freshness });
    expect(freshness.observe).not.toHaveBeenCalled();
    await persistJobs([job], { db, freshness });
    expect(freshness.observe).toHaveBeenCalledExactlyOnceWith('durable', requestId);
  });


  it('records timed Mongo outcomes without changing acknowledged writes or storage errors', async () => {
    const pressure = { write: vi.fn() };
    const db = fakeDb();
    await persistJobs([], { pressure, db });
    expect(pressure.write).not.toHaveBeenCalled();
    await persistJobs([job], { pressure, db });
    expect(pressure.write).toHaveBeenCalledExactlyOnceWith(expect.any(Number), true);
    const failure = new Error('fixture storage failure');
    db.collection('gateway_requests').bulkWrite.mockRejectedValueOnce(failure);
    pressure.write.mockImplementationOnce(() => { throw new Error('observer failed'); });
    await expect(persistJobs([job], { pressure, db })).rejects.toBe(failure);
    expect(pressure.write).toHaveBeenLastCalledWith(expect.any(Number), false);
    pressure.write.mockImplementationOnce(() => { throw new Error('observer failed'); });
    await expect(persistJobs([job], { pressure, db })).resolves.toBeUndefined();
  });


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

  it('rejects conflicting immutable usage before applying request or attempt state', async () => {
    const log = { warn: vi.fn() };
    const db = fakeDb({
      insertMany: async () => { throw duplicateError(); },
      find: () => [{ _id: `attempt-final:${attemptId}`, status: 'FAILED' }],
    });
    await expect(persistJobs([job], { db, log })).rejects.toMatchObject({ code: 'USAGE_EVENT_CONFLICT' });
    expect(db.collection('gateway_requests').bulkWrite).not.toHaveBeenCalled();
    expect(db.collection('gateway_provider_attempts').bulkWrite).not.toHaveBeenCalled();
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
  return { chain, multi: vi.fn(() => chain), xpending: vi.fn(async () => []),
    eval: vi.fn(async (_script, keys, ...args) => keys === 2 ? '9-0' : [args.length - 2, args.length - 2]) };
}

const entry = (id, value = job) => [id, ['job', typeof value === 'string' ? value : JSON.stringify(value)]];

describe('processEntries', () => {
  it('observes only confirmed dead-letter categories without replaying or storing any new fields', async () => {
    const redis = fakeRedis();
    const log = { warn: vi.fn(), error: vi.fn() };
    const deadShadow = { observe: vi.fn() };
    redis.eval.mockResolvedValueOnce(0).mockRejectedValueOnce(new Error('reply lost')).mockResolvedValueOnce('9-1');
    await processEntries(redis, [entry('2-0', 'not json'), entry('3-0', 'not json'), entry('4-0', 'not json')], { log, deadShadow });
    expect(deadShadow.observe.mock.calls).toEqual([['unconfirmed'], ['unreadable']]);
    redis.xpending.mockResolvedValueOnce([['5-0', 'consumer', 100, 5]]);
    const validation = Object.assign(new Error('fixture validation failure'), { code: 121 });
    await processEntries(redis, [entry('5-0')], { log, deadShadow,
      persistMany: vi.fn(async () => { throw validation; }), persistOne: vi.fn(async () => { throw validation; }),
    });
    expect(deadShadow.observe).toHaveBeenLastCalledWith('storage_validation');
  });


  it('acks and removes every entry in one ordered Redis call when the batch succeeds', async () => {
    const redis = fakeRedis();
    const persistMany = vi.fn(async () => {});
    const persistOne = vi.fn();
    await processEntries(redis, [entry('1-0'), entry('2-0'), entry('3-0')], { persistMany, persistOne, log: {} });
    expect(persistMany).toHaveBeenCalledTimes(1);
    expect(persistMany.mock.calls[0][0]).toHaveLength(3);
    expect(persistOne).not.toHaveBeenCalled();
    expect(redis.multi).not.toHaveBeenCalled();
    expect(redis.eval).toHaveBeenCalledExactlyOnceWith(expect.any(String), 1, PERSIST_STREAM, 'gateway-persist', '1-0', '2-0', '3-0');
  });

  it('rejects an unconfirmed cleanup without doing a separate delete or repersisting the job', async () => {
    const redis = fakeRedis();
    const persistMany = vi.fn(async () => {});
    const persistOne = vi.fn();
    redis.eval.mockRejectedValueOnce(new Error('fixture acknowledgement failed'));
    await expect(processEntries(redis, [entry('1-0')], { persistMany, persistOne, log: {} }))
      .rejects.toThrow('fixture acknowledgement failed');
    expect(redis.multi).not.toHaveBeenCalled();
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(persistMany).toHaveBeenCalledOnce();
    expect(persistOne).not.toHaveBeenCalled();
  });

  it('falls back to one job at a time when the batch write fails', async () => {
    const redis = fakeRedis();
    const persistMany = vi.fn(async () => { throw new Error('mongo down'); });
    const persistOne = vi.fn(async (value) => { if (value.idempotency_key === 'bad') throw new Error('still failing'); });
    const log = { warn: vi.fn(), error: vi.fn() };
    await processEntries(redis, [entry('1-0'), entry('2-0', { ...job, idempotency_key: 'bad' }), entry('3-0')],
      { persistMany, persistOne, log });
    expect(persistOne).toHaveBeenCalledTimes(3);
    const acked = redis.eval.mock.calls.map(call => call[4]);
    expect(acked).toEqual(['1-0', '3-0']);
    expect(log.warn).toHaveBeenCalledWith('[gateway] persist job failed, will retry', { id: '2-0', deliveries: 1 });
  });

  it('does not acknowledge or log a successful move when the dead stream cannot be written', async () => {
    const redis = fakeRedis();
    const log = { warn: vi.fn(), error: vi.fn() };
    redis.eval.mockRejectedValueOnce(new Error('fixture dead-stream write failed'));
    await processEntries(redis, [entry('2-0', 'not json')], { log });
    expect(redis.multi).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledExactlyOnceWith('[gateway] persist dead-letter move unconfirmed',
      { id: '2-0', reason: 'UNREADABLE_JOB' });
  });

  it('does not report another move when an entry is already out of the pending list', async () => {
    const redis = fakeRedis();
    const log = { warn: vi.fn(), error: vi.fn() };
    redis.eval.mockResolvedValueOnce(0);
    await processEntries(redis, [entry('2-0', 'not json')], { log });
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    expect(redis.multi).not.toHaveBeenCalled();
  });

  it('sends an unreadable entry straight to the dead stream', async () => {
    const redis = fakeRedis();
    const persistMany = vi.fn(async () => {});
    await processEntries(redis, [entry('1-0'), entry('2-0', 'not json'), entry('3-0')],
      { persistMany, persistOne: vi.fn(), log: { error: vi.fn() } });
    expect(redis.eval).toHaveBeenNthCalledWith(1, expect.any(String), 2, PERSIST_STREAM, PERSIST_DEAD_STREAM,
      'gateway-persist', '2-0', 'UNREADABLE_JOB', 'not json');
    expect(persistMany.mock.calls[0][0]).toHaveLength(2);
    expect(redis.eval).toHaveBeenCalledWith(expect.any(String), 1, PERSIST_STREAM, 'gateway-persist', '1-0', '3-0');
  });
});

describe('persistence backlog probes', () => {
  it('retains the measured stream length when the pending count stalls', async () => {
    const redis = { xlen: async () => 123, xpending: async () => new Promise(() => {}) };
    await expect(getPersistBacklog(redis, 15)).resolves.toEqual({ length: 123, pending: null });
  });

  it('reports genuine zero separately from failed and malformed measurements', async () => {
    const failed = { xlen: async () => { throw new Error('fixture'); }, xpending: async () => [0] };
    await expect(getPersistBacklog(failed, 15)).resolves.toEqual({ length: null, pending: 0 });
    await expect(getPersistBacklog({ xlen: async () => '0', xpending: async () => ['?'] }, 15))
      .resolves.toEqual({ length: 0, pending: null });
  });
});

describe('isPersistBacklogHigh', () => {
  it('is true only when the stream is longer than the alert threshold', () => {
    expect(isPersistBacklogHigh({ length: PERSIST_BACKLOG_ALERT })).toBe(false);
    expect(isPersistBacklogHigh({ length: PERSIST_BACKLOG_ALERT + 1 })).toBe(true);
    expect(isPersistBacklogHigh({ length: null })).toBe(false);
  });
});
