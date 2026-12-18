import { expect, it, vi } from 'vitest';
import { deliverScheduledSummary } from '../../src/services/scheduledDailySummary.js';

const day = '2026-12-18';
const instant = new Date('2026-12-19T08:00:00Z');

function fakeStore() {
  const records = new Map();
  const store = {
    claimScheduledSummary: vi.fn(async (day, token) => {
      const current = records.get(day);
      if (current && current.phase !== 'retryable') return null;
      const next = { phase: 'collecting', token };
      records.set(day, next);
      return next;
    }),
    abandonSummaryCollection: vi.fn(async (day, token) => {
      if (records.get(day)?.token === token) records.get(day).phase = 'retryable';
    }),
    startSummaryDelivery: vi.fn(async (day, token, _now, data) => {
      if (records.get(day)?.token !== token) return false;
      records.set(day, { token, phase: 'sending', data });
      return true;
    }),
    finishSummaryDelivery: vi.fn(async (day, token, _now, phase) => {
      if (records.get(day)?.token !== token) return false;
      records.get(day).phase = phase;
      return true;
    }),
  };
  return { records, store };
}

it('two replicas collect and send one summary for the same reporting day', async () => {
  const { records, store } = fakeStore();
  const ready = Promise.withResolvers();
  const started = Promise.withResolvers();
  const collect = vi.fn(async () => { started.resolve(); return ready.promise; });
  const deliver = vi.fn(async () => {});
  const args = { store, day, collect, deliver, now: () => instant };
  const one = deliverScheduledSummary(args);
  await started.promise;
  await expect(deliverScheduledSummary(args)).resolves.toEqual({ status: 'already_claimed' });
  ready.resolve({ date: 'incorrect-fixture-date', totalRequests: 12 });
  await expect(one).resolves.toEqual({ status: 'accepted' });
  expect(collect).toHaveBeenCalledOnce();
  expect(deliver).toHaveBeenCalledExactlyOnceWith({ date: day, totalRequests: 12 });
  expect(records.get(day).phase).toBe('accepted');
});

it('permits a safe retry after collecting fails, but never after unconfirmed send', async () => {
  const { records, store } = fakeStore();
  const collect = vi.fn().mockRejectedValueOnce(new Error('data unavailable')).mockResolvedValue({});
  const deliver = vi.fn().mockRejectedValueOnce(new Error('no acknowledgment'));
  const args = { store, day, collect, deliver, now: () => instant };
  await expect(deliverScheduledSummary(args)).resolves.toEqual({ status: 'collection_failed' });
  expect(deliver).not.toHaveBeenCalled();
  await expect(deliverScheduledSummary(args)).resolves.toEqual({ status: 'unconfirmed' });
  await expect(deliverScheduledSummary(args)).resolves.toEqual({ status: 'already_claimed' });
  expect(deliver).toHaveBeenCalledOnce();
  expect(records.get(day).phase).toBe('unconfirmed');
});

it('cannot send if the collector lost its claim before the durable send transition', async () => {
  const { store } = fakeStore();
  store.startSummaryDelivery.mockResolvedValueOnce(false);
  const deliver = vi.fn(async () => {});
  await expect(deliverScheduledSummary({ store, day, collect: async () => ({}), deliver })).resolves.toEqual({ status: 'claim_lost' });
  expect(deliver).not.toHaveBeenCalled();
});

it('does not send without a confirmed durable claim', async () => {
  const { store } = fakeStore();
  store.claimScheduledSummary.mockRejectedValueOnce(new Error('fixture database outage'));
  const deliver = vi.fn();
  const collect = vi.fn();
  await expect(deliverScheduledSummary({ store, day, collect, deliver })).rejects.toThrow('fixture database outage');
  expect(collect).not.toHaveBeenCalled();
  expect(deliver).not.toHaveBeenCalled();
});
