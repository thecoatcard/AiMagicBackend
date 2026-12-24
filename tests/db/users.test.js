import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ObjectId } from 'mongodb';

const { mockDb } = vi.hoisted(() => {
  const createMockCollection = () => ({
    findOne: vi.fn(),
    find: vi.fn(() => ({
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      toArray: vi.fn().mockResolvedValue([]),
    })),
    insertOne: vi.fn().mockResolvedValue({ insertedId: { toString: () => 'mock-id' } }),
    updateOne: vi.fn().mockResolvedValue({ acknowledged: true, matchedCount: 1, modifiedCount: 1 }),
    updateMany: vi.fn().mockResolvedValue({ acknowledged: true, matchedCount: 0, modifiedCount: 0 }),
    deleteOne: vi.fn().mockResolvedValue({ deletedCount: 1 }),
    findOneAndDelete: vi.fn(),
    countDocuments: vi.fn().mockResolvedValue(0),
    aggregate: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([]) })),
    createIndex: vi.fn().mockResolvedValue('ok'),
    createIndexes: vi.fn().mockResolvedValue('ok'),
    findOneAndUpdate: vi.fn(),
  });
  const collections = {};
  return {
    mockDb: {
      collection: vi.fn((name) => {
        if (!collections[name]) collections[name] = createMockCollection();
        return collections[name];
      }),
      _collections: collections,
      client: { withSession: async callback => callback({ withTransaction: async apply => apply() }) },
    },
  };
});
vi.mock('../../src/db/client.js', () => ({
  getDb: vi.fn().mockResolvedValue(mockDb),
}));

import {
  getOrCreateUser, getUser, getPublicUser, listUsers, setUserRole,
  setUserStatus, setUserLimits, setUserPlan, deleteUser,
  ensureOwner, getUserStats, revertExpiredPremiums,
  bulkUpdateUsers, listUsersFiltered, provisionReferralCode, getPremiumReferralCount, checkAndRewardReferrer, getReferralOverviewCounts, getReferrals, parseReferralCursor,
} from '../../src/db/users.js';
import { getDb } from '../../src/db/client.js';

it('scans one ordered page of expiry candidates and protects an account renewed after the scan', async () => {
  const users = mockDb.collection('users');
  const toArray = vi.fn().mockResolvedValue([{ email: 'expired@example.test' }, { email: 'renewed@example.test' }]);
  const limit = vi.fn().mockReturnValue({ toArray });
  const sort = vi.fn().mockReturnValue({ limit });
  users.find.mockReturnValueOnce({ sort });
  users.updateOne.mockResolvedValueOnce({ modifiedCount: 1 }).mockResolvedValueOnce({ modifiedCount: 0 });
  await expect(revertExpiredPremiums()).resolves.toEqual({ reverted: 1, emails: ['expired@example.test'] });
  expect(sort).toHaveBeenCalledWith({ premium_expires_at: 1, email: 1 });
  expect(limit).toHaveBeenCalledWith(100);
  expect(users.updateOne).toHaveBeenCalledWith(
    { email: 'renewed@example.test', plan: 'premium', premium_expires_at: { $lte: expect.any(Date) } },
    expect.any(Object), { timeoutMS: 5_000 },
  );
});

it('returns earlier confirmed downgrades when a later expiry write loses acknowledgment', async () => {
  const users = mockDb.collection('users');
  const toArray = vi.fn().mockResolvedValue([
    { email: 'known@example.test' }, { email: 'uncertain@example.test' }, { email: 'not-touched@example.test' },
  ]);
  const limit = vi.fn().mockReturnValue({ toArray });
  users.find.mockReturnValueOnce({ sort: vi.fn().mockReturnValue({ limit }) });
  users.updateOne.mockClear().mockResolvedValueOnce({ acknowledged: true, modifiedCount: 1 })
    .mockRejectedValueOnce(new Error('fixture database write interrupted'));
  await expect(revertExpiredPremiums()).resolves.toEqual({
    reverted: 1, emails: ['known@example.test'], partial: true,
  });
  expect(users.updateOne).toHaveBeenCalledTimes(2);
});

describe('getOrCreateUser()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.collection('users').updateOne.mockResolvedValue({});
    mockDb.collection('users').findOne.mockResolvedValue({ email: 'user@test.com', role: 'user' });
  });

  it('should upsert and return user document', async () => {
    const user = await getOrCreateUser('user@test.com');
    expect(user).toBeDefined();
    expect(mockDb.collection).toHaveBeenCalledWith('users');
    expect(mockDb.collection('users').updateOne).toHaveBeenCalled();
  });

  it('authentication bootstrap reads the original database ID and refuses a replacement row for a reused email', async () => {
    const users=mockDb.collection('users'),email='fixture@example.invalid',_id=new ObjectId();
    const account={_id,email,role:'user',referral_code:'FIXTURE'};
    users.findOne.mockResolvedValueOnce(account).mockResolvedValueOnce(account);
    expect(await getOrCreateUser(email,null,{includeAccountId:true})).toEqual(account);
    expect(users.findOne).toHaveBeenLastCalledWith({_id,email},{});
    expect(users.updateOne).toHaveBeenCalledWith({_id,email},expect.any(Object));
    users.findOne.mockResolvedValueOnce(account).mockResolvedValueOnce(null);
    expect(await getOrCreateUser(email,null,{includeAccountId:true})).toBeNull();
    expect(users.findOne).toHaveBeenLastCalledWith({_id,email},{});
  });

  it('binds a preexisting issuance identity and refuses missing or substituted accounts before writes',async()=>{
    const users=mockDb.collection('users'),email='fixture@example.invalid',_id=new ObjectId();
    const account={_id,email,role:'user',referral_code:'FIXTURE'};
    users.findOne.mockResolvedValueOnce({...account,_id:new ObjectId()});
    expect(await getOrCreateUser(email,null,{includeAccountId:true,issuanceAccountId:String(_id)})).toBeNull();
    expect(users.updateOne).not.toHaveBeenCalled();
    users.findOne.mockResolvedValueOnce(null);
    expect(await getOrCreateUser(email,null,{includeAccountId:true,issuanceAccountId:String(_id)})).toBeNull();
    expect(users.updateOne).not.toHaveBeenCalled();
    users.findOne.mockResolvedValueOnce(account).mockResolvedValueOnce(account);
    expect(await getOrCreateUser(email,null,{includeAccountId:true,issuanceAccountId:String(_id)})).toEqual(account);
    expect(users.updateOne).toHaveBeenCalledWith({_id,email},expect.any(Object));
  });
  it('requires exclusive upsert and reads exactly the inserted account when issuance observed absence',async()=>{
    const users=mockDb.collection('users'),email='fixture@example.invalid',_id=new ObjectId();
    const account={_id,email,role:'user',referral_code:'FIXTURE'};
    users.findOne.mockResolvedValueOnce(account);
    expect(await getOrCreateUser(email,null,{includeAccountId:true,issuanceAccountId:null})).toBeNull();
    expect(users.updateOne).not.toHaveBeenCalled();
    users.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    users.updateOne.mockResolvedValueOnce({matchedCount:1,upsertedCount:0});
    expect(await getOrCreateUser(email,null,{includeAccountId:true,issuanceAccountId:null})).toBeNull();
    users.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(account);
    users.updateOne.mockResolvedValueOnce({upsertedId:_id});
    expect(await getOrCreateUser(email,null,{includeAccountId:true,issuanceAccountId:null})).toEqual(account);
    expect(users.findOne).toHaveBeenLastCalledWith({email,_id},{});
  });

  it('stores the referral link with the account without making a second counter write', async () => {
    const users = mockDb.collection('users');
    const email = 'referred@example.test';
    const referred_by = 'referrer@example.test';
    users.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ email: referred_by }).mockResolvedValueOnce({ email, referred_by });
    users.updateOne.mockResolvedValueOnce({ acknowledged: true, upsertedCount: 1 });
    await expect(getOrCreateUser(email, 'fixture')).resolves.toEqual({ email, referred_by });
    expect(users.updateOne).toHaveBeenCalledExactlyOnceWith({ email }, {
      $setOnInsert: expect.objectContaining({ referred_by }),
    }, { upsert: true, writeConcern: { w: 'majority' } });
  });
});

describe('provisionReferralCode()', () => {
  it('fills only the missing code on an existing account', async () => {
    const col = mockDb.collection('users');
    const email = 'fixture@example.invalid';
    const last_login = new Date('2024-01-02T03:04:05.000Z');
    col.findOne.mockResolvedValueOnce(null);
    col.findOneAndUpdate.mockResolvedValueOnce({ email, last_login, referral_code: 'A1B2C3D4' });
    await expect(provisionReferralCode(email)).resolves.toMatchObject({ last_login, referral_code: 'A1B2C3D4' });
    expect(col.findOneAndUpdate).toHaveBeenLastCalledWith(
      { email, referral_code: { $in: [null, ''] } },
      { $set: { referral_code: expect.stringMatching(/^[A-F0-9]{8}$/) } },
      { returnDocument: 'after', projection: { _id: 0 } },
    );
  });

  it('returns the persisted code after a racing provision and does not upsert a deleted account', async () => {
    const col = mockDb.collection('users');
    const email = 'fixture@example.invalid';
    col.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce({ email, referral_code: 'FFEEDD00' })
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    col.findOneAndUpdate.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    await expect(provisionReferralCode(email)).resolves.toMatchObject({ referral_code: 'FFEEDD00' });
    await expect(provisionReferralCode(email)).resolves.toBeNull();
  });
});

describe('premium referral milestones', () => {
  it('awards missed five-referral milestones after the active count passes them', async () => {
    const col = mockDb.collection('users');
    col.countDocuments.mockResolvedValueOnce(11);
    col.findOne.mockResolvedValueOnce({ plan: 'premium', rewarded_milestones: [] });
    col.updateOne.mockResolvedValueOnce({ acknowledged: true, modifiedCount: 1 });
    await checkAndRewardReferrer('referrer@example.test');
    expect(col.updateOne).toHaveBeenLastCalledWith({
      email: 'referrer@example.test', plan: 'premium', rewarded_milestones: { $nin: [5, 10] },
    }, { $addToSet: { rewarded_milestones: { $each: [5, 10] } }, $inc: { gift_count: 2 } },
    { writeConcern: { w: 'majority' }, timeoutMS: 5000 });
  });

  it('re-reads after an overlapping free-account grant and awards only the missing gift', async () => {
    const col = mockDb.collection('users');
    const firstTwo = Promise.withResolvers();
    const firstAwarded = Promise.withResolvers();
    const seen = [];
    const record = { plan: 'free', rewarded_milestones: [], gift_count: 0 };
    const read = vi.fn(async () => {
      const snapshot = { plan: record.plan, rewarded_milestones: [...record.rewarded_milestones] };
      seen.push(snapshot);
      if (seen.length < 2) await firstTwo.promise;
      else firstTwo.resolve();
      return snapshot;
    });
    const write = vi.fn(async (filter, change) => {
      if (filter.rewarded_milestones.$nin.length === 2) await firstAwarded.promise;
      if (filter.plan !== record.plan || filter.rewarded_milestones.$nin.some(n => record.rewarded_milestones.includes(n))) {
        return { acknowledged: true, modifiedCount: 0 };
      }
      record.plan = change.$set?.plan ?? record.plan;
      record.rewarded_milestones.push(...change.$addToSet.rewarded_milestones.$each);
      record.gift_count += change.$inc?.gift_count ?? 0;
      firstAwarded.resolve();
      return { acknowledged: true, modifiedCount: 1 };
    });
    const previousRead = col.findOne.getMockImplementation();
    const previousWrite = col.updateOne.getMockImplementation();
    col.countDocuments.mockResolvedValueOnce(6).mockResolvedValueOnce(11);
    col.findOne.mockImplementation(read);
    col.updateOne.mockImplementation(write);
    try {
      await Promise.all([checkAndRewardReferrer('race@example.test'), checkAndRewardReferrer('race@example.test')]);
      expect(record).toEqual({ plan: 'premium', rewarded_milestones: [5, 10], gift_count: 1 });
      expect(write).toHaveBeenCalledTimes(3);
      expect(seen.at(-1).plan).toBe('premium');
    } finally {
      col.findOne.mockImplementation(previousRead ?? (() => undefined));
      col.updateOne.mockImplementation(previousWrite ?? (() => undefined));
    }
  });
});

it('limits referral pages and carries a stable time-and-ID cursor through ties', async () => {
  const col = mockDb.collection('users');
  const email = 'source@example.test';
  const at = new Date('2026-01-01T00:00:00.000Z');
  const [one, two, three] = [3, 2, 1].map(n => ({ _id: new ObjectId(n.toString().padStart(24, '0')), created_at: at }));
  const toArray = vi.fn().mockResolvedValueOnce([one, two, three]).mockResolvedValueOnce([three]);
  const limit = vi.fn().mockReturnValue({ toArray });
  const sort = vi.fn().mockReturnValue({ limit });
  col.find.mockReturnValueOnce({ sort }).mockReturnValueOnce({ sort });
  const first = await getReferrals(email, { limit: 2 });
  expect(first.items).toEqual([one, two]);
  expect(first.nextCursor).toBe(at.toISOString() + '.' + two._id);
  const after = parseReferralCursor(first.nextCursor);
  expect(after).toEqual({ _id: two._id, created_at: at });
  expect(await getReferrals(email, { limit: 2, after })).toEqual({ items: [three], nextCursor: null });
  expect(sort).toHaveBeenCalledWith({ created_at: -1, _id: -1 });
  expect(limit.mock.calls).toEqual([[3], [3]]);
  expect(col.find).toHaveBeenLastCalledWith({
    referred_by: email,
    $or: [{ created_at: { $lt: at } }, { created_at: at, _id: { $lt: two._id } }, { created_at: null }],
  }, expect.objectContaining({ timeoutMS: 5000 }));
  expect(parseReferralCursor('2026-02-31T00:00:00.000Z.' + two._id)).toBeNull();
});

describe('premium referral counts', () => {
  it('derives both overview counts from the same referral links and never reads a stale counter', async () => {
    const col = mockDb.collection('users');
    const now = new Date('2026-12-18T12:00:00.000Z');
    const next = vi.fn().mockResolvedValueOnce({ referral_count: 3, premium_referrals_count: 2 }).mockResolvedValueOnce(null);
    col.aggregate.mockReturnValueOnce({ next }).mockReturnValueOnce({ next });
    await expect(getReferralOverviewCounts('source@example.test', now))
      .resolves.toEqual({ referral_count: 3, premium_referrals_count: 2 });
    await expect(getReferralOverviewCounts('unlinked@example.test', now))
      .resolves.toEqual({ referral_count: 0, premium_referrals_count: 0 });
    expect(col.aggregate).toHaveBeenCalledWith([
      { $match: { referred_by: 'source@example.test' } },
      { $group: expect.objectContaining({ referral_count: { $sum: 1 }, premium_referrals_count: expect.any(Object) }) },
      { $project: { _id: 0 } },
    ], { timeoutMS: 5000 });
  });

  it('uses the same strict future cutoff for the overview and milestone eligibility', async () => {
    const now = new Date('2026-12-18T11:00:00.000Z');
    const email = 'fixture@example.invalid';
    const col = mockDb.collection('users');
    col.countDocuments.mockClear().mockResolvedValueOnce(4).mockResolvedValueOnce(4);
    col.updateOne.mockClear();
    const expected = {
      referred_by: email, plan: 'premium',
      $or: [{ premium_expires_at: null }, { premium_expires_at: { $gt: now } }],
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    try {
      await expect(getPremiumReferralCount(email)).resolves.toBe(4);
      await checkAndRewardReferrer(email);
      expect(col.countDocuments.mock.calls).toEqual([[expected], [expected]]);
      expect(col.updateOne).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('getUser()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDb.mockResolvedValue(mockDb);
  });

  it('should return user when found', async () => {
    mockDb.collection('users').findOne.mockResolvedValue({ email: 'user@test.com' });
    const user = await getUser('user@test.com');
    expect(user.email).toBe('user@test.com');
  });

  it('should return null when user not found', async () => {
    mockDb.collection('users').findOne.mockResolvedValue(null);
    const user = await getUser('nonexistent@test.com');
    expect(user).toBeNull();
  });

  it('should propagate storage failures instead of reporting a missing user', async () => {
    getDb.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(getUser('user@test.com')).rejects.toThrow('database unavailable');
  });
});

describe('public user reads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDb.mockResolvedValue(mockDb);
  });

  it('uses a projection that excludes reusable OTP fields', async () => {
    const fakeSecret = 'otp-fixture-secret-123456';
    mockDb.collection('users').findOne.mockResolvedValue({ email: 'user@test.com' });
    const user = await getPublicUser('user@test.com');

    expect(mockDb.collection('users').findOne).toHaveBeenCalledWith(
      { email: 'user@test.com' },
      { projection: { _id: 0, previous_otp: 0, previous_otp_expires_at: 0, referral_count: 0, credential_epoch: 0 } },
    );
    expect(JSON.stringify(user)).not.toContain(fakeSecret);
  });
});

describe('listUsers()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const mockFind = {
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      toArray: vi.fn().mockResolvedValue([{ email: 'a@test.com' }]),
    };
    mockDb.collection('users').find.mockReturnValue(mockFind);
    mockDb.collection('users').countDocuments.mockResolvedValue(1);
  });

  it('should return users and total', async () => {
    const result = await listUsers({ limit: 10, skip: 0 });
    expect(result.users).toHaveLength(1);
    expect(result.total).toBe(1);
  });
});

describe('setUserRole()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return true when user found', async () => {
    mockDb.collection('users').updateOne.mockResolvedValue({ matchedCount: 1 });
    const result = await setUserRole('user@test.com', 'admin');
    expect(result).toBe(true);
  });

  it('should return false when user not found', async () => {
    mockDb.collection('users').updateOne.mockResolvedValue({ matchedCount: 0 });
    const result = await setUserRole('none@test.com', 'admin');
    expect(result).toBe(false);
  });
});

describe('setUserStatus()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should update status and return true', async () => {
    mockDb.collection('users').updateOne.mockResolvedValue({ matchedCount: 1 });
    expect(await setUserStatus('user@test.com', 'blocked')).toBe(true);
  });
});

describe('setUserLimits()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return false when no limits provided', async () => {
    expect(await setUserLimits('user@test.com', {})).toBe(false);
  });

  it('should update limits when provided', async () => {
    mockDb.collection('users').updateOne.mockResolvedValue({ matchedCount: 1 });
    expect(await setUserLimits('user@test.com', { max_requests_per_min: 100 })).toBe(true);
  });
});

describe('setUserPlan()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should update plan', async () => {
    mockDb.collection('users').updateOne.mockResolvedValue({ matchedCount: 1 });
    expect(await setUserPlan('user@test.com', 'premium')).toBe(true);
  });
});

describe('deleteUser()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return true when deleted', async () => {
    mockDb.collection('users').findOneAndDelete.mockResolvedValue({ _id: new ObjectId(), email: 'user@test.com' });
    expect(await deleteUser('user@test.com')).toBe(true);
    expect(mockDb.collection('account_retirements').updateOne).toHaveBeenCalledOnce();
    for (const name of ['installations', 'refresh_tokens', 'developer_api_keys']) {
      expect(mockDb.collection(name).updateMany).toHaveBeenCalledOnce();
    }
  });

  it('should return false when not found', async () => {
    mockDb.collection('users').findOneAndDelete.mockResolvedValue(null);
    expect(await deleteUser('user@test.com')).toBe(false);
  });
});

describe('ensureOwner()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should upsert owner with role:owner', async () => {
    mockDb.collection('users').updateOne.mockResolvedValue({});
    await ensureOwner('owner@test.com');
    expect(mockDb.collection('users').updateOne).toHaveBeenCalled();
  });

  it('should do nothing when email is empty', async () => {
    await ensureOwner('');
    expect(mockDb.collection('users').updateOne).not.toHaveBeenCalled();
  });
});

describe('getUserStats()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.collection('users').countDocuments.mockResolvedValue(10);
    mockDb.collection('users').aggregate.mockReturnValue({
      toArray: vi.fn().mockResolvedValue([]),
      next: vi.fn().mockResolvedValue({ count: 0 }),
    });
  });

  it('should return stats object', async () => {
    const stats = await getUserStats();
    expect(stats).toHaveProperty('total');
    expect(stats).toHaveProperty('by_role');
    expect(stats).toHaveProperty('by_plan');
  });
});

describe('bulkUpdateUsers()', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('should return matched and modified counts', async () => {
    mockDb.collection('users').updateMany.mockResolvedValue({ matchedCount: 2, modifiedCount: 2 });
    const result = await bulkUpdateUsers(['a@t.com', 'b@t.com'], { status: 'blocked' });
    expect(result.matched).toBe(2);
    expect(result.modified).toBe(2);
  });
});

import { giftPremium } from '../../src/db/users.js';

describe('giftPremium()', () => {
  const session = { withTransaction: vi.fn() };
  let col;
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.client = { withSession: vi.fn(async callback => callback(session)) };
    session.withTransaction.mockReset().mockImplementation(async callback => callback());
    col = mockDb.collection('users');
    col.findOne.mockReset().mockResolvedValue({ plan: 'premium', gift_count: 2 });
    col.updateOne.mockReset().mockResolvedValue({ acknowledged: true, matchedCount: 1, modifiedCount: 1 });
    col.insertOne.mockReset().mockResolvedValue({ acknowledged: true, insertedId: 'fixture' });
  });
  const gift = () => giftPremium('giver@example.invalid', 'receiver@example.invalid');

  it('debits and credits in one majority transaction and preserves indefinite premium', async () => {
    await expect(gift()).resolves.toBe(true);
    expect(session.withTransaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function),
      expect.objectContaining({ writeConcern: { w: 'majority' }, readConcern: { level: 'snapshot' } }));
    expect(col.updateOne).toHaveBeenCalledTimes(2);
    expect(col.updateOne.mock.calls.every(([, , options]) => options.session === session)).toBe(true);
    const expiry = col.updateOne.mock.calls[1][1][0].$set.premium_expires_at.$cond;
    expect(expiry[1]).toEqual({ $ifNull: ['$premium_expires_at', '$$REMOVE'] });
    expect(expiry[2].$add[1]).toBe(30 * 86400 * 1000);
  });

  it('creates a missing recipient inside the transaction', async () => {
    col.updateOne.mockResolvedValueOnce({ acknowledged: true, modifiedCount: 1 })
      .mockResolvedValueOnce({ acknowledged: true, matchedCount: 0 });
    await expect(gift()).resolves.toBe(true);
    expect(col.insertOne).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      email: 'receiver@example.invalid', plan: 'premium',
    }), { session });
  });

  it('retries the aborted transaction when another request creates the recipient first', async () => {
    col.updateOne.mockResolvedValueOnce({ acknowledged: true, modifiedCount: 1 })
      .mockResolvedValueOnce({ acknowledged: true, matchedCount: 0 });
    col.insertOne.mockRejectedValueOnce(Object.assign(new Error('Fixture insert race'), { code: 11000 }));
    await expect(gift()).resolves.toBe(true);
    expect(session.withTransaction).toHaveBeenCalledTimes(2);
    expect(col.updateOne).toHaveBeenCalledTimes(4);
    expect(col.insertOne).toHaveBeenCalledOnce();
  });

  it('aborts on credit failure without issuing a separate compensation', async () => {
    col.updateOne.mockResolvedValueOnce({ acknowledged: true, modifiedCount: 1 })
      .mockRejectedValueOnce(new Error('Fixture connection closed'));
    await expect(gift()).rejects.toThrow('Fixture connection closed');
    expect(col.updateOne).toHaveBeenCalledTimes(2);
    expect(session.withTransaction).toHaveBeenCalledOnce();
  });

  it('does not start another transaction after an unconfirmed commit', async () => {
    session.withTransaction.mockImplementationOnce(async callback => {
      await callback();
      throw Object.assign(new Error('Fixture commit unconfirmed'), { hasErrorLabel: label => label === 'UnknownTransactionCommitResult' });
    });
    await expect(gift()).rejects.toThrow('Fixture commit unconfirmed');
    expect(session.withTransaction).toHaveBeenCalledOnce();
    expect(col.updateOne).toHaveBeenCalledTimes(2);
  });

  it('does not write outside a transaction when Mongo sessions are unavailable', async () => {
    mockDb.client = {};
    await expect(gift()).rejects.toThrow('requires MongoDB transactions');
    expect(col.updateOne).not.toHaveBeenCalled();
  });
});
