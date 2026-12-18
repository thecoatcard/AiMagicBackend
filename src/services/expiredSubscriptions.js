import { invalidateSession } from '../auth/session.js';
import { writeAuditLog } from '../db/auditLog.js';
import { revertExpiredPremiums } from '../db/users.js';
import { invalidateDeveloperAccounts } from '../developer/invalidateAccounts.js';
import { invalidateUserLimitsCache } from '../middleware/rateLimiter.js';

const INVALIDATION_CHUNK = 10;
let inFlight = false;

export async function cleanupExpiredSubscriptions(log) {
  if (inFlight) return;
  inFlight = true;
  try {
    const { reverted, emails = [], partial = false } = await revertExpiredPremiums();
    if (partial) log.warn({ confirmed: reverted }, '[Subscriptions] Expiry pass ended with an unconfirmed write');
    if (reverted === 0) return;

    log.info({ count: reverted }, '[Subscriptions] Auto-downgraded expired premium accounts');
    for (let offset = 0; offset < emails.length; offset += INVALIDATION_CHUNK) {
      const chunk = emails.slice(offset, offset + INVALIDATION_CHUNK);
      await invalidateDeveloperAccounts(chunk, log);
      await Promise.all(chunk.map(email => invalidateUserLimitsCache(email).catch(() => {})));

      // Sessions still carry the old plan. Each invalidation is independent.
      await Promise.all(chunk.map(email =>
        invalidateSession(email).catch(err => {
          log.warn({ err, email }, '[Subscriptions] Failed to invalidate session for downgraded user');
        })
      ));
    }

    writeAuditLog({
      actorEmail: 'system-worker',
      action:     'auto_downgrade',
      meta:       { emails, count: reverted, reason: 'expiry' },
    });
  } catch (err) {
    log.error({ err }, '[Subscriptions] Cleanup task failed');
  } finally {
    inFlight = false;
  }
}
