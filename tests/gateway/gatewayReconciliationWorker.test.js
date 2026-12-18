import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const operations = vi.hoisted(() => ({
  ready: vi.fn(),
  list: vi.fn(),
  reconcile: vi.fn(),
}));

vi.mock('../../src/db/admissions.js', () => ({ listGatewayReconciliationCandidates: operations.list }));
vi.mock('../../src/gateway/executionIndexes.js', () => ({ ensureGatewayExecutionIndexes: operations.ready }));
vi.mock('../../src/gateway/reconcileGatewayRequest.js', () => ({ reconcileGatewayRequest: operations.reconcile }));

import {
  runGatewayReconciliationPage,
  startGatewayReconciliation,
} from '../../src/gateway/gatewayReconciliationWorker.js';

const before = new Date('2026-01-01T00:02:00Z');
const next = { updatedAt: new Date('2026-01-01T00:01:00Z'), requestId: 'second' };

beforeEach(() => {
  vi.resetAllMocks();
  operations.ready.mockResolvedValue();
  operations.list.mockResolvedValue({ requestIds: [], nextCursor: null });
  operations.reconcile.mockResolvedValue({ status: 'reconciled' });
});

afterEach(() => { vi.useRealTimers(); });

describe('gateway reconciliation worker', () => {
  it('uses a bounded page and keeps missing evidence distinct', async () => {
    operations.list.mockResolvedValue({ requestIds: ['first', 'second'], nextCursor: next });
    operations.reconcile.mockResolvedValueOnce({ status: 'not_ready' });

    await expect(runGatewayReconciliationPage({ before })).resolves.toEqual({
      nextCursor: next, counts: { not_ready: 1, reconciled: 1 },
    });
    expect(operations.list).toHaveBeenCalledWith({ before, after: undefined, limit: 25 });
    expect(operations.reconcile.mock.calls).toEqual([['first', { signal: undefined }], ['second', { signal: undefined }]]);
  });

  it('keeps a cycle cutoff while advancing the cursor and resets for the next cycle', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(before);
    const report = vi.fn();
    operations.list
      .mockResolvedValueOnce({ requestIds: ['second'], nextCursor: next })
      .mockResolvedValueOnce({ requestIds: ['third'], nextCursor: null });
    const stop = startGatewayReconciliation({ onReport: report });
    try {
      await vi.advanceTimersByTimeAsync(90_000);
      expect(operations.list.mock.calls).toEqual([
        [{ before, after: null, limit: 25 }],
        [{ before, after: next, limit: 25 }],
        [{ before: new Date(before.getTime() + 60_000), after: null, limit: 25 }],
      ]);
      expect(report.mock.calls).toEqual([[{ reconciled: 1 }], [{ reconciled: 1 }]]);
    } finally {
      await stop();
    }
  });

  it('waits for an in-progress page on shutdown and prevents overlapping scans', async () => {
    vi.useFakeTimers();
    let finishPage;
    operations.list.mockImplementationOnce(() => new Promise(resolve => { finishPage = resolve; }));
    const stop = startGatewayReconciliation();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(operations.list).toHaveBeenCalledOnce();
    const stopped = stop();
    finishPage({ requestIds: ['pending'], nextCursor: null });
    await stopped;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(operations.list).toHaveBeenCalledOnce();
    expect(operations.reconcile).not.toHaveBeenCalled();
  });

  it('bounds shutdown when a dependency does not settle, even with repeated stop calls', async () => {
    vi.useFakeTimers();
    let finishIndexes;
    operations.ready.mockReturnValueOnce(new Promise(resolve => { finishIndexes = resolve; }));
    const report = vi.fn();
    const stop = startGatewayReconciliation({ onReport: report });
    await vi.advanceTimersByTimeAsync(30_000);
    const stopping = stop();
    const deadline = expect(stopping).rejects.toThrow('did not drain before shutdown');
    expect(stop()).toBe(stopping);
    await vi.advanceTimersByTimeAsync(2_500);
    await deadline;
    finishIndexes();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(operations.ready).toHaveBeenCalledOnce();
    expect(operations.list).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it('reports a failed scan and retries without moving its cursor', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(before);
    operations.list.mockRejectedValueOnce(new Error('connection refused'));
    const report = vi.fn();
    const stop = startGatewayReconciliation({ onReport: report });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(operations.list.mock.calls).toEqual([
        [{ before, after: null, limit: 25 }],
        [{ before, after: null, limit: 25 }],
      ]);
      expect(report.mock.calls).toEqual([[{ scan_unavailable: 1 }]]);
    } finally {
      await stop();
    }
  });
});
