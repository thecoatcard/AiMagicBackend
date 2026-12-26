import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyOwnerProductEntitlement } from '../../../src/gateway/ownerProductEntitlement.js';

const redisMock = vi.hoisted(() => ({ eval: vi.fn(), get: vi.fn(), hmget: vi.fn(), hgetall: vi.fn() }));
const admissions = vi.hoisted(() => ({
  find: vi.fn(), create: vi.fn(), claim: vi.fn(), discard: vi.fn(), adopt: vi.fn(),
}));
vi.mock('../../../src/gateway/executionIndexes.js', () => ({ ensureGatewayExecutionIndexes: vi.fn(async () => {}) }));
vi.mock('../../../src/db/admissions.js', async original => ({
  ...await original(), findGatewayAdmissionReplay: admissions.find, createOrGetAdmission: admissions.create,
  claimAdmissionReservationAndDispatch: admissions.claim, discardUnclaimedAdmission: admissions.discard,
  adoptGatewayFastReceipt: admissions.adopt,
}));
const readiness = vi.hoisted(() => ({ ensure: vi.fn(), enabled: vi.fn() }));
const pipeline = {
  eval: vi.fn(),
  hset: vi.fn(),
  xadd: vi.fn(),
  exec: vi.fn(),
};

vi.mock('../../../src/redis/client.js', () => ({
  getRedis: () => ({ multi: () => pipeline, ...redisMock }),
}));
vi.mock('../../../src/redis/gatewayReservation.js', async importOriginal => ({
  ...(await importOriginal()),
  ensureGatewayQuotaReady: readiness.ensure,
  isGatewayQuotaRecoveryEnabled: readiness.enabled,
}));

const { ADMIT_LUA, PERSIST_STREAM, fastAdmit, fastFinish, findFastAdmissionReplay } = await import('../../../src/gateway/fast/fastStore.js');

const lease = { accountEmail: 'user@test.com', installationId: 'inst-1', product: 'dictation', reservationId: 'res-1', leaseToken: 'tok' };

describe('fastFinish', () => {
  beforeEach(() => {
    pipeline.eval.mockClear();
    pipeline.hset.mockClear();
    pipeline.xadd.mockClear();
    pipeline.exec.mockReset();
    pipeline.exec.mockResolvedValue([[null, 1], [null, '1-0']]);
  });

  it('counts fast enqueues only from a confirmed stream receipt', async () => {
    const freshness = { observe: vi.fn() };
    const job = { request_id: 'r1', attempts: [{}] };
    const args = { lease, requestId: 'r1', state: 'SUCCEEDED', usage: null, job, releaseLease: false };
    pipeline.exec.mockResolvedValueOnce(null).mockResolvedValueOnce([[null, 1], [null, '42-0']]);
    await expect(fastFinish(args, { freshness })).rejects.toThrow('Redis did not acknowledge');
    expect(freshness.observe).not.toHaveBeenCalled();
    await fastFinish(args, { freshness });
    expect(freshness.observe).toHaveBeenCalledExactlyOnceWith('queued', 'r1');
  });

  it('updates status only through the guarded Lua command and still queues persistence', async () => {
    const job = { request_id: 'r1', state: 'SUCCEEDED' };
    pipeline.exec.mockResolvedValueOnce([[null, 0], [null, '42-0']]);
    await fastFinish({ lease, requestId: 'r1', state: 'SUCCEEDED', usage: null, job, releaseLease: false });
    expect(pipeline.eval).toHaveBeenCalledWith(expect.stringContaining("'request_id'"), 1,
      'gateway:fast:req:r1', 'r1', 'SUCCEEDED', 'null', expect.any(Number), 86400);
    expect(pipeline.hset).not.toHaveBeenCalled();
    expect(pipeline.xadd).toHaveBeenCalledOnce();
  });

  it('adds the persist job without a MAXLEN cap', async () => {
    const job = { request_id: 'r1', state: 'SUCCEEDED' };
    await fastFinish({ lease, requestId: 'r1', state: 'SUCCEEDED', usage: null, job, releaseLease: false });

    // A cap would silently drop jobs that MongoDB has not written yet.
    expect(pipeline.xadd).toHaveBeenCalledTimes(1);
    expect(pipeline.xadd).toHaveBeenCalledWith(PERSIST_STREAM, '*', 'job', JSON.stringify(job));
    expect(pipeline.xadd.mock.calls[0]).not.toContain('MAXLEN');
  });

  it.each([null, [], [[null, 1], [null, null]], [[null, 1], [new Error('synthetic XADD error'), null]]].map(response => ({ response })))(
    'rejects unacknowledged gateway publication: %j', async ({ response }) => {
      pipeline.exec.mockResolvedValueOnce(response);
      await expect(fastFinish({ lease, requestId: 'r1', state: 'SUCCEEDED', job: {}, releaseLease: false }))
        .rejects.toThrow();
    },
  );
});

beforeEach(() => {
  redisMock.get.mockReset().mockResolvedValue(null);
  redisMock.hgetall.mockReset().mockResolvedValue({});
  admissions.find.mockReset().mockResolvedValue(null);
  admissions.create.mockReset().mockResolvedValue({ status: 'created', admission: { request_id: 'fixture-id' } });
  admissions.claim.mockReset().mockResolvedValue({ status: 'transitioned' });
  admissions.discard.mockReset().mockResolvedValue(undefined);
  admissions.adopt.mockReset().mockImplementation(async (_, receipt) => ({
    request_id: receipt.requestId, payload_hash: receipt.payloadHash, state: receipt.state, created_at: new Date(receipt.createdMs),
  }));
});

const admitInput = {
  request: { accountEmail: 'user@test.com', installationId: 'inst-1', product: 'dictation', operation: 'chat',
    idempotencyKey: 'idem-1', payload: { a: 1 } },
  reservation: { limits: { requests: 10, tokens: 1000, concurrent: 2 }, units: { requests: 1, tokens: 100, concurrent: 1 },
    quotaTtlSeconds: 86400, leaseTtlSeconds: 120 },
  maxProviderMs: 60_000,
};
it('reads matching fast receipts without triggering quota admission and rejects mismatched pointer scope', async () => {
  const { canonicalPayloadHash } = await import('../../../src/db/admissions.js');
  const { request } = admitInput;
  const meta = { account_email: request.accountEmail, installation_id: request.installationId,
    product: request.product, operation: request.operation, idempotency_key: request.idempotencyKey };
  const tuple = ['id-1', canonicalPayloadHash(request.payload), 'SUCCEEDED', String(Date.now()), JSON.stringify(meta)];
  redisMock.eval.mockClear();
  readiness.ensure.mockClear();
  redisMock.get.mockResolvedValue('id-1');
  redisMock.hmget.mockResolvedValue(tuple);
  await expect(findFastAdmissionReplay(request)).resolves.toEqual({ status: 'replayed', requestId: 'id-1', state: 'SUCCEEDED' });
  await expect(findFastAdmissionReplay({ ...request, payload: { a: 2 } })).resolves.toEqual({ status: 'conflict', requestId: 'id-1' });
  await expect(findFastAdmissionReplay({ ...request, installationId: 'other' })).rejects.toThrow('could not be verified');
  expect(redisMock.get).toHaveBeenCalledWith(expect.stringMatching(/^gateway:fast:idem:[a-f0-9]{64}$/));
  expect(readiness.ensure).not.toHaveBeenCalled();
  expect(redisMock.eval).not.toHaveBeenCalled();
});

// eval(script, numKeys, ...keys, ...argv): ARGV[15] sits at 2 + 6 keys + 14 values.
const FLAG_INDEX = 2 + 6 + 14;

describe('fastAdmit recovery guard', () => {
  beforeEach(() => {
    redisMock.eval.mockReset();
    readiness.ensure.mockReset();
    readiness.enabled.mockReset();
    readiness.ensure.mockResolvedValue(undefined);
    readiness.enabled.mockReturnValue(true);
  });

  it('rejects unmarked native zero caps, accepts verified-owner zero caps, and preserves configured API zero', async () => {
    const unmarked={...admitInput.reservation,limits:{requests:0,tokens:0,concurrent:2}};
    await expect(fastAdmit({...admitInput,reservation:unmarked})).rejects.toThrow('limits.requests');
    expect(redisMock.eval).not.toHaveBeenCalled();
    const accountId='a'.repeat(24);
    const owner=applyOwnerProductEntitlement(admitInput.reservation,{valid:true,role:'owner',product:'dictation',accountId,verifiedAccountId:accountId});
    redisMock.eval.mockResolvedValueOnce([1,'reserved']);
    await expect(fastAdmit({...admitInput,reservation:owner})).resolves.toMatchObject({status:'created'});
    redisMock.eval.mockResolvedValueOnce([1,'reserved']);
    await expect(fastAdmit({...admitInput,request:{...admitInput.request,product:'api'},reservation:{...unmarked,limits:{requests:0,tokens:100,concurrent:2}}})).resolves.toMatchObject({status:'created'});
  });

  it('passes the ready key and the recovery flag', async () => {
    redisMock.eval.mockResolvedValueOnce([1, 'reserved']);
    await fastAdmit(admitInput);

    const args = redisMock.eval.mock.calls[0];
    expect(args[0]).toBe(ADMIT_LUA);
    expect(args[1]).toBe(6);
    expect(args[7]).toBe('gateway:ready:v2');
    expect(args[FLAG_INDEX]).toBe('1');
    expect(readiness.ensure).toHaveBeenCalledWith();
  });

  it('sends flag 0 when recovery is off', async () => {
    readiness.enabled.mockReturnValue(false);
    redisMock.eval.mockResolvedValueOnce([1, 'reserved']);
    await fastAdmit(admitInput);
    expect(redisMock.eval.mock.calls[0][FLAG_INDEX]).toBe('0');
  });

  it('recovers once and retries when the ready key is missing', async () => {
    redisMock.eval.mockResolvedValueOnce([0, 'recovering']).mockResolvedValueOnce([1, 'reserved']);
    const result = await fastAdmit(admitInput);

    expect(readiness.ensure).toHaveBeenLastCalledWith({ force: true });
    expect(redisMock.eval).toHaveBeenCalledTimes(2);
    expect(result.status).toBe('created');
  });

  it('answers recovering when Redis is still not ready after two recovery attempts', async () => {
    redisMock.eval.mockResolvedValue([0, 'recovering']);
    await expect(fastAdmit(admitInput)).resolves.toEqual({ status: 'denied', reason: 'recovering' });
    expect(redisMock.eval).toHaveBeenCalledTimes(3);
  });
});
