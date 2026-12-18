import { beforeEach, expect, it, vi } from 'vitest';

const { invalidateAccount, revertExpiredPremiums, invalidateSession, invalidateUserLimitsCache, writeAuditLog } = vi.hoisted(() => ({
  invalidateAccount: vi.fn(), revertExpiredPremiums: vi.fn(), invalidateSession: vi.fn(),
  invalidateUserLimitsCache: vi.fn(), writeAuditLog: vi.fn(),
}));

vi.mock('../../src/config.js', () => ({ config: { developerApiEnabled: true } }));
vi.mock('../../src/developer/keyCache.js', () => ({ invalidateAccount }));
vi.mock('../../src/db/users.js', () => ({ revertExpiredPremiums }));
vi.mock('../../src/auth/session.js', () => ({ invalidateSession }));
vi.mock('../../src/middleware/rateLimiter.js', () => ({ invalidateUserLimitsCache }));
vi.mock('../../src/db/auditLog.js', () => ({ writeAuditLog }));

import { cleanupExpiredSubscriptions } from '../../src/services/expiredSubscriptions.js';

beforeEach(() => {
  vi.resetAllMocks();
  invalidateAccount.mockResolvedValue(undefined);
  invalidateSession.mockResolvedValue(undefined);
  invalidateUserLimitsCache.mockResolvedValue(undefined);
});

it('runs one bounded invalidation chunk at a time and ignores overlapping cleanup ticks', async () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const emails = Array.from({ length: 11 }, (_, i) => `expiry-${i}@example.test`);
  let finish;
  let started;
  const firstSession = new Promise(resolve => { started = resolve; });
  const sessionGate = new Promise(resolve => { finish = resolve; });
  revertExpiredPremiums.mockResolvedValueOnce({ reverted: 11, emails });
  invalidateSession.mockImplementationOnce(() => { started(); return sessionGate; });

  const first = cleanupExpiredSubscriptions(log);
  await firstSession;
  try {
    expect(invalidateSession).toHaveBeenCalledTimes(10);
    await cleanupExpiredSubscriptions(log);
    expect(revertExpiredPremiums).toHaveBeenCalledOnce();
  } finally {
    finish();
    await first;
  }
  expect(invalidateSession).toHaveBeenCalledTimes(11);
});

it('invalidates and audits confirmed downgrades after a later unconfirmed write', async () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const email = 'confirmed@example.test';
  revertExpiredPremiums.mockResolvedValue({ reverted: 1, emails: [email], partial: true });
  await cleanupExpiredSubscriptions(log);
  expect(invalidateAccount).toHaveBeenCalledExactlyOnceWith(email);
  expect(invalidateUserLimitsCache).toHaveBeenCalledExactlyOnceWith(email);
  expect(invalidateSession).toHaveBeenCalledExactlyOnceWith(email);
  expect(writeAuditLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    action: 'auto_downgrade', meta: { emails: [email], count: 1, reason: 'expiry' },
  }));
  expect(log.warn).toHaveBeenCalledExactlyOnceWith({ confirmed: 1 }, expect.any(String));
});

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
