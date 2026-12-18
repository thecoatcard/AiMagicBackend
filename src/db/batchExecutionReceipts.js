import { createHash, randomUUID } from 'node:crypto';
import { getDb } from './client.js';

const CLAIMS = 'batch_execution_receipts';
const RESULTS = 'batch_execution_results';
const MAJORITY = { writeConcern: { w: 'majority' }, timeoutMS: 5000 };
const CURRENT_READ = { readPreference: 'primary', readConcern: { level: 'majority' }, timeoutMS: 5000 };
const RESULT_TTL_MS = 30 * 60 * 1000;

export function batchExecutionReceiptId(userEmail, batchId, requestId) {
  return createHash('sha256').update(JSON.stringify([userEmail.toLowerCase(), batchId, requestId])).digest('hex');
}

export async function readBatchExecutionReceipts(userEmail, batchId, jobIds, { db } = {}) {
  const entries = jobIds.map(id => [batchExecutionReceiptId(userEmail, batchId, id), id]);
  const rows = await (db ?? await getDb()).collection(CLAIMS).find({
    _id: { $in: entries.map(([key]) => key) },
  }, { ...CURRENT_READ, projection: { _id: 1, state: 1, dispatch_token: 1 } }).toArray();
  const ids = new Map(entries);
  return new Map(rows.map(row => [ids.get(row._id), row]));
}

export async function claimBatchExecution(id, payloadHash) {
  const collection = (await getDb()).collection(CLAIMS);
  const record = {
    _id: id, payload_hash: payloadHash, dispatch_token: randomUUID(), state: 'dispatching', created_at: new Date(),
  };
  try {
    const write = await collection.insertOne(record, MAJORITY);
    if (!write.acknowledged) throw new Error('Batch execution claim not acknowledged');
    return { created: true, record };
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const existing = await collection.findOne({ _id: id }, CURRENT_READ);
    if (!existing) throw new Error('Batch execution claim cannot be confirmed');
    return { created: false, record: existing };
  }
}

export async function finishBatchExecution(record, state, refundInput) {
  const refund = state === 'failed' && refundInput ? {
    batch_id: refundInput.batchId, request_id: refundInput.requestId, account_email: refundInput.userEmail,
    window: refundInput.window ?? null, state: 'pending', usage_state: 'pending', retry_at: new Date(),
  } : null;
  const write = await (await getDb()).collection(CLAIMS).updateOne({
    _id: record._id, dispatch_token: record.dispatch_token, state: 'dispatching',
  }, { $set: { state, updated_at: new Date(), ...(refund && { refund }) } }, MAJORITY);
  if (!write.acknowledged || write.matchedCount !== 1) throw new Error('Batch execution outcome not confirmed');
}

/** Results have the same retention window as completed BullMQ jobs. Claims outlive results. */
export async function saveBatchExecutionResult(record, result, now = new Date()) {
  const write = await (await getDb()).collection(RESULTS).insertOne({
    _id: record._id, dispatch_token: record.dispatch_token, result, expires_at: new Date(now.getTime() + RESULT_TTL_MS),
  }, MAJORITY);
  if (!write.acknowledged) throw new Error('Batch result not confirmed');
}

export async function readBatchExecutionResult(record, now = new Date()) {
  const doc = await (await getDb()).collection(RESULTS).findOne({
    _id: record._id, dispatch_token: record.dispatch_token, expires_at: { $gt: now },
  }, { ...CURRENT_READ, projection: { result: 1 } });
  return doc?.result ?? null;
}
