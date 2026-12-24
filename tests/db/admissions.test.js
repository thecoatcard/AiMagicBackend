import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ admissions: [] }));

function matches(record, filter) {
  return Object.entries(filter).every(([key, expected]) => record[key] === expected);
}

const db = vi.hoisted(() => {
  const collection = {
      insertOne: vi.fn(async record => {
        const duplicate = state.admissions.some(existing => matches(existing, {
          account_email: record.account_email,
          installation_id: record.installation_id,
          product: record.product,
          operation: record.operation,
          idempotency_key: record.idempotency_key,
        }));
        if (duplicate) {
          const error = new Error('duplicate key');
          error.code = 11000;
          throw error;
        }
        state.admissions.push({ ...record });
        return { acknowledged: true, insertedId: record.request_id };
      }),
      findOne: vi.fn(async filter => state.admissions.find(record => matches(record, filter)) ?? null),
      find: vi.fn(),
      findOneAndUpdate: vi.fn(async (filter, update) => {
        const record = state.admissions.find(item => matches(item, filter));
        if (!record) return { ok: 1, value: null };
        Object.assign(record, update.$set);
        return { ok: 1, value: { ...record } };
      }),
    createIndex: vi.fn().mockResolvedValue('ok'),
  };
  return {
    collection(name) {
      if (name !== 'gateway_requests') throw new Error(`Unexpected collection: ${name}`);
      return collection;
    },
  };
});

vi.mock('../../src/db/client.js', () => ({ getDb: vi.fn(async () => db) }));

import {
  ADMISSION_STATES,
  canonicalPayloadHash,
  claimAdmissionDispatch,
  claimAdmissionReservationAndDispatch,
  confirmAdmissionReservation,
  createOrGetAdmission,
  ensureAdmissionIndexes,
  findGatewayAdmissionReplay,
  listGatewayReconciliationCandidates,
  transitionAdmission,
} from '../../src/db/admissions.js';

const input = {
  accountEmail: 'User@Example.Test',
  installationId: 'install-1',
  product: 'web',
  operation: 'generate',
  idempotencyKey: 'retry-1',
  payload: { prompt: 'hello', options: { temperature: 0.2 }, parts: ['first', 'second'] },
};
const leaseToken = '11111111-1111-4111-8111-111111111111';
const otherLeaseToken = '22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  state.admissions.length = 0;
  vi.clearAllMocks();
});

describe('canonicalPayloadHash()', () => {
  it('is invariant to object key order but preserves array order', () => {
    expect(canonicalPayloadHash({ b: 2, a: { y: true, x: null } }))
      .toBe(canonicalPayloadHash({ a: { x: null, y: true }, b: 2 }));
    expect(canonicalPayloadHash(['first', 'second']))
      .not.toBe(canonicalPayloadHash(['second', 'first']));
  });

  it('rejects values that are not valid JSON request payloads', () => {
    expect(() => canonicalPayloadHash({ n: Number.NaN })).toThrow('JSON values');
    expect(() => canonicalPayloadHash({ callback() {} })).toThrow('JSON values');
  });

  it('rejects sparse arrays, including nested arrays', () => {
    expect(() => canonicalPayloadHash(Array(1))).toThrow('sparse arrays');
    expect(() => canonicalPayloadHash({ parts: Array(2) })).toThrow('sparse arrays');
  });
});

it('looks up an existing receipt only in its original account, installation, product and operation', async () => {
  const { admission } = await createOrGetAdmission(input);
  const col = db.collection('gateway_requests');
  const requestId = admission.request_id;
  await expect(findGatewayAdmissionReplay(input)).resolves.toMatchObject({ status: 'replayed', requestId });
  await expect(findGatewayAdmissionReplay({ ...input, payload: { prompt: 'different' } })).resolves.toEqual({ status: 'conflict', requestId });
  await expect(findGatewayAdmissionReplay({ ...input, installationId: 'other' })).resolves.toBeNull();
  await expect(findGatewayAdmissionReplay({ ...input, accountEmail: 'other@example.test' })).resolves.toBeNull();
  expect(col.insertOne).toHaveBeenCalledOnce();
  expect(col.findOneAndUpdate).not.toHaveBeenCalled();
});

describe('createOrGetAdmission()', () => {
  it('persists an admission before returning it', async () => {
    const result = await createOrGetAdmission(input);

    expect(result.status).toBe('created');
    expect(result.admission).toMatchObject({
      account_email: 'user@example.test',
      installation_id: input.installationId,
      state: ADMISSION_STATES.ADMITTED,
    });
    expect(state.admissions).toHaveLength(1);
    expect(result.admission.payload_hash).toHaveLength(64);
    expect(db.collection('gateway_requests').insertOne)
      .toHaveBeenCalledWith(result.admission, { writeConcern: { w: 'majority' } });
  });

  it('returns the original admission for a matching scoped retry', async () => {
    const first = await createOrGetAdmission(input);
    const retry = await createOrGetAdmission({ ...input, payload: { parts: ['first', 'second'], options: { temperature: 0.2 }, prompt: 'hello' } });

    expect(retry).toMatchObject({ status: 'replayed', admission: { request_id: first.admission.request_id } });
    expect(state.admissions).toHaveLength(1);
    expect(db.collection('gateway_requests').findOne).toHaveBeenCalledWith(
      {
        account_email: 'user@example.test',
        installation_id: input.installationId,
        product: input.product,
        operation: input.operation,
        idempotency_key: input.idempotencyKey,
      },
      { readConcern: { level: 'majority' }, readPreference: 'primary' },
    );
  });

  it('reports a conflict when a scoped idempotency key is reused with a changed payload', async () => {
    await createOrGetAdmission(input);
    const conflict = await createOrGetAdmission({ ...input, payload: { prompt: 'changed' } });

    expect(conflict.status).toBe('conflict');
    expect(state.admissions).toHaveLength(1);
  });

  it('creates one admission when identical requests race', async () => {
    const results = await Promise.all([createOrGetAdmission(input), createOrGetAdmission(input)]);

    expect(results.map(result => result.status).sort()).toEqual(['created', 'replayed']);
    expect(results[0].admission.request_id).toBe(results[1].admission.request_id);
    expect(state.admissions).toHaveLength(1);
  });

  it('propagates a failed insert without claiming an admission', async () => {
    const collection = db.collection('gateway_requests');
    const error = new Error('MongoDB write failed');
    collection.insertOne.mockRejectedValueOnce(error);

    await expect(createOrGetAdmission(input)).rejects.toBe(error);
    expect(collection.findOne).not.toHaveBeenCalled();
    expect(state.admissions).toHaveLength(0);
  });

  it('fails closed on an unacknowledged insert', async () => {
    db.collection('gateway_requests').insertOne.mockResolvedValueOnce({ acknowledged: false });

    await expect(createOrGetAdmission(input)).rejects.toThrow('not acknowledged');
  });

  it('does not replay a duplicate that is not majority visible', async () => {
    await createOrGetAdmission(input);
    db.collection('gateway_requests').findOne.mockResolvedValueOnce(null);

    await expect(createOrGetAdmission(input)).rejects.toThrow('not majority committed');
  });
});

describe('reservation and dispatch claims', () => {
  it('requires a persisted reservation with the matching lease token', async () => {
    const { admission } = await createOrGetAdmission(input);
    const claim = { requestId: admission.request_id, leaseToken };

    await expect(claimAdmissionDispatch(claim)).resolves.toEqual({ status: 'not_found_or_state_changed' });
    await expect(confirmAdmissionReservation(claim)).resolves.toMatchObject({
      status: 'transitioned',
      admission: { state: ADMISSION_STATES.RESERVED, reservation_lease_token: leaseToken, reserved_at: expect.any(Date) },
    });
    await expect(confirmAdmissionReservation({ ...claim, leaseToken: otherLeaseToken }))
      .resolves.toEqual({ status: 'not_found_or_state_changed' });
    await expect(claimAdmissionDispatch({ ...claim, leaseToken: otherLeaseToken }))
      .resolves.toEqual({ status: 'not_found_or_state_changed' });
    await expect(claimAdmissionDispatch(claim)).resolves.toMatchObject({
      status: 'transitioned',
      admission: { state: ADMISSION_STATES.DISPATCHING, dispatch_claimed_at: expect.any(Date) },
    });
  });

  it('lets one caller claim dispatch when claims race', async () => {
    const { admission } = await createOrGetAdmission(input);
    const claim = { requestId: admission.request_id, leaseToken };
    await confirmAdmissionReservation(claim);

    const results = await Promise.all([claimAdmissionDispatch(claim), claimAdmissionDispatch(claim)]);

    expect(results.map(result => result.status).sort()).toEqual(['not_found_or_state_changed', 'transitioned']);
  });

  it('requires acknowledged majority transitions and rejects an unacknowledged claim', async () => {
    const { admission } = await createOrGetAdmission(input);
    const claim = { requestId: admission.request_id, leaseToken };
    const collection = db.collection('gateway_requests');
    await confirmAdmissionReservation(claim);
    collection.findOneAndUpdate.mockResolvedValueOnce({ ok: 0, value: { state: ADMISSION_STATES.DISPATCHING } });

    await expect(claimAdmissionDispatch(claim)).rejects.toThrow('not acknowledged');
    expect(collection.findOneAndUpdate.mock.calls.map(([, , options]) => options)).toEqual(Array(2).fill({
      returnDocument: 'after',
      includeResultMetadata: true,
      writeConcern: { w: 'majority' },
    }));
  });
});

describe('transitionAdmission()', () => {
  it.each([
    [ADMISSION_STATES.ADMITTED, ADMISSION_STATES.RESERVED],
    [ADMISSION_STATES.ADMITTED, ADMISSION_STATES.DISPATCHING],
    [ADMISSION_STATES.RESERVED, ADMISSION_STATES.DISPATCHING],
  ])('cannot bypass the reservation confirmation or claim from %s to %s', async (from, to) => {
    await expect(transitionAdmission({ requestId: 'request-1', from, to }))
      .rejects.toThrow('Invalid admission state transition');
    expect(db.collection('gateway_requests').findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('finalizes a claimed admission once and leaves its terminal state immutable', async () => {
    const { admission } = await createOrGetAdmission(input);
    const claim = { requestId: admission.request_id, leaseToken };
    await confirmAdmissionReservation(claim);
    await claimAdmissionDispatch(claim);
    const finish = { requestId: claim.requestId, from: ADMISSION_STATES.DISPATCHING, to: ADMISSION_STATES.UNRESOLVED };
    await expect(transitionAdmission(finish)).resolves.toMatchObject({
      status: 'transitioned', admission: { state: ADMISSION_STATES.UNRESOLVED },
    });
    await expect(transitionAdmission(finish)).resolves.toEqual({ status: 'not_found_or_state_changed' });
    await expect(transitionAdmission({
      requestId: claim.requestId, from: ADMISSION_STATES.UNRESOLVED, to: ADMISSION_STATES.DISPATCHING,
    })).rejects.toThrow('Invalid admission state transition');
  });

  it('prevents dispatch after a reserved admission is cancelled', async () => {
    const { admission } = await createOrGetAdmission(input);
    const claim = { requestId: admission.request_id, leaseToken };
    await confirmAdmissionReservation(claim);
    await expect(transitionAdmission({ requestId: claim.requestId, from: ADMISSION_STATES.RESERVED, to: ADMISSION_STATES.CANCELLED }))
      .resolves.toMatchObject({ status: 'transitioned', admission: { state: ADMISSION_STATES.CANCELLED } });
    await expect(claimAdmissionDispatch(claim)).resolves.toEqual({ status: 'not_found_or_state_changed' });
  });
});

describe('listGatewayReconciliationCandidates()', () => {
  const before = new Date('2026-11-30T12:10:00.000Z');
  const updatedAt = new Date('2026-11-30T12:00:00.000Z');
  const rows = [
    { request_id: 'request-a', updated_at: updatedAt },
    { request_id: 'request-b', updated_at: updatedAt },
  ];

  function mockPage(...pages) {
    const collection = db.collection('gateway_requests');
    const cursor = { sort: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), toArray: vi.fn() };
    for (const page of pages) cursor.toArray.mockResolvedValueOnce(page);
    collection.find.mockReset().mockReturnValue(cursor);
    return { collection, cursor };
  }

  it('reads old dispatch claims only and uses request ID to break a timestamp tie', async () => {
    const { collection, cursor } = mockPage(rows, rows.slice(1));
    const first = await listGatewayReconciliationCandidates({ before, limit: 1 });
    expect(first).toEqual({
      requestIds: ['request-a'],
      nextCursor: { updatedAt, requestId: 'request-a' },
    });
    const second = await listGatewayReconciliationCandidates({ before, limit: 1, after: first.nextCursor });
    expect(second).toEqual({ requestIds: ['request-b'], nextCursor: null });

    const filter = { state: ADMISSION_STATES.DISPATCHING, updated_at: { $lt: before } };
    const options = {
      projection: { _id: 0, request_id: 1, updated_at: 1 },
      readConcern: { level: 'majority' },
      readPreference: 'primary',
      maxTimeMS: 3000,
    };
    expect(collection.find).toHaveBeenNthCalledWith(1, filter, options);
    expect(collection.find).toHaveBeenNthCalledWith(2, {
      ...filter,
      $or: [
        { updated_at: { $gt: updatedAt } },
        { updated_at: updatedAt, request_id: { $gt: 'request-a' } },
      ],
    }, options);
    expect(cursor.sort.mock.calls).toEqual([
      [{ updated_at: 1, request_id: 1 }],
      [{ updated_at: 1, request_id: 1 }],
    ]);
    expect(cursor.limit.mock.calls).toEqual([[2], [2]]);
    expect(collection.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('returns an empty final page and accepts the maximum page size', async () => {
    const { cursor } = mockPage([]);
    await expect(listGatewayReconciliationCandidates({ before, limit: 100, after: null }))
      .resolves.toEqual({ requestIds: [], nextCursor: null });
    expect(cursor.limit).toHaveBeenCalledWith(101);
  });

  it.each([
    { before: '2026-11-30', limit: 1 },
    { before: new Date(NaN), limit: 1 },
    { before, limit: 0 },
    { before, limit: 101 },
    { before, limit: 1.5 },
    { before, limit: 1, after: { updatedAt: before, requestId: 'request-a' } },
    { before, limit: 1, after: { updatedAt, requestId: { $gt: '' } } },
  ])('rejects invalid cutoffs, page sizes, and cursors before calling MongoDB', async options => {
    const { collection } = mockPage();
    await expect(listGatewayReconciliationCandidates(options)).rejects.toThrow(TypeError);
    expect(collection.find).not.toHaveBeenCalled();
  });

  it('propagates a failed scan without changing any state', async () => {
    const { collection, cursor } = mockPage();
    const error = new Error('MongoDB scan failed');
    cursor.toArray.mockRejectedValueOnce(error);
    await expect(listGatewayReconciliationCandidates({ before, limit: 1 })).rejects.toBe(error);
    expect(collection.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe('claimAdmissionReservationAndDispatch()', () => {
  it('atomically transitions ADMITTED to DISPATCHING with reservation metadata once', async () => {
    const { admission } = await createOrGetAdmission(input);
    const claim = { requestId: admission.request_id, leaseToken: '00000000-0000-4000-8000-000000000001' };

    const first = await claimAdmissionReservationAndDispatch(claim);
    expect(first).toMatchObject({
      status: 'transitioned',
      admission: {
        request_id: admission.request_id,
        state: ADMISSION_STATES.DISPATCHING,
        reservation_lease_token: claim.leaseToken,
        reserved_at: expect.any(Date),
        dispatch_claimed_at: expect.any(Date),
      },
    });
    await expect(claimAdmissionReservationAndDispatch(claim)).resolves.toEqual({ status: 'not_found_or_state_changed' });
  });
});

describe('ensureAdmissionIndexes()', () => {
  it('creates unique request and idempotency indexes and supporting reconciliation indexes', async () => {
    await ensureAdmissionIndexes();
    const indexes = db.collection('gateway_requests').createIndex.mock.calls;
    expect(indexes).toContainEqual([
      { account_email: 1, installation_id: 1, product: 1, operation: 1, idempotency_key: 1 },
      { unique: true },
    ]);
    expect(indexes).toContainEqual([{ request_id: 1 }, { unique: true }]);
    expect(indexes).toContainEqual([{ state: 1, updated_at: 1, request_id: 1 }]);
    expect(indexes).toHaveLength(6);
  });

  it('admission indexes include the partial quota_retain_until index', async () => {
    await ensureAdmissionIndexes();
    expect(db.collection('gateway_requests').createIndex.mock.calls).toContainEqual([
      { quota_retain_until: 1 },
      { partialFilterExpression: { quota_retain_until: { $exists: true } } },
    ]);
  });
});
it('bound recovery admissions cannot replay an old unbound receipt or another account with same email/install/key',async()=>{
 const unbound={...input,product:'flow',operation:'flow_chat',idempotencyKey:'bound-fixture-key'};
 const bound={...unbound,recoveryAccountId:'a'.repeat(24)};
 const first=await createOrGetAdmission(bound);expect(first.status).toBe('created');
 expect(first.admission.recovery_account_id).toBe(bound.recoveryAccountId);
 expect((await createOrGetAdmission(bound)).status).toBe('replayed');
 expect((await createOrGetAdmission({...bound,recoveryAccountId:'b'.repeat(24)})).status).toBe('conflict');
 expect((await createOrGetAdmission(unbound)).status).toBe('conflict');
 expect((await findGatewayAdmissionReplay({...bound,recoveryAccountId:'b'.repeat(24)})).status).toBe('conflict');
});
it('bound recovery proof is written only in the exact account terminal transition, with no response bytes',async()=>{
 const bound={...input,product:'flow',operation:'flow_chat',idempotencyKey:'proof-key',recoveryAccountId:'a'.repeat(24)};
 const first=await createOrGetAdmission(bound);const requestId=first.admission.request_id;
 await claimAdmissionReservationAndDispatch({requestId,leaseToken});
 const proof={version:1,kind:'text',digest:'b'.repeat(64),event_count:2,byte_count:3};
 const other=await transitionAdmission({requestId,from:'DISPATCHING',to:'SUCCEEDED',recoveryAccountId:'c'.repeat(24),recoveryProof:proof});expect(other.status).toBe('not_found_or_state_changed');
 await expect(transitionAdmission({requestId,from:'DISPATCHING',to:'SUCCEEDED',recoveryAccountId:bound.recoveryAccountId,recoveryProof:{...proof,text:'private'}})).rejects.toThrow();
 const done=await transitionAdmission({requestId,from:'DISPATCHING',to:'SUCCEEDED',recoveryAccountId:bound.recoveryAccountId,recoveryProof:proof});expect(done.admission.recovery_output_proof).toEqual(proof);
 expect((await createOrGetAdmission(bound)).status).toBe('replayed');expect(state.admissions).toHaveLength(1);
});
