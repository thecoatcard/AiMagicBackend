import { createHash, randomUUID } from 'node:crypto';
import { withQueueRequestBudget } from './requestBudget.js';

const OPERATIONS = {
  retry_failed: { state: 'failed', scan: 'getFailed', method: 'retry', count: 'retried' },
  drain_failed: { state: 'failed', scan: 'getFailed', method: 'remove', count: 'drained' },
  drain_completed: { state: 'completed', scan: 'getCompleted', method: 'remove', count: 'drained' },
};
const CHUNK_SIZE = 25;

export const QUEUE_OPERATION_ID = /^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
export const QUEUE_OPERATION_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

function idFor(actor, key) {
  return key === undefined ? randomUUID() : createHash('sha256').update(JSON.stringify([actor, key])).digest('hex');
}

export function summarizeQueueOperation(record) {
  const action = OPERATIONS[record.action];
  const jobs = record.jobs.map(({ job_id, outcome }) => ({
    job_id,
    outcome: outcome === 'in_progress' ? 'unconfirmed' : outcome,
  }));
  return {
    operation_id: record._id,
    status_url: '/v1/queue/operations/' + record._id,
    action: record.action,
    state: record.state === 'running' && record.deadline_at && record.deadline_at <= new Date()
      ? 'unconfirmed' : record.state,
    [action.count]: jobs.filter(item => item.outcome === 'applied').length,
    skipped: jobs.filter(item => ['state_changed', 'requires_new_submission'].includes(item.outcome)).length,
    ...(record.action === 'retry_failed' && {
      requires_new_submission: jobs.filter(item => item.outcome === 'requires_new_submission').length,
    }),
    unconfirmed: jobs.filter(item => item.outcome === 'unconfirmed').length,
    has_more: record.has_more,
    jobs,
  };
}

export async function runQueueOperation({ action, actor, key, limit, getQueue, store, timeoutMs }) {
  const definition = OPERATIONS[action];
  const id = idFor(actor, key);
  function replay(record) {
    return record.action !== action || record.limit !== limit ? { conflict: true } : { record };
  }
  if (key !== undefined) {
    const previous = await store.readQueueOperation(id, actor);
    if (previous) return replay(previous);
  }

  const queue = getQueue();
  // Only select a bounded snapshot. A retry never scans another page or
  // re-issues side effects under the same operation ID.
  const snapshot = await withQueueRequestBudget(() => queue[definition.scan](0, limit), timeoutMs);
  const selected = snapshot.slice(0, limit);
  const claim = await store.claimQueueOperation({
    _id: id, actor, action, limit, state: 'running', created_at: new Date(),
    deadline_at: new Date(Date.now() + (timeoutMs ?? 5000) + 5000), has_more: snapshot.length > limit,
    jobs: selected.map(job => ({ job_id: String(job.id), outcome: 'not_started' })),
  });
  if (!claim.created) return replay(claim.record);
  let record = claim.record;

  async function persist(jobs, state = 'running') {
    await store.saveQueueOperation(id, actor, { jobs, state });
    record = { ...record, jobs, state };
  }

  try {
    await withQueueRequestBudget(async signal => {
      for (let index = 0; index < selected.length; index += CHUNK_SIZE) {
        signal.throwIfAborted();
        const chunk = selected.slice(index, index + CHUNK_SIZE);
        const changed = record.jobs.map((job, i) =>
          i >= index && i < index + chunk.length ? { ...job, outcome: 'in_progress' } : job);
        await persist(changed);
        signal.throwIfAborted();
        const outcomes = await Promise.all(chunk.map(async job => {
          try {
            if (signal.aborted) return 'not_started';
            const state = await job.getState();
            if (state !== definition.state) return 'state_changed';
            if (action === 'retry_failed' && job.data?.batchId) return 'requires_new_submission';
            if (signal.aborted) return 'not_started';
            await job[definition.method]();
            return 'applied';
          } catch {
            // A lost command acknowledgment does not prove a job was unchanged.
            return 'unconfirmed';
          }
        }));
        await persist(record.jobs.map((job, i) =>
          i >= index && i < index + chunk.length ? { ...job, outcome: outcomes[i - index] } : job));
      }
      signal.throwIfAborted();
      const partial = record.jobs.some(job => job.outcome === 'unconfirmed' || job.outcome === 'not_started');
      await persist(record.jobs, partial ? 'partial' : 'complete');
    }, timeoutMs);
  } catch {
    // The durable plan and whichever outcomes were confirmed remain visible.
    // In particular, never retry a job just because Mongo or Redis went quiet.
  }
  return { record };
}
