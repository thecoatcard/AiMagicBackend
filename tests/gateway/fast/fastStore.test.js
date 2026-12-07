import { beforeEach, describe, expect, it, vi } from 'vitest';

const pipeline = {
  eval: vi.fn(),
  hset: vi.fn(),
  xadd: vi.fn(),
  exec: vi.fn(),
};

vi.mock('../../../src/redis/client.js', () => ({
  getRedis: () => ({ multi: () => pipeline }),
}));

const { PERSIST_STREAM, fastFinish } = await import('../../../src/gateway/fast/fastStore.js');

const lease = { accountEmail: 'user@test.com', installationId: 'inst-1', product: 'dictation', reservationId: 'res-1', leaseToken: 'tok' };

describe('fastFinish', () => {
  beforeEach(() => {
    pipeline.eval.mockClear();
    pipeline.hset.mockClear();
    pipeline.xadd.mockClear();
    pipeline.exec.mockReset();
    pipeline.exec.mockResolvedValue([]);
  });

  it('adds the persist job without a MAXLEN cap', async () => {
    const job = { request_id: 'r1', state: 'SUCCEEDED' };
    await fastFinish({ lease, requestId: 'r1', state: 'SUCCEEDED', usage: null, job, releaseLease: false });

    // A cap would silently drop jobs that MongoDB has not written yet.
    expect(pipeline.xadd).toHaveBeenCalledTimes(1);
    expect(pipeline.xadd).toHaveBeenCalledWith(PERSIST_STREAM, '*', 'job', JSON.stringify(job));
    expect(pipeline.xadd.mock.calls[0]).not.toContain('MAXLEN');
  });
});
