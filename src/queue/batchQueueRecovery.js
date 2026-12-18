import { getQueue } from './index.js';
import { withQueueRequestBudget } from './requestBudget.js';
import { readBatchExecutionReceipts } from '../db/batchExecutionReceipts.js';
import { finishOrRescheduleBatchQueueIntent, pendingBatchQueueIntents } from '../db/batchQueueIntent.js';
import { markBatchAdmissionAccepted } from '../db/batches.js';

const INTERVAL_MS = 10_000;
const PAGE = 10;

export async function runBatchQueueRecovery({ db, queue, now = new Date(), markAccepted = markBatchAdmissionAccepted } = {}) {
  const rows = await pendingBatchQueueIntents({ db, now });
  const report = { republished: 0, handedOff: 0, retry: 0 };
  for (const row of rows) {
    try {
      const jobs = row.definitions;
      if (!Array.isArray(jobs) || jobs.length === 0 || jobs.length > 100) throw new Error('Invalid durable batch intent');
      const ids = jobs.map(job => job.opts.jobId);
      const executed = await readBatchExecutionReceipts(row.account_email, row._id, ids, { db });
      const allClaimed = ids.every(id => executed.has(id));
      if (!allClaimed) {
        const backend = queue ?? getQueue();
        await withQueueRequestBudget(async signal => {
          for (let start = 0; start < jobs.length; start += PAGE) {
            signal.throwIfAborted();
            const chunk = jobs.slice(start, start + PAGE).filter(job => !executed.has(job.opts.jobId));
            const checks = await Promise.all(chunk.map(async definition => {
              const id = definition.opts.jobId;
              const present = typeof backend.getJobState === 'function'
                ? !['unknown', null, undefined].includes(await backend.getJobState(id))
                : Boolean(await backend.getJob(id));
              return present ? null : definition;
            }));
            signal.throwIfAborted();
            const missing = checks.filter(Boolean);
            if (missing.length) {
              const accepted = await backend.addBulk(missing);
              if (!Array.isArray(accepted) || accepted.length !== missing.length ||
                !missing.every((definition, i) => accepted[i]?.id === definition.opts.jobId)) {
                throw new Error('The reprojection did not confirm each job ID');
              }
              report.republished += missing.length;
            }
          }
        }, 10_000);
      }
      await markAccepted(row._id);
      // An accepted Redis reply alone is not enough to discard the payload:
      // the queue can disappear again before workers reach it.
      await finishOrRescheduleBatchQueueIntent(row, { started: allClaimed, db, now });
      if (allClaimed) report.handedOff++;
    } catch {
      report.retry++;
      await finishOrRescheduleBatchQueueIntent(row, { started: false, db, now, delayMs: 60_000 }).catch(() => {});
    }
  }
  return report;
}

export function startBatchQueueRecovery({ run = runBatchQueueRecovery, log = console } = {}) {
  let active;
  const tick = () => {
    if (active) return;
    active = Promise.resolve().then(run)
      .then(report => {
        if (report.republished || report.retry) log.info({ report }, 'Batch queue recovery finished');
      })
      .catch(() => log.warn('Batch queue recovery temporarily unavailable'))
      .finally(() => { active = null; });
  };
  tick();
  const timer = setInterval(tick, INTERVAL_MS);
  timer.unref?.();
  return async () => { clearInterval(timer); await active; };
}
