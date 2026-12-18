import { UnrecoverableError } from 'bullmq';
import { canonicalPayloadHash } from '../db/admissions.js';
import * as receipts from '../db/batchExecutionReceipts.js';

function terminal(message, code, allowBatchRefund = false) {
  return Object.assign(new UnrecoverableError(message), { code, allowBatchRefund });
}

function unconfirmed() {
  return terminal('Prior batch execution could not be confirmed. Do not resubmit blindly.', 'BATCH_EXECUTION_UNCONFIRMED');
}

export async function runBatchExecutionOnce(job, dispatch, {
  store = receipts, confirmedFailures = new Set(),
} = {}) {
  const { batchId, requestId, userEmail, prompt, model, options } = job.data;
  if (!batchId || !requestId || typeof userEmail !== 'string' || !userEmail ||
      (job.id !== undefined && job.id !== requestId)) {
    throw terminal('Batch job identity could not be verified.', 'BATCH_IDENTITY_UNAVAILABLE');
  }
  const id = receipts.batchExecutionReceiptId(userEmail, batchId, requestId);
  const payloadHash = canonicalPayloadHash({ prompt, options: options ?? {}, ...(model !== undefined && { model }) });
  const claimed = await store.claimBatchExecution(id, payloadHash);
  const record = claimed.record;
  if (record.payload_hash !== payloadHash) throw unconfirmed();

  if (!claimed.created) {
    // A previous worker can have saved the output before BullMQ or the final
    // receipt acknowledged it. Only the same durable dispatch token can recover it.
    if (['dispatching', 'succeeded', 'unconfirmed'].includes(record.state)) {
      const result = await store.readBatchExecutionResult(record);
      if (result != null) return result;
    }
    if (record.state === 'succeeded') throw terminal('The original result is no longer available.', 'BATCH_RESULT_EXPIRED');
    if (record.state === 'failed') throw terminal('The original batch attempt failed.', 'BATCH_ALREADY_FAILED');
    throw unconfirmed();
  }

  // A job redelivered during rollout may have started on an older worker with
  // no durable receipt. Do not assume that missing evidence means no send.
  if ((job.attemptsStarted ?? 1) > 1 || (job.attemptsMade ?? 0) > 0) {
    await store.finishBatchExecution(record, 'unconfirmed').catch(() => {});
    throw unconfirmed();
  }

  let result;
  try { result = await dispatch(); }
  catch {
    await store.finishBatchExecution(record, 'unconfirmed').catch(() => {});
    throw unconfirmed();
  }

  if (result?.error) {
    const unknownCompletion = ['DEADLINE_EXCEEDED', 'RETRIES_EXHAUSTED'].includes(result.code) ||
      result.httpStatus === 408 || result.httpStatus === 499;
    const rejected = !unknownCompletion && ((result.httpStatus >= 400 && result.httpStatus < 499) ||
      confirmedFailures.has(result.code));
    if (!rejected) {
      await store.finishBatchExecution(record, 'unconfirmed').catch(() => {});
      throw unconfirmed();
    }
    try { await store.finishBatchExecution(record, 'failed', {
      batchId, requestId, userEmail, window: job.data.legacyQuotaWindow,
    }); }
    catch { throw unconfirmed(); }
    throw terminal('This batch job could not be completed.', 'BATCH_PROVIDER_FAILED');
  }

  if (!result || typeof result !== 'object') {
    await store.finishBatchExecution(record, 'unconfirmed').catch(() => {});
    throw unconfirmed();
  }
  try { await store.saveBatchExecutionResult(record, result); }
  catch { throw unconfirmed(); }
  // The committed result is safe to return even if this second write loses its
  // acknowledgment. Redelivery can use the stored payload without dispatching.
  await store.finishBatchExecution(record, 'succeeded').catch(() => {});
  return result;
}
