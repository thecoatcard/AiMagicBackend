import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { config, invalidateAccount, users, withTransaction } = vi.hoisted(() => ({
  config: { developerApiEnabled: true },
  invalidateAccount: vi.fn(),
  withTransaction: vi.fn(),
  users: {
    find: vi.fn(), findOne: vi.fn(), updateOne: vi.fn(), updateMany: vi.fn(), deleteOne: vi.fn(), findOneAndDelete: vi.fn(), countDocuments: vi.fn(),
  },
}));

vi.mock('../../src/config.js', () => ({ config }));
vi.mock('../../src/developer/keyCache.js', () => ({ invalidateAccount }));
vi.mock('../../src/db/client.js', () => ({ getDb: async () => ({ collection: () => users, client: { withSession: callback => callback({ withTransaction }) } }) }));
vi.mock('../../src/auth/roles.js', () => ({ requireAdmin: async () => {}, requireOwner: async () => {} }));
vi.mock('../../src/auth/session.js', () => ({ invalidateSession: async () => {} }));
vi.mock('../../src/auth/supportImpersonation.js', () => ({ createSupportGrant: vi.fn() }));
vi.mock('../../src/middleware/rateLimiter.js', () => ({ invalidateUserLimitsCache: async () => {} }));
vi.mock('../../src/redis/systemConfig.js', () => ({ getPlanDailyLimit: vi.fn() }));
vi.mock('../../src/services/notifications.js', () => ({
  notifyAccountBlocked: vi.fn(), notifyAccountUnblocked: vi.fn(), notifyPlanChanged: vi.fn(),
}));
vi.mock('../../src/db/auditLog.js', () => ({ recordAuditLog: vi.fn(), writeAuditLog: vi.fn() }));

import { usersRoutes } from '../../src/routes/users.js';
import { referralRoutes } from '../../src/routes/referrals.js';
import { bulkUpdateUsers, revertExpiredPremiums, setDeveloperApiAccess } from '../../src/db/users.js';

describe('developer key cache invalidation on user routes', () => {
  const app = Fastify();
  const email = 'user@example.test';
  const userUrl = `/v1/users/${encodeURIComponent(email)}`;

  beforeAll(async () => {
    app.addHook('onRequest', async request => { request.user = { email: 'owner@example.test' }; });
    await app.register(usersRoutes);
    await app.register(referralRoutes);
  });
  afterAll(async () => { await app.close(); });
  beforeEach(() => {
    vi.resetAllMocks();
    config.developerApiEnabled = true;
    withTransaction.mockImplementation(async callback => callback());
    users.findOne.mockResolvedValue({ email, plan: 'free' });
    users.updateOne.mockResolvedValue({ acknowledged: true, matchedCount: 1, modifiedCount: 1 });
    users.updateMany.mockResolvedValue({ acknowledged: true, matchedCount: 1, modifiedCount: 1 });
    users.findOneAndDelete.mockResolvedValue({ _id: 'fixture-old-account', email });
  });

  it.each([
    ['plan change', 'PATCH', '/plan', { plan: 'premium' }, 200],
    ['block', 'PATCH', '/block', undefined, 200],
    ['unblock', 'PATCH', '/unblock', undefined, 200],
    ['role change', 'PATCH', '/role', { role: 'user' }, 200],
    ['deletion', 'DELETE', '', undefined, 204],
  ])('%s invalidates the account keys after Mongo succeeds', async (_, method, suffix, payload, status) => {
    const response = await app.inject({ method, url: userUrl + suffix, payload });
    expect(response.statusCode).toBe(status);
    expect(invalidateAccount).toHaveBeenCalledExactlyOnceWith(email);
    const write = method === 'DELETE' ? users.findOneAndDelete : users.updateOne;
    expect(invalidateAccount.mock.invocationCallOrder[0]).toBeGreaterThan(write.mock.invocationCallOrder[0]);
  });

  it.each([
    { action: 'block' }, { action: 'unblock' }, { action: 'set_plan', plan: 'free' },
    { action: 'set_plan', plan: 'premium' },
  ])('invalidates affected candidates after bulk $action $plan', async action => {
    const response = await app.inject({
      method: 'POST', url: '/v1/users/bulk', payload: { emails: [email], ...action },
    });
    expect(response.statusCode).toBe(200);
    expect(invalidateAccount).toHaveBeenCalledExactlyOnceWith(email);
  });

  it('skips invalidation when a matched write changes nothing or the feature is off', async () => {
    users.updateOne.mockResolvedValueOnce({ matchedCount: 1, modifiedCount: 0 });
    expect((await app.inject({ method: 'PATCH', url: userUrl + '/block' })).statusCode).toBe(200);
    config.developerApiEnabled = false;
    expect((await app.inject({ method: 'PATCH', url: userUrl + '/unblock' })).statusCode).toBe(200);
    expect(invalidateAccount).not.toHaveBeenCalled();
  });

  it('normalizes and deduplicates bulk eviction after a single Mongo bulk update', async () => {
    const emails = [email, email.toUpperCase(), 'other@example.test'];
    const response = await app.inject({
      method: 'POST', url: '/v1/users/bulk', payload: { emails, action: 'block' },
    });
    expect(response.statusCode).toBe(200);
    expect(users.updateMany).toHaveBeenCalledExactlyOnceWith({ email: { $in: emails } }, { $set: { status: 'blocked' } });
    expect(invalidateAccount.mock.calls).toEqual([[email], ['other@example.test']]);
  });

  it('evicts normalized bulk candidates even when Mongo cannot confirm the write result', async () => {
    const emails = [email, email.toUpperCase(), 'other@example.test'];
    const mongoError = new Error('bulk write interrupted');
    users.updateMany.mockRejectedValueOnce(mongoError);

    await expect(bulkUpdateUsers(emails, { status: 'blocked' })).rejects.toBe(mongoError);

    expect(users.updateMany).toHaveBeenCalledExactlyOnceWith({ email: { $in: emails } }, { $set: { status: 'blocked' } });
    expect(invalidateAccount.mock.calls).toEqual([[email], ['other@example.test']]);
  });

  it('evicts the uncertain account and returns earlier confirmed expiry writes for cleanup', async () => {
    const emails = [email, 'renewed@example.test', 'interrupted@example.test', 'unattempted@example.test'];
    const mongoError = new Error('expiry write interrupted');
    users.find.mockReturnValueOnce({
      sort: () => ({ limit: () => ({ toArray: async () => emails.map(email => ({ email })) }) }),
    });
    users.updateOne.mockResolvedValueOnce({ modifiedCount: 1 })
      .mockResolvedValueOnce({ modifiedCount: 0 })
      .mockRejectedValueOnce(mongoError);

    await expect(revertExpiredPremiums()).resolves.toEqual({ reverted: 1, emails: [email], partial: true });

    expect(users.updateOne).toHaveBeenCalledTimes(3);
    expect(invalidateAccount.mock.calls).toEqual([['interrupted@example.test']]);
  });

  it('invalidates the receiver after a successful premium gift', async () => {
    users.findOne.mockResolvedValueOnce({ plan: 'premium', gift_count: 1 });
    users.updateOne.mockResolvedValueOnce({ acknowledged: true, matchedCount: 1, modifiedCount: 1 });
    users.updateOne.mockResolvedValueOnce({ acknowledged: true, matchedCount: 1, modifiedCount: 1 });
    const response = await app.inject({ method: 'POST', url: '/referrals/gift', payload: { email: email.toUpperCase() } });
    expect(response.statusCode).toBe(200);
    expect(invalidateAccount).toHaveBeenCalledExactlyOnceWith(email);
  });

  it('returns an unconfirmed gift and leaves caches alone when commit is uncertain', async () => {
    users.findOne.mockResolvedValueOnce({ plan: 'premium', gift_count: 1 });
    users.updateOne.mockResolvedValue({ acknowledged: true, matchedCount: 1, modifiedCount: 1 });
    withTransaction.mockImplementationOnce(async callback => {
      await callback();
      throw new Error('Fixture commit unconfirmed');
    });
    const response = await app.inject({ method: 'POST', url: '/referrals/gift', payload: { email } });
    expect(response.statusCode).toBe(503);
    expect(invalidateAccount).not.toHaveBeenCalled();
    expect(users.updateOne).toHaveBeenCalledTimes(2);
  });

  it('invalidates a referrer who earned a premium upgrade', async () => {
    const referrer = 'referrer@example.test';
    users.findOne
      .mockResolvedValueOnce({ email, plan: 'free' })
      .mockResolvedValueOnce({ email, plan: 'premium', referred_by: referrer })
      .mockResolvedValueOnce({ email: referrer, plan: 'free' });
    users.countDocuments.mockResolvedValueOnce(5);
    // Both the initial plan change and the referrer's majority write succeed.
    users.updateOne.mockResolvedValueOnce({ acknowledged: true, matchedCount: 1, modifiedCount: 1 })
      .mockResolvedValueOnce({ acknowledged: true, matchedCount: 1, modifiedCount: 1 });
    const response = await app.inject({ method: 'PATCH', url: userUrl + '/plan', payload: { plan: 'premium' } });
    expect(response.statusCode).toBe(200);
    expect(invalidateAccount.mock.calls).toEqual([[email], [referrer]]);
  });

  it('persists the beta allowlist flag and reports missing users', async () => {
    expect(await setDeveloperApiAccess(email, false)).toBe(true);
    expect(users.updateOne).toHaveBeenCalledExactlyOnceWith({ email }, { $set: { developer_api_access: false } });
    users.updateOne.mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 });
    expect(await setDeveloperApiAccess(email, true)).toBe(false);
  });

  it('keeps a successful write and logs a generic warning when invalidation fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      invalidateAccount.mockRejectedValueOnce(new Error('private Redis URL or key text'));
      const response = await app.inject({ method: 'PATCH', url: userUrl + '/block' });
      expect(response.statusCode).toBe(200);
      expect(warn).toHaveBeenCalledExactlyOnceWith('[Developer API] Account key cache invalidation failed');
    } finally {
      warn.mockRestore();
    }
  });
});
