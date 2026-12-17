import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  events: new Map(),
  insertOne: vi.fn(),
  findOne: vi.fn(),
  createIndex: vi.fn(),
  collection: vi.fn(),
}));

vi.mock('../../src/db/client.js', () => ({ getDb: async () => ({ collection: store.collection }) }));

import { appendGatewayUsageEvent, buildGatewayUsageEvent, ensureGatewayUsageEventIndexes } from '../../src/db/gatewayUsageEvents.js';

const input = {
  attemptId: '11111111-1111-4111-8111-111111111111',
  requestId: '22222222-2222-4222-8222-222222222222',
  accountEmail: 'Member@Example.test',
  product: 'web',
  operation: 'chat_text',
  credentialId: '33333333-3333-4333-8333-333333333333',
  status: 'SUCCEEDED',
  occurredAt: new Date('2025-07-15T10:30:00Z'),
  latencyMs: 143,
  retries: 1,
  usage: { source: 'observed', inputTokens: 12, outputTokens: 0 },
};
const eventId = `attempt-final:${input.attemptId}`;

beforeEach(() => {
  vi.resetAllMocks();
  store.events.clear();
  store.collection.mockReturnValue(store);
  store.insertOne.mockImplementation(async (event) => {
    if (store.events.has(event._id)) throw Object.assign(new Error('duplicate'), { code: 11000 });
    store.events.set(event._id, structuredClone(event));
    return { acknowledged: true };
  });
  store.findOne.mockImplementation(async ({ _id }) => store.events.get(_id) ?? null);
});

describe('gateway usage event ledger', () => {
  it('buildGatewayUsageEvent matches the document appendGatewayUsageEvent inserts', async () => {
    await appendGatewayUsageEvent(input);
    expect(buildGatewayUsageEvent(input)).toEqual(store.insertOne.mock.calls[0][0]);
  });

  it('stores only package-shaped advisory versions on Coatcard usage rows', async () => {
    const coatcard = { ...input, product: 'coatcard', reportedAppVersion: '2.4.1-beta.2+linux-x64' };
    await expect(appendGatewayUsageEvent(coatcard)).resolves.toMatchObject({ status: 'created' });
    expect(store.events.get(eventId)).toHaveProperty('reported_app_version', coatcard.reportedAppVersion);
    await expect(appendGatewayUsageEvent({ ...coatcard, reportedAppVersion: '3.0.0' })).resolves.toMatchObject({ status: 'conflict' });
    for (const version of [null, '2.4.1\n', '01.1.0', 'version=2.4.1', '2.4.1, 3.0.0', '1.0.0-' + 'a'.repeat(64)]) {
      expect(buildGatewayUsageEvent({ ...coatcard, reportedAppVersion: version })).not.toHaveProperty('reported_app_version');
    }
    expect(buildGatewayUsageEvent({ ...coatcard, product: 'flow' })).not.toHaveProperty('reported_app_version');
  });

  it('copies the developer API key ID when one is supplied', () => {
    const apiKeyId = '0f58fea4-8b51-41ad-861b-5b4ffa62ec7d';
    expect(buildGatewayUsageEvent({ ...input, product: 'api', apiKeyId })).toHaveProperty('api_key_id', apiKeyId);
    expect(buildGatewayUsageEvent(input)).not.toHaveProperty('api_key_id');
  });

  it('persists only normalized metadata with a majority write', async () => {
    await expect(appendGatewayUsageEvent({
      ...input,
      prompt: 'provider prompt',
      credential: 'unwrapped credential',
      usage: { ...input.usage, rawProviderPayload: { text: 'provider response' } },
    })).resolves.toEqual({ status: 'created', eventId });

    expect(store.collection).toHaveBeenCalledExactlyOnceWith('gateway_usage_events');
    expect(store.insertOne).toHaveBeenCalledWith({
      _id: eventId,
      attempt_id: input.attemptId,
      request_id: input.requestId,
      account_email: 'member@example.test',
      product: 'web',
      operation: 'chat_text',
      credential_id: input.credentialId,
      status: 'SUCCEEDED',
      occurred_at: input.occurredAt,
      latency_ms: 143,
      retries: 1,
      usage: { source: 'observed', input_tokens: 12, output_tokens: 0 },
    }, { writeConcern: { w: 'majority' } });
  });

  it('replays identical concurrent writes after a majority read', async () => {
    const results = await Promise.all([
      appendGatewayUsageEvent(input),
      appendGatewayUsageEvent({ ...input, accountEmail: 'member@example.test' }),
    ]);

    expect(results).toEqual([{ status: 'created', eventId }, { status: 'replayed', eventId }]);
    expect(store.events.size).toBe(1);
    expect(store.findOne).toHaveBeenCalledWith(
      { _id: eventId },
      { readConcern: { level: 'majority' }, readPreference: 'primary' },
    );
  });

  it('returns conflict when a retry changes normalized usage', async () => {
    await appendGatewayUsageEvent(input);

    await expect(appendGatewayUsageEvent({ ...input, usage: { ...input.usage, source: 'estimated' } }))
      .resolves.toEqual({ status: 'conflict', eventId });
    expect(store.events.get(eventId).usage.source).toBe('observed');
  });

  it('distinguishes estimated counters from unknown usage', async () => {
    await appendGatewayUsageEvent({
      ...input, usage: { source: 'estimated', audioInputDurationMs: 100 },
    });
    await appendGatewayUsageEvent({
      ...input, attemptId: '44444444-4444-4444-8444-444444444444', accountEmail: null,
      status: 'UNRESOLVED', usage: null, latencyMs: null,
    });

    expect([...store.events.values()]).toMatchObject([
      { usage: { source: 'estimated', audio_input_duration_ms: 100 } },
      { usage: null, account_email: null, latency_ms: null, status: 'UNRESOLVED' },
    ]);
  });

  it.each([
    { status: 'STARTED' },
    { occurredAt: new Date(NaN) },
    { credentialId: 'unwrapped credential' },
    { usage: { source: 'observed', inputTokens: -1 } },
    { usage: { source: 'observed', inputTokens: Number.MAX_SAFE_INTEGER + 1 } },
    { usage: { source: 'observed', rawProviderPayload: {} } },
  ])('rejects invalid event metadata before touching MongoDB', async (override) => {
    await expect(appendGatewayUsageEvent({ ...input, ...override })).rejects.toBeInstanceOf(TypeError);
    expect(store.collection).not.toHaveBeenCalled();
  });

  it('requires a majority-visible record before treating a duplicate as durable', async () => {
    await appendGatewayUsageEvent(input);
    store.findOne.mockResolvedValueOnce(null);

    await expect(appendGatewayUsageEvent(input)).rejects.toThrow('not majority committed');
  });

  it('fails closed on unacknowledged and failed writes', async () => {
    store.insertOne.mockResolvedValueOnce({ acknowledged: false });
    await expect(appendGatewayUsageEvent(input)).rejects.toThrow('not acknowledged');

    store.insertOne.mockRejectedValueOnce(new Error('MongoDB unavailable'));
    await expect(appendGatewayUsageEvent(input)).rejects.toThrow('MongoDB unavailable');
    expect(store.findOne).not.toHaveBeenCalled();
  });

  it('indexes account reads and cross-app admin date windows', async () => {
    await ensureGatewayUsageEventIndexes();

    expect(store.createIndex).toHaveBeenCalledWith({
      account_email: 1, product: 1, occurred_at: -1, _id: -1,
    });
    expect(store.createIndex).toHaveBeenCalledWith({ product: 1, occurred_at: -1, _id: -1 });
    expect(store.createIndex).toHaveBeenCalledWith({ account_email: 1, occurred_at: -1 });
  });

  it('creates the partial API key and date index', async () => {
    await ensureGatewayUsageEventIndexes();

    expect(store.createIndex).toHaveBeenCalledWith(
      { api_key_id: 1, occurred_at: -1 },
      { partialFilterExpression: { api_key_id: { $exists: true } } },
    );
  });
});
