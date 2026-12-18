import { expect, it, vi } from 'vitest';
import { withHivemindBudget } from '../../src/services/hivemindBudget.js';

it('includes slow flag reads in the budget and does not start an embedding after timeout', async () => {
  vi.useFakeTimers();
  const flag = Promise.withResolvers();
  const embed = vi.fn();
  let signal;
  try {
    const result = withHivemindBudget(undefined, async budget => {
      signal = budget;
      await flag.promise;
      budget.throwIfAborted();
      return embed();
    });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await result).toEqual({ status: 'timeout' });
    expect(signal.aborted).toBe(true);
    flag.resolve(true);
    await Promise.resolve();
    expect(embed).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('aborts work promptly when the parent stream disconnects', async () => {
  const parent = new AbortController();
  let signal;
  const interrupted = withHivemindBudget(parent.signal, budget => {
    signal = budget;
    return new Promise(() => {});
  });
  await Promise.resolve();
  parent.abort();
  expect(await interrupted).toEqual({ status: 'cancelled' });
  expect(signal.aborted).toBe(true);
});

it('returns optional context within the budget and fails soft on a provider error', async () => {
  await expect(withHivemindBudget(undefined, async () => ({ enabled: true })))
    .resolves.toEqual({ status: 'completed', value: { enabled: true } });
  await expect(withHivemindBudget(undefined, async () => { throw new Error('fixture storage issue'); }))
    .resolves.toEqual({ status: 'unavailable' });
});
