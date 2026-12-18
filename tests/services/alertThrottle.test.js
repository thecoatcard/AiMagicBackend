import { expect, it, vi } from 'vitest';
import { deliverThrottledAlert } from '../../src/services/alertThrottle.js';

function fixture() {
  let time = new Date('2026-12-18T12:00:00Z');
  const records = new Map();
  const store = {
    claimAlertDelivery: vi.fn(async (id, token, now, nextWindow, leaseUntil) => {
      const previous = records.get(id);
      const inWindow = previous?.windowUntil > now;
      if (previous?.phase === 'sending' && previous.leaseUntil > now) return null;
      if (inWindow && !(previous.phase === 'rejected' && previous.retryCount === 0 && previous.retryAt <= now)) return null;
      const record = {
        token, phase: 'sending', leaseUntil,
        windowUntil: inWindow ? previous.windowUntil : nextWindow,
        retryCount: inWindow ? previous.retryCount + 1 : 0,
      };
      records.set(id, record);
      return record;
    }),
    finishAlertDelivery: vi.fn(async (id, token, phase, _now, retryAt) => {
      const record = records.get(id);
      if (record.token !== token) return false;
      Object.assign(record, { phase, retryAt });
      return true;
    }),
  };
  return { store, records, now: () => time, advance: seconds => { time = new Date(time.getTime() + seconds * 1000); } };
}

it('deduplicates across callers before delivery and only acknowledges a confirmed broker receipt', async () => {
  const { store, now, records } = fixture();
  const entered = Promise.withResolvers();
  const result = Promise.withResolvers();
  const deliver = vi.fn(() => { entered.resolve(); return result.promise; });
  const notify = () => deliverThrottledAlert('quota:fixture-address@example.test', 900, deliver, { store, now });
  const first = notify();
  await entered.promise;
  await expect(notify()).resolves.toEqual({ status: 'suppressed' });
  expect([...records.keys()][0]).toMatch(/^alert:[a-f0-9]{64}$/);
  expect([...records.values()][0].phase).toBe('sending');
  result.resolve({ success: true });
  await expect(first).resolves.toEqual({ status: 'accepted' });
  expect(deliver).toHaveBeenCalledOnce();
});

it('permits one delayed retry after explicit pre-send rejection, never after uncertainty', async () => {
  const { store, now, advance } = fixture();
  const deliver = vi.fn().mockRejectedValueOnce(Object.assign(new Error('broker rejected input'), {
    deliveryOutcome: 'rejected_before_send',
  })).mockRejectedValueOnce(new Error('wire timeout')).mockResolvedValue({ success: true });
  const notify = () => deliverThrottledAlert('job-alert', 600, deliver, { store, now });
  await expect(notify()).resolves.toEqual({ status: 'rejected' });
  await expect(notify()).resolves.toEqual({ status: 'suppressed' });
  advance(31);
  await expect(notify()).resolves.toEqual({ status: 'unconfirmed' });
  advance(31);
  await expect(notify()).resolves.toEqual({ status: 'suppressed' });
  expect(deliver).toHaveBeenCalledTimes(2);
});

it('does not send if the durable throttle is unavailable', async () => {
  const { store, now } = fixture();
  store.claimAlertDelivery.mockRejectedValueOnce(new Error('database unavailable'));
  const deliver = vi.fn();
  await expect(deliverThrottledAlert('job-alert', 900, deliver, { store, now })).rejects.toThrow('database unavailable');
  expect(deliver).not.toHaveBeenCalled();
});

it('does not treat malformed or missing acknowledgement as success', async () => {
  const { store, now } = fixture();
  const deliver = vi.fn(async () => ({}));
  await expect(deliverThrottledAlert('job-alert', 900, deliver, { store, now })).resolves.toEqual({ status: 'unconfirmed' });
  await expect(deliverThrottledAlert('job-alert', 900, deliver, { store, now })).resolves.toEqual({ status: 'suppressed' });
});
