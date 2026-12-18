import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFastFinishPublisher } from '../../../src/gateway/fast/fastFinishPublisher.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('publishes healthy siblings when another retry is waiting indefinitely', async () => {
  const pub = createFastFinishPublisher({ retryEveryMs: 20, maxWaitMs: 10, retryFanout: 2 });
  const first = vi.fn().mockRejectedValueOnce(new Error('initial failure')).mockReturnValue(new Promise(() => {}));
  const second = vi.fn().mockRejectedValueOnce(new Error('initial failure')).mockResolvedValueOnce(undefined);
  const third = vi.fn().mockRejectedValueOnce(new Error('initial failure')).mockResolvedValueOnce(undefined);
  pub.publish(first, { requestId: 'a' });
  pub.publish(second, { requestId: 'b' });
  pub.publish(third, { requestId: 'c' });
  await vi.advanceTimersByTimeAsync(20);
  expect(second).toHaveBeenNthCalledWith(2, { requestId: 'b' });
  expect(third).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30);
  expect(third).toHaveBeenNthCalledWith(2, { requestId: 'c' });
  await vi.advanceTimersByTimeAsync(120);
  expect(first).toHaveBeenCalledTimes(2);
});

it('retries an eventual explicit failure, but does not duplicate an unconfirmed initial write', async () => {
  const pub = createFastFinishPublisher({ retryEveryMs: 20, maxWaitMs: 10 });
  let fail;
  const write = vi.fn().mockReturnValueOnce(new Promise((_, reject) => { fail = reject; })).mockResolvedValue(undefined);
  const args = { requestId: 'held' };
  pub.publish(write, args);
  const flush = pub.flush();
  await vi.advanceTimersByTimeAsync(12);
  await flush;
  expect(write).toHaveBeenCalledTimes(1);
  fail(new Error('acknowledged test failure'));
  await vi.advanceTimersByTimeAsync(21);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenLastCalledWith(args);
});

it('bounds the retry buffer across queued and unsettled writes', async () => {
  const warn = vi.fn();
  const pub = createFastFinishPublisher({ retryEveryMs: 20, maxWaitMs: 10, maxBuffer: 1, warn });
  const held = vi.fn().mockRejectedValueOnce(new Error('fixture')).mockReturnValue(new Promise(() => {}));
  const other = vi.fn().mockRejectedValue(new Error('fixture'));
  pub.publish(held, { requestId: 'held' });
  await vi.advanceTimersByTimeAsync(20);
  pub.publish(other, { requestId: 'other' });
  await vi.advanceTimersByTimeAsync(80);
  expect(held).toHaveBeenCalledTimes(2);
  expect(other).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledOnce();
});
