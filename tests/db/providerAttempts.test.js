import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ attempts: [] }));

function matches(record, filter) {
  return Object.entries(filter).every(([key, value]) => record[key] === value);
}

const db = vi.hoisted(() => {
  const collection = {
    insertOne: vi.fn(async attempt => {
      if (state.attempts.some(existing => existing.request_id === attempt.request_id && existing.attempt_number === attempt.attempt_number)) {
        const error = new Error('duplicate key');
        error.code = 11000;
        throw error;
      }
      state.attempts.push({ ...attempt });
      return { acknowledged: true, insertedId: attempt.attempt_id };
    }),
    findOneAndUpdate: vi.fn(async (filter, update) => {
      const attempt = state.attempts.find(item => matches(item, filter));
      if (!attempt) return null;
      Object.assign(attempt, update.$set);
      return { ...attempt };
    }),
    createIndex: vi.fn().mockResolvedValue('ok'),
  };
  return { collection: vi.fn(name => {
    if (name !== 'gateway_provider_attempts') throw new Error(`Unexpected collection: ${name}`);
    return collection;
  }) };
});

vi.mock('../../src/db/client.js', () => ({ getDb: vi.fn(async () => db) }));

import {
  beginProviderAttempt,
  ensureProviderAttemptIndexes,
  finishProviderAttempt,
  PROVIDER_ATTEMPT_STATES,
} from '../../src/db/providerAttempts.js';

const input = {
  requestId: 'request-1',
  attemptNumber: 1,
  credentialId: '00000000-0000-4000-8000-000000000abc',
};

beforeEach(() => {
  state.attempts.length = 0;
  vi.clearAllMocks();
});

describe('provider attempt ledger', () => {
  it('persists a provider attempt before it can be finalized', async () => {
    const attempt = await beginProviderAttempt({ ...input, credentialId: input.credentialId.toUpperCase() });
    expect(attempt).toMatchObject({
      request_id: input.requestId,
      attempt_number: input.attemptNumber,
      credential_id: input.credentialId,
      state: PROVIDER_ATTEMPT_STATES.STARTED,
    });
    expect(state.attempts).toHaveLength(1);
    expect(attempt).not.toHaveProperty('credential_lease_token');
    expect(db.collection('gateway_provider_attempts').insertOne).toHaveBeenCalledWith(
      attempt, { writeConcern: { w: 'majority' } },
    );
  });

  it('persists the normalized lease token for recovery when supplied', async () => {
    const credentialLeaseToken = '00000000-0000-4000-8000-000000000def';
    await beginProviderAttempt({ ...input, credentialLeaseToken: credentialLeaseToken.toUpperCase() });
    expect(state.attempts[0].credential_lease_token).toBe(credentialLeaseToken);
  });

  it.each([null, '', 'invalid'])('rejects an invalid optional lease token before writing (%s)', async credentialLeaseToken => {
    await expect(beginProviderAttempt({ ...input, credentialLeaseToken })).rejects.toThrow('credentialLeaseToken must be a UUID');
    expect(db.collection('gateway_provider_attempts').insertOne).not.toHaveBeenCalled();
  });

  it.each([undefined, null, '', 'invalid'])('rejects an invalid credential ID before writing (%s)', async credentialId => {
    await expect(beginProviderAttempt({ ...input, credentialId })).rejects.toThrow('credentialId must be a UUID');
    expect(db.collection('gateway_provider_attempts').insertOne).not.toHaveBeenCalled();
  });

  it('fails when the insert is not acknowledged', async () => {
    const collection = db.collection('gateway_provider_attempts');
    collection.insertOne.mockResolvedValueOnce({ acknowledged: false });
    await expect(beginProviderAttempt(input))
      .rejects.toThrow('Provider attempt write was not acknowledged');
    expect(state.attempts).toHaveLength(0);
  });

  it('propagates store errors on start and finalization', async () => {
    const collection = db.collection('gateway_provider_attempts');
    const error = new Error('write concern failed');
    collection.insertOne.mockRejectedValueOnce(error);
    await expect(beginProviderAttempt(input)).rejects.toBe(error);
    await beginProviderAttempt(input);
    collection.findOneAndUpdate.mockRejectedValueOnce(error);
    await expect(finishProviderAttempt({ ...input, state: PROVIDER_ATTEMPT_STATES.FAILED })).rejects.toBe(error);
    expect(state.attempts[0].state).toBe(PROVIDER_ATTEMPT_STATES.STARTED);
  });

  it('finalizes once and preserves ambiguous outcomes as unresolved', async () => {
    await beginProviderAttempt(input);
    expect(await finishProviderAttempt({
      requestId: 'request-1', attemptNumber: 1, state: PROVIDER_ATTEMPT_STATES.UNRESOLVED,
    })).toMatchObject({ status: 'finished', attempt: { state: PROVIDER_ATTEMPT_STATES.UNRESOLVED } });
    expect(await finishProviderAttempt({
      requestId: 'request-1', attemptNumber: 1, state: PROVIDER_ATTEMPT_STATES.SUCCEEDED,
    })).toEqual({ status: 'not_found_or_already_finished' });
  });

  it('lets one finalization win when terminal writes race', async () => {
    await beginProviderAttempt(input);
    const results = await Promise.all([
      finishProviderAttempt({ ...input, state: PROVIDER_ATTEMPT_STATES.FAILED }),
      finishProviderAttempt({ ...input, state: PROVIDER_ATTEMPT_STATES.SUCCEEDED }),
    ]);

    expect(results.map(result => result.status).sort()).toEqual(['finished', 'not_found_or_already_finished']);
    expect(state.attempts[0].state).toBe(results.find(result => result.status === 'finished').attempt.state);
    expect(db.collection('gateway_provider_attempts').findOneAndUpdate).toHaveBeenCalledWith(
      { request_id: input.requestId, attempt_number: input.attemptNumber, state: PROVIDER_ATTEMPT_STATES.STARTED },
      { $set: { state: expect.any(String), updated_at: expect.any(Date), finished_at: expect.any(Date) } },
      { returnDocument: 'after', includeResultMetadata: false, writeConcern: { w: 'majority' } },
    );
  });

  it('uses a unique attempt number within each admission', async () => {
    await beginProviderAttempt(input);
    await expect(beginProviderAttempt(input)).rejects.toMatchObject({ code: 11000 });
  });

  it('creates reconciliation indexes without selecting a retention period', async () => {
    await ensureProviderAttemptIndexes();
    const calls = db.collection('gateway_provider_attempts').createIndex.mock.calls;
    expect(calls).toContainEqual([{ request_id: 1, attempt_number: 1 }, { unique: true }]);
    expect(calls).toHaveLength(3);
  });
});
