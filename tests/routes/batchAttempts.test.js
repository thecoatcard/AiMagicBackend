import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

const state = vi.hoisted(() => ({ addBulk: null }));

vi.mock('../../src/middleware/rateLimiter.js', () => ({
  checkBatchRateLimit: async () => {},
  refundQuota: vi.fn(async () => {}),
}));
vi.mock('../../src/queue/index.js', () => ({
  getQueue: () => ({ addBulk: (...args) => state.addBulk(...args) }),
}));
vi.mock('../../src/db/batches.js', () => ({ createBatch: vi.fn(async () => ({})) }));

const { batchRoutes } = await import('../../src/routes/batch.js');

describe('batch route', () => {
  it('leaves the attempt count to the queue defaults (QUEUE_ATTEMPTS)', async () => {
    state.addBulk = vi.fn(async () => []);
    const app = Fastify();
    await app.register(batchRoutes);
    const res = await app.inject({ method: 'POST', url: '/v1/generate/batch', payload: { prompts: ['a', 'b'] } });
    await app.close();

    expect(res.statusCode).toBe(200);
    const [definitions] = state.addBulk.mock.calls[0];
    // BullMQ merges defaultJobOptions into each addBulk job; a per-job value would override it.
    for (const definition of definitions) expect(definition.opts).not.toHaveProperty('attempts');
  });
});
