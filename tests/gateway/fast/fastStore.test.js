import { beforeEach, describe, expect, it, vi } from 'vitest';

const redisMock = vi.hoisted(() => ({ eval: vi.fn() }));
const readiness = vi.hoisted(() => ({ ensure: vi.fn(), enabled: vi.fn() }));
const pipeline = {
  eval: vi.fn(),
  hset: vi.fn(),
  xadd: vi.fn(),
  exec: vi.fn(),
};

vi.mock('../../../src/redis/client.js', () => ({
  getRedis: () => ({ multi: () => pipeline, eval: redisMock.eval }),
}));
vi.mock('../../../src/redis/gatewayReservation.js', async importOriginal => ({
  ...(await importOriginal()),
  ensureGatewayQuotaReady: readiness.ensure,
  isGatewayQuotaRecoveryEnabled: readiness.enabled,
}));

const { ADMIT_LUA, PERSIST_STREAM, fastAdmit, fastFinish } = await import('../../../src/gateway/fast/fastStore.js');

const lease = { accountEmail: 'user@test.com', installationId: 'inst-1', product: 'dictation', reservationId: 'res-1', leaseToken: 'tok' };

describe('fastFinish', () => {
  beforeEach(() => {
    pipeline.eval.mockClear();
    pipeline.hset.mockClear();
    pipeline.xadd.mockClear();
    pipeline.exec.mockReset();
    pipeline.exec.mockResolvedValue([[null, 1], [null, '1-0']]);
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

const admitInput = {
  request: { accountEmail: 'user@test.com', installationId: 'inst-1', product: 'dictation', operation: 'chat',
    idempotencyKey: 'idem-1', payload: { a: 1 } },
  reservation: { limits: { requests: 10, tokens: 1000, concurrent: 2 }, units: { requests: 1, tokens: 100, concurrent: 1 },
    quotaTtlSeconds: 86400, leaseTtlSeconds: 120 },
  maxProviderMs: 60_000,
};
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
