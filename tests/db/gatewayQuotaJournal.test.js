import { beforeEach, describe, expect, it, vi } from 'vitest';

const { collection } = vi.hoisted(() => ({
  collection: {
    createIndex: vi.fn().mockResolvedValue('retain_until_1'),
    updateOne: vi.fn().mockResolvedValue({ acknowledged: true, upsertedCount: 1 }),
    deleteOne: vi.fn().mockResolvedValue({}),
    find: vi.fn(),
  },
}));
vi.mock('../../src/db/client.js', () => ({ getDb: async () => ({ collection: () => collection }) }));

import { listActiveQuotaReservations, recordQuotaReservation, releaseQuotaReservation } from '../../src/db/gatewayQuotaJournal.js';

const entry = {
  id: 'gateway:reservation:v2:a:b:c:r', accountEmail: 'a@example.test', installationId: 'b', product: 'c',
  reservationId: 'r', units: { requests: 1, tokens: 10, concurrent: 1 }, quotaTtlSeconds: 30, leaseTtlSeconds: 10,
  attempt: 'attempt-1',
};

beforeEach(() => vi.clearAllMocks());

describe('gateway quota journal', () => {
  it('writes the intent once with majority acknowledgement and an expiry index', async () => {
    collection.updateOne.mockResolvedValueOnce({ acknowledged: true, upsertedCount: 1 })
      .mockResolvedValueOnce({ acknowledged: true, upsertedCount: 0 });
    await expect(recordQuotaReservation({ ...entry, leaseToken: 'original-token' })).resolves.toBe(true);
    await expect(recordQuotaReservation({ ...entry, attempt: 'attempt-2', leaseToken: 'new-token' })).resolves.toBe(false);
    expect(collection.createIndex).toHaveBeenCalledTimes(1);
    const [filter, update, options] = collection.updateOne.mock.calls[0];
    expect(filter).toEqual({ _id: entry.id });
    expect(Object.keys(update)).toEqual(['$setOnInsert']);
    expect(update.$setOnInsert).toMatchObject({
      attempt: 'attempt-1', lease_token: 'original-token', units: entry.units, reservation_id: 'r',
    });
    expect(update.$setOnInsert.retain_until.getTime()).toBe(update.$setOnInsert.quota_expires_at.getTime());
    expect(options).toMatchObject({ upsert: true, writeConcern: { w: 'majority' } });
  });

  it('fails closed when the write is not acknowledged', async () => {
    collection.updateOne.mockResolvedValueOnce({ acknowledged: false });
    await expect(recordQuotaReservation(entry)).rejects.toThrow('not acknowledged');
  });

  it('lets only the owning attempt discard an entry', async () => {
    const { discardQuotaReservation } = await import('../../src/db/gatewayQuotaJournal.js');
    await discardQuotaReservation(entry.id, 'attempt-1');
    expect(collection.deleteOne.mock.calls[0][0]).toEqual({ _id: entry.id, attempt: 'attempt-1' });
  });

  it('marks a lease released without deleting the counted reservation', async () => {
    await releaseQuotaReservation(entry.id);
    expect(collection.deleteOne).not.toHaveBeenCalled();
    expect(collection.updateOne.mock.calls[0][1].$set).toHaveProperty('released_at');
  });

  it('listActiveQuotaReservations merges fast path requests in journal form', async () => {
    const now = new Date('2026-12-08T10:00:00Z');
    const journalRow = { _id: 'j1', reservation_id: 'jr' };
    const created = new Date('2026-12-08T09:59:50Z');
    const fastDoc = {
      request_id: 'fr', account_email: 'a@example.test', installation_id: 'b', product: 'c',
      quota_units: { requests: 1, tokens: 10, concurrent: 1 }, quota_lease_token: 'tok', quota_reserved_at: created,
      quota_expires_at: new Date('2026-12-08T10:00:20Z'), quota_lease_expires_at: new Date('2026-12-08T10:00:00Z'),
      quota_retain_until: new Date('2026-12-08T10:00:20Z'), quota_released_at: new Date('2026-12-08T09:59:55Z'),
    };
    collection.find
      .mockReturnValueOnce({ limit: () => ({ toArray: async () => [journalRow] }) })
      .mockReturnValueOnce({ limit: () => ({ toArray: async () => [fastDoc] }) });
    const rows = await listActiveQuotaReservations(now);
    expect(collection.find.mock.calls[1][0]).toEqual({ quota_retain_until: { $gt: now } });
    expect(rows).toEqual([journalRow, {
      account_email: 'a@example.test', installation_id: 'b', product: 'c', reservation_id: 'fr',
      units: fastDoc.quota_units, reserved_at: created, quota_expires_at: fastDoc.quota_expires_at,
      lease_expires_at: fastDoc.quota_lease_expires_at, retain_until: fastDoc.quota_retain_until,
      lease_token: 'tok', released_at: fastDoc.quota_released_at,
    }]);
  });

  it('listActiveQuotaReservations fails closed when the combined total passes the cap', async () => {
    collection.find
      .mockReturnValueOnce({ limit: () => ({ toArray: async () => new Array(60_000).fill({}) }) })
      .mockReturnValueOnce({ limit: () => ({ toArray: async () => new Array(40_001).fill({}) }) });
    await expect(listActiveQuotaReservations()).rejects.toThrow('too large');
  });

  it('refuses to recover from an oversized journal', async () => {
    collection.find.mockReturnValue({ limit: () => ({ toArray: async () => new Array(100_001).fill({}) }) });
    await expect(listActiveQuotaReservations()).rejects.toThrow('too large');
  });
});
