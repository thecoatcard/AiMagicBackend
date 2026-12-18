import { expect, it, vi } from 'vitest';
import { ObjectId } from 'mongodb';

vi.mock('../../src/db/client.js', () => ({ getDb: vi.fn(), closeDb: vi.fn() }));
import { migrateReferralFields } from '../../migrate_referrals.js';
import { getDb } from '../../src/db/client.js';

function cursor(rows) {
  return { sort: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), toArray: async () => rows };
}

it('reports counts without logging emails or newly assigned referral codes', async () => {
  const email = 'fixture-private@example.invalid';
  const info = vi.fn();
  const col = {
    find: vi.fn().mockReturnValueOnce(cursor([{ _id: 1, email }])).mockReturnValue(cursor([])),
    findOne: vi.fn().mockResolvedValue(null),
    updateOne: vi.fn().mockResolvedValue({ modifiedCount: 1 }),
  };
  await expect(migrateReferralFields(col, { info })).resolves.toEqual({
    assigned: 1, giftCountsInitialized: 0, referralCountsInitialized: 0,
  });
  const code = col.updateOne.mock.calls[0][1].$set.referral_code;
  expect(code).toMatch(/^[A-F0-9]{8}$/);
  const report = JSON.stringify(info.mock.calls);
  expect(report).not.toContain(email);
  expect(report).not.toContain(code);
  expect(getDb).not.toHaveBeenCalled();
});

it('preserves a code or a counter initialized after a row was read', async () => {
  const col = {
    find: vi.fn()
      .mockReturnValueOnce(cursor([{ _id: 17, referral_count: 1 }]))
      .mockReturnValueOnce(cursor([{ _id: 18 }]))
      .mockReturnValueOnce(cursor([{ _id: 19 }])),
    findOne: vi.fn().mockResolvedValue(null),
    updateOne: vi.fn().mockResolvedValue({ modifiedCount: 0 }),
  };
  const result = await migrateReferralFields(col, { info: vi.fn() });
  expect(result).toEqual({ assigned: 0, giftCountsInitialized: 0, referralCountsInitialized: 0 });
  expect(col.updateOne.mock.calls).toEqual([
    [{ _id: 17, referral_code: { $exists: false } }, { $set: { referral_code: expect.any(String) } }],
    [{ _id: 18, gift_count: { $exists: false } }, { $set: { gift_count: 0 } }],
    [{ _id: 19, referral_count: { $exists: false } }, { $set: { referral_count: 0 } }],
  ]);
});

it('limits sorted pages and resumes from the last completed page', async () => {
  const first = new ObjectId('507f1f77bcf86cd799439011');
  const next = new ObjectId('507f1f77bcf86cd799439012');
  const pages = [cursor([{ _id: next }]), cursor([]), cursor([])];
  const info = vi.fn();
  const col = {
    find: vi.fn().mockReturnValueOnce(pages[0]).mockReturnValueOnce(pages[1]).mockReturnValueOnce(pages[2]),
    updateOne: vi.fn().mockResolvedValue({ modifiedCount: 1 }),
  };
  await expect(migrateReferralFields(col, { info }, {
    pageSize: 1, resume: 'gift_count:' + first.toHexString(),
  })).resolves.toEqual({ assigned: 0, giftCountsInitialized: 1, referralCountsInitialized: 0 });
  expect(col.find.mock.calls).toEqual([
    [{ gift_count: { $exists: false }, _id: { $gt: first } }, { projection: { _id: 1 } }],
    [{ gift_count: { $exists: false }, _id: { $gt: next } }, { projection: { _id: 1 } }],
    [{ referral_count: { $exists: false } }, { projection: { _id: 1 } }],
  ]);
  for (const p of pages) {
    expect(p.sort).toHaveBeenCalledWith({ _id: 1 });
    expect(p.limit).toHaveBeenCalledWith(1);
  }
  expect(info).toHaveBeenCalledWith('Referral migration checkpoint', { resume: 'gift_count:' + next.toHexString() });
  await expect(migrateReferralFields(col, { info }, { resume: 'invalid' })).rejects.toThrow('Invalid referral migration checkpoint');
});
