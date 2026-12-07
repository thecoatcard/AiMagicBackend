import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

const state = vi.hoisted(() => ({ addBulk: null }));

vi.mock('../../src/middleware/rateLimiter.js', () => ({
  checkBatchRateLimit: async () => {},
  refundQuota: vi.fn(async () => {}),
}));
// A value other than the old hardcoded 2 shows the route reads the shared constant.
vi.mock('../../src/queue/index.js', () => ({
  QUEUE_ATTEMPTS: 7,
  getQueue: () => ({ addBulk: (...args) => state.addBulk(...args) }),
}));
vi.mock('../../src/db/batches.js', () => ({ createBatch: vi.fn(async () => ({})) }));

const { batchRoutes } = await import('../../src/routes/batch.js');

describe('batch route', () => {
  it('queues every job with the shared queue attempt count', async () => {
    state.addBulk = vi.fn(async () => []);
    const app = Fastify();
    await app.register(batchRoutes);
    const res = await app.inject({ method: 'POST', url: '/v1/generate/batch', payload: { prompts: ['a', 'b'] } });
    await app.close();

    expect(res.statusCode).toBe(200);
    const [definitions] = state.addBulk.mock.calls[0];
    expect(definitions.map(definition => definition.opts.attempts)).toEqual([7, 7]);
  });
});
