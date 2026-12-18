import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { readBatchAgingSnapshot } from '../../src/gateway/batchAgingShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const big = '12345678-aaaa-bbbb-cccc-123456789abc';
const small = 'abcdefab-1111-2222-3333-444455556666';
const clock = 1_000_000;
const now = () => clock;
const wait = (bigAge = 180000, smallAge = 15000) => [
  ...Array.from({ length: 20 }, (_, i) => ['batch-' + big + '-' + i, String(clock - bigAge + i)]),
  ...Array.from({ length: 10 }, (_, i) => ['batch-' + small + '-' + i, String(clock - smallAge + i)]),
];
const totals = [{ batch_id: big, total: 24 }, { batch_id: small, total: 10 }];

it('uses original batch sizes and still-waiting timestamps only', async () => {
  const batchTotals = vi.fn(async () => totals);
  const readWaiting = vi.fn(async () => wait());
  const snap = await readBatchAgingSnapshot({}, { now, batchTotals, readWaiting });
  expect(snap).toEqual({ id: 14, observedAt: clock, samples: 30, stats: {
    oldestLargeJobMs: 180000, oldestShortJobMs: 15000, largeJobsWaiting: 20,
  } });
  expect(batchTotals).toHaveBeenCalledExactlyOnceWith([big, small]);
  expect(JSON.stringify(snap)).not.toContain(big);
});

it.each([
  [null, totals],
  [wait().slice(0, 29), totals],
  [wait(), [totals[0]]],
  [wait(), [...totals, totals[0]]],
  [[['nobody', '1234'], ...wait().slice(1)], totals],
  [[wait()[1], ...wait().slice(1)], totals],
  [[[wait()[0][0], String(clock + 1)], ...wait().slice(1)], totals],
  [wait(), [{ batch_id: big, total: 5 }, totals[1]]],
  [wait(), [{ batch_id: big, total: 24 }, { batch_id: small, total: 25 }]],
])('abstains for incomplete or incomparable cohort %#', async (jobs, rows) => {
  expect(await readBatchAgingSnapshot({}, { now, readWaiting: async () => jobs, batchTotals: async () => rows })).toBeNull();
});

it('serves a read-only aging recommendation for owners and masks backing store failures', async () => {
  const app = Fastify();
  const readBatchAging = vi.fn(async () => readBatchAgingSnapshot({}, { now, readWaiting: async () => wait(), batchTotals: async () => totals }));
  const review = vi.fn(async input => evaluateOpsShadow(input, { now }));
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { readBatchAging, review, shadowEnabled: true });
  const url = '/v1/models/gateway-routing/shadow/batch-aging';
  try {
    expect((await app.inject({ url, headers: { role: 'admin' } })).statusCode).toBe(403);
    expect(readBatchAging).not.toHaveBeenCalled();
    const response = await app.inject({ url, headers: { role: 'owner' } });
    expect(response.json()).toMatchObject({ id: 14, mode: 'shadow_only', baseline: 'review_age_based_priority',
      basis: 'still_waiting_jobs_by_original_batch_size' });
    expect(review.mock.lastCall[1]).toEqual({ compare: false });
    readBatchAging.mockRejectedValueOnce(new Error('private queue detail'));
    const failed = await app.inject({ url, headers: { role: 'owner' } });
    expect(failed.json()).toMatchObject({ id: 14, status: 'insufficient_evidence' });
    expect(failed.body).not.toContain('private queue detail');
  } finally { await app.close(); }
});
