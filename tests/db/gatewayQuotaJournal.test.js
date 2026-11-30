import { beforeEach, describe, expect, it, vi } from 'vitest';

const { collection } = vi.hoisted(() => ({
  collection: {
    createIndex: vi.fn().mockResolvedValue('retain_until_1'),
    updateOne: vi.fn().mockResolvedValue({ acknowledged: true }),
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
    await recordQuotaReservation(entry);
    await recordQuotaReservation(entry);
    expect(collection.createIndex).toHaveBeenCalledTimes(1);
    const [filter, update, options] = collection.updateOne.mock.calls[0];
    expect(filter).toEqual({ _id: entry.id });
    expect(update.$set).toEqual({ attempt: 'attempt-1' });
    expect(update.$setOnInsert).toMatchObject({ units: entry.units, reservation_id: 'r' });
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

  it('refuses to recover from an oversized journal', async () => {
    collection.find.mockReturnValue({ limit: () => ({ toArray: async () => new Array(100_001).fill({}) }) });
    await expect(listActiveQuotaReservations()).rejects.toThrow('too large');
  });
});
