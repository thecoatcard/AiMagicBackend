import { describe, expect, it, vi } from 'vitest';
import { concurrencyWaitMs, waitForConcurrency } from '../../src/gateway/concurrencyWait.js';

describe('interactive chat admission deadlines', () => {
  it('limits only Flow chat; other operation budgets retain existing behavior', () => {
    expect(concurrencyWaitMs(600_000, { product: 'flow', operation: 'flow_chat' })).toBe(2500);
    expect(concurrencyWaitMs(1000, { product: 'flow', operation: 'flow_chat' })).toBe(1000);
    expect(concurrencyWaitMs(600_000, { product: 'flow', operation: 'flow_solve' })).toBe(30_000);
    expect(concurrencyWaitMs(120_000, { product: 'api', operation: 'api_chat' })).toBe(30_000);
  });
  it('cannot schedule a retry after the concurrency deadline', async () => {
    vi.useFakeTimers();
    try {
      const waiting = waitForConcurrency(undefined, 100);
      await vi.advanceTimersByTimeAsync(100);
      await expect(waiting).resolves.toBe(false);
      await expect(waitForConcurrency(undefined, 0)).resolves.toBe(false);
    } finally { vi.useRealTimers(); }
  });
  it('cancellation interrupts the queue wait immediately', async () => {
    const c = new AbortController();
    const waiting = waitForConcurrency(c.signal, 2500);
    c.abort();
    await expect(waiting).resolves.toBe(false);
  });
});