import { expect, it, vi } from 'vitest';

const { invalidateAccount, revertExpiredPremiums, invalidateSession } = vi.hoisted(() => ({
  invalidateAccount: vi.fn(), revertExpiredPremiums: vi.fn(), invalidateSession: vi.fn(),
}));

vi.mock('../../src/config.js', () => ({ config: { developerApiEnabled: true } }));
vi.mock('../../src/developer/keyCache.js', () => ({ invalidateAccount }));
vi.mock('../../src/db/users.js', () => ({ revertExpiredPremiums }));
vi.mock('../../src/auth/session.js', () => ({ invalidateSession }));
vi.mock('../../src/middleware/rateLimiter.js', () => ({ invalidateUserLimitsCache: vi.fn(async () => {}) }));
vi.mock('../../src/db/auditLog.js', () => ({ writeAuditLog: vi.fn() }));

import { cleanupExpiredSubscriptions } from '../../src/services/expiredSubscriptions.js';

it('invalidates every reverted account even when an invalidation rejects', async () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const emails = ['a@example.test', 'b@example.test'];
  revertExpiredPremiums.mockResolvedValue({ reverted: 2, emails });
  invalidateAccount.mockRejectedValueOnce(new Error('private Redis URL or key text'));
  invalidateSession.mockResolvedValue(undefined);

  await cleanupExpiredSubscriptions(log);

  expect(invalidateAccount.mock.calls).toEqual(emails.map(email => [email]));
  expect(invalidateSession.mock.calls).toEqual(emails.map(email => [email]));
  expect(log.warn).toHaveBeenCalledExactlyOnceWith('[Developer API] Account key cache invalidation failed');
  expect(log.error).not.toHaveBeenCalled();
});
