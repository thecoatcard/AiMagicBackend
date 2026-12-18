import { expect, it, vi } from 'vitest';
import { createMonitoringSweep } from '../../src/services/monitoringSweep.js';

it('runs persistence even when the key pool and queue reject', async () => {
  const store = vi.fn(async () => {});
  const fail = async () => { throw new Error('fixture outage'); };
  const sweep = createMonitoringSweep({ pool: fail, queue: fail, persistence: store });
  await expect(sweep.run()).resolves.toEqual({ pool: 'failed', queue: 'failed', persistence: 'ok' });
  expect(store).toHaveBeenCalledOnce();
});

it('does not let a hanging probe block other ticks or accumulate additional reads', async () => {
  vi.useFakeTimers();
  try {
    let finish;
    const latePublish = vi.fn();
    const slow = vi.fn(async signal => {
      await new Promise(resolve => { finish = resolve; });
      if (!signal.aborted) latePublish();
    });
    const store = vi.fn(async () => {});
    const sweep = createMonitoringSweep({ pool: slow, persistence: store }, { timeoutMs: 20 });
    const first = sweep.run();
    await vi.advanceTimersByTimeAsync(20);
    await expect(first).resolves.toEqual({ pool: 'timeout', persistence: 'ok' });
    await expect(sweep.run()).resolves.toEqual({ pool: 'pending', persistence: 'ok' });
    expect(slow).toHaveBeenCalledOnce();
    expect(store).toHaveBeenCalledTimes(2);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(latePublish).not.toHaveBeenCalled();
    slow.mockImplementationOnce(async () => {});
    await expect(sweep.run()).resolves.toEqual({ pool: 'ok', persistence: 'ok' });
  } finally { vi.useRealTimers(); }
});

it('stops an in-progress observation and does not start new probes after shutdown', async () => {
  const read = vi.fn(() => new Promise(() => {}));
  const sweep = createMonitoringSweep({ pool: read });
  const first = sweep.run();
  await Promise.resolve();
  sweep.stop();
  await expect(first).resolves.toEqual({ pool: 'stopped' });
  await expect(sweep.run()).resolves.toEqual({ pool: 'stopped' });
  expect(read).toHaveBeenCalledOnce();
});
