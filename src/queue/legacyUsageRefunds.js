import { getRedis } from '../redis/client.js';
import { listLegacyRefunds, retryLegacyRefundLater, stageLegacyUsageRefund } from '../db/legacyUsageReceipts.js';
import { LEGACY_REFUND_INTENTS, settleLegacyRefundReceipt } from '../middleware/rateLimiter.js';

const INTERVAL = 30_000;

export async function recoverLegacyUsageRefunds({ now = new Date(), redis = getRedis() } = {}) {
  const report = { settled: 0, retry: 0 };
  // A failed Mongo write can leave a durable Redis hint. It never grants
  // a credit without a corresponding Mongo usage receipt.
  const ids = await redis.zrangebyscore(LEGACY_REFUND_INTENTS, '-inf', +now, 'LIMIT', 0, 20).catch(() => []);
  for (const id of ids) {
    try {
      await stageLegacyUsageRefund(id);
      await redis.zrem(LEGACY_REFUND_INTENTS, id);
    } catch {
      report.retry++;
      await redis.zadd(LEGACY_REFUND_INTENTS, +now + INTERVAL, id).catch(() => {});
    }
  }
  for (const receipt of await listLegacyRefunds(now)) {
    try { await settleLegacyRefundReceipt(receipt); report.settled++; }
    catch {
      report.retry++;
      await retryLegacyRefundLater(receipt._id, new Date(+now + INTERVAL)).catch(() => {});
    }
  }
  return report;
}

export function startLegacyUsageRefundRecovery({ run = recoverLegacyUsageRefunds, log = console } = {}) {
  let active;
  const tick = () => {
    if (active) return;
    active = Promise.resolve().then(run)
      .then(report => { if (report.retry) log.warn({ report }, 'Some legacy usage refunds remain queued'); })
      .catch(() => log.warn('Legacy usage refund recovery temporarily unavailable'))
      .finally(() => { active = null; });
  };
  tick();
  const timer = setInterval(tick, INTERVAL);
  timer.unref?.();
  return async () => { clearInterval(timer); await active; };
}
