import { getDb } from '../db/client.js';
import { settleBatchUsageCredit } from '../db/batchUsageSettlement.js';
import { settleBatchRedisQuota } from '../middleware/rateLimiter.js';

const COLLECTION = 'batch_execution_receipts';
const INTERVAL_MS = 15_000;
const READ = { readConcern: { level: 'majority' }, readPreference: 'primary', timeoutMS: 5000 };
const WRITE = { writeConcern: { w: 'majority' }, timeoutMS: 5000 };

export async function runBatchRefundPage({ db, now = new Date(), settleUsage = settleBatchUsageCredit,
  settleRedis = settleBatchRedisQuota } = {}) {
  const receipts = (db ?? await getDb()).collection(COLLECTION);
  const pending = await receipts.find({
    state: 'failed', 'refund.state': 'pending', 'refund.retry_at': { $lte: now },
  }, READ).sort({ 'refund.retry_at': 1, _id: 1 }).limit(20).toArray();
  const report = { credited: 0, needsReview: 0, retry: 0 };
  for (const row of pending) {
    const scope = { _id: row._id, dispatch_token: row.dispatch_token, state: 'failed', 'refund.state': 'pending' };
    try {
      const usage = await settleUsage(row);
      if (usage === 'no_longer_pending') continue;
      const redis = await settleRedis(row.refund.account_email, row._id, row.refund.window);
      const state = usage === 'credited' ? 'settled' : 'needs_review';
      const write = await receipts.updateOne(scope, {
        $set: { 'refund.state': state, 'refund.redis_state': redis, 'refund.settled_at': new Date() },
        $unset: { 'refund.window': '', 'refund.retry_at': '' },
      }, WRITE);
      if (!write.acknowledged) throw new Error('Batch refund outcome not acknowledged');
      if (write.matchedCount === 1) report[state === 'settled' ? 'credited' : 'needsReview']++;
    } catch {
      report.retry++;
      // Replays are idempotent in both datastores; back off one receipt without starving the next.
      await receipts.updateOne(scope, { $set: { 'refund.retry_at': new Date(now.getTime() + INTERVAL_MS) } }, WRITE).catch(() => {});
    }
  }
  return report;
}

export function startBatchRefundSettlement({ run = runBatchRefundPage, log = console } = {}) {
  let active;
  const tick = () => {
    if (active) return;
    active = Promise.resolve().then(() => run())
      .then(report => { if (report.needsReview || report.retry) log.warn({ report }, 'Batch refund settlement needs follow-up'); })
      .catch(() => log.warn('Batch refund settlement scan temporarily unavailable'))
      .finally(() => { active = null; });
  };
  tick();
  const interval = setInterval(tick, INTERVAL_MS);
  interval.unref?.();
  return async () => { clearInterval(interval); await active; };
}
