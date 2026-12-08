import { invalidateSession } from '../auth/session.js';
import { writeAuditLog } from '../db/auditLog.js';
import { revertExpiredPremiums } from '../db/users.js';
import { invalidateDeveloperAccounts } from '../developer/invalidateAccounts.js';
import { invalidateUserLimitsCache } from '../middleware/rateLimiter.js';

export async function cleanupExpiredSubscriptions(log) {
  try {
    const { reverted, emails = [] } = await revertExpiredPremiums();
    if (reverted === 0) return;

    log.info({ count: reverted }, '[Subscriptions] Auto-downgraded expired premium accounts');
    await invalidateDeveloperAccounts(emails, log);
    await Promise.all(emails.map(email => invalidateUserLimitsCache(email).catch(() => {})));

    // Sessions still carry the old plan. Each invalidation is independent.
    await Promise.all(emails.map(email =>
      invalidateSession(email).catch(err => {
        log.warn({ err, email }, '[Subscriptions] Failed to invalidate session for downgraded user');
      })
    ));

    writeAuditLog({
      actorEmail: 'system-worker',
      action:     'auto_downgrade',
      meta:       { emails, count: reverted, reason: 'expiry' },
    });
  } catch (err) {
    log.error({ err }, '[Subscriptions] Cleanup task failed');
  }
}
