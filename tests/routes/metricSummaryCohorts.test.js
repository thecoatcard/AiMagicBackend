import { afterEach, expect, it } from 'vitest';
import { getMetricSummary, requestDuration } from '../../src/metrics/index.js';

const read = () => getMetricSummary('gemini_request_duration_ms');
afterEach(() => requestDuration.reset());

it('aggregates weighted average and cumulative bucket counts across models', async () => {
  for (let i = 0; i < 2; i++) requestDuration.observe({ model: 'fast' }, 100);
  for (let i = 0; i < 18; i++) requestDuration.observe({ model: 'slow' }, 2500);
  expect(await read()).toEqual({ avg: 2260, p95: 3000, count: 20 });
});

it('combines observations in the same bucket before finding p95', async () => {
  requestDuration.observe({ model: 'a' }, 25);
  requestDuration.observe({ model: 'b' }, 90);
  expect(await read()).toEqual({ avg: 58, p95: 100, count: 2 });
});

it('has no finite p95 for overflowing or empty histograms', async () => {
  expect(await read()).toEqual({ avg: 0, p95: null, count: 0 });
  requestDuration.observe({ model: 'slow' }, 21000);
  expect(await read()).toEqual({ avg: 21000, p95: null, count: 1 });
});
