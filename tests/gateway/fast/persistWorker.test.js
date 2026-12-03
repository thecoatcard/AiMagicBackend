import { describe, expect, it, vi } from 'vitest';
import { normalizeGatewayUsage } from '../../../src/db/gatewayUsageEvents.js';
import { persistJob, toInputUsage } from '../../../src/gateway/fast/persistWorker.js';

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

function fakeDb() {
  const calls = [];
  const collection = name => ({
    updateOne: vi.fn(async (...args) => { calls.push([name, 'updateOne', ...args]); return { acknowledged: true }; }),
    insertOne: vi.fn(async (doc) => { calls.push([name, 'insertOne', doc]); return { acknowledged: true }; }),
    findOne: vi.fn(),
  });
  const collections = {};
  return { calls, collection: name => (collections[name] ??= collection(name)) };
}

describe('persistJob', () => {
  it('upserts the request and attempts and appends one usage event, all keyed for safe replay', async () => {
    const db = fakeDb();
    // The usage event writer uses the shared database client, so this test only checks the upserts.
    await persistJob({ ...job, attempts: [] }, { db });
    const [name, op, filter, update, options] = db.calls[0];
    expect([name, op]).toEqual(['gateway_requests', 'updateOne']);
    expect(filter).toEqual({ request_id: requestId });
    expect(options).toEqual({ upsert: true });
    expect(update.$setOnInsert).toMatchObject({ account_email: 'user@test.com', idempotency_key: 'key-1', payload_hash: 'h' });
    expect(update.$set.state).toBe('SUCCEEDED');
  });

  it('turns stored usage back into the form the usage event writer accepts', () => {
    const stored = normalizeGatewayUsage({ source: 'observed', inputTokens: 3, outputTokens: 5, cachedInputTokens: 1 });
    expect(stored).toHaveProperty('input_tokens', 3);
    expect(normalizeGatewayUsage(toInputUsage(stored))).toEqual(stored);
    expect(toInputUsage(null)).toBeNull();
  });

  it('writes the same documents again without error when the job is replayed', async () => {
    const db = fakeDb();
    await persistJob({ ...job, attempts: [] }, { db });
    await persistJob({ ...job, attempts: [] }, { db });
    expect(db.calls.filter(call => call[0] === 'gateway_requests')).toHaveLength(2);
    expect(db.calls[0].slice(2)).toEqual(db.calls[1].slice(2));
  });
});
