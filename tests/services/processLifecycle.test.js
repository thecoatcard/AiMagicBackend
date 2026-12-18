import { expect, it, vi } from 'vitest';
import { finishBootstrap, runShutdownSteps } from '../../src/bootstrap.js';
import { isReady, markReady, markNotReady } from '../../src/middleware/readiness.js';

it.each(['bootstrap', 'warmQuota'])('a signal during %s cannot start workers or publish readiness', async blocked => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let draining = false;
  const bootstrap = vi.fn(() => blocked === 'bootstrap' ? pending : Promise.resolve());
  const warmQuota = vi.fn(() => blocked === 'warmQuota' ? pending : Promise.resolve());
  const startWorkers = vi.fn();
  const completion = finishBootstrap({ bootstrap, warmQuota, startWorkers, isDraining: () => draining });
  await Promise.resolve();
  if (blocked === 'warmQuota') expect(warmQuota).toHaveBeenCalledOnce();
  draining = true;
  release();
  await expect(completion).resolves.toBe(false);
  expect(startWorkers).not.toHaveBeenCalled();
  if (blocked === 'bootstrap') expect(warmQuota).not.toHaveBeenCalled();
});

it('starts each phase in order if not draining', async () => {
  const order = [];
  await expect(finishBootstrap({
    bootstrap: () => order.push('bootstrap'), isDraining: () => false,
    warmQuota: () => order.push('warmQuota'), startWorkers: () => order.push('start'),
  })).resolves.toBe(true);
  expect(order).toEqual(['bootstrap', 'warmQuota', 'start']);
});

it('continues after synchronous and asynchronous shutdown failures, then reports failure', async () => {
  const fault = new Error('fixture');
  const last = vi.fn();
  const report = vi.fn();
  await expect(runShutdownSteps([
    ['listener', () => { throw fault; }],
    ['worker', async () => { throw fault; }],
    ['database', last],
  ], report)).resolves.toBe(false);
  expect(last).toHaveBeenCalledOnce();
  expect(report.mock.calls).toEqual([['listener', fault], ['worker', fault]]);
});

it('withdraws readiness immediately when draining', () => {
  markReady();
  expect(isReady()).toBe(true);
  markNotReady();
  expect(isReady()).toBe(false);
});
