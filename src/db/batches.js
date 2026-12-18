import { getDb } from './client.js';
import { createHash } from 'node:crypto';

const COLLECTION = 'batches';

export async function ensureBatchIndexes() {
  const db = await getDb();
  // Legacy records without a string ID do not participate in the invariant.
  return db.collection(COLLECTION).createIndex({ batch_id: 1 }, {
    name: 'batch_id_unique',
    unique: true,
    partialFilterExpression: { batch_id: { $type: 'string' } },
    maxTimeMS: 5_000,
  });
}

/**
 * Persist a batch and its associated job IDs.
 */
export async function createBatch(batchId, { jobIds, userEmail, total }) {
  const db = await getDb();
  const result = await db.collection(COLLECTION).insertOne({
    batch_id: batchId,
    job_ids: jobIds,
    user_email: userEmail,
    total,
    admission_status: 'unknown',
    created_at: new Date(),
  }, { writeConcern: { w: 'majority' }, timeoutMS: 5000 });
  if (!result.acknowledged) throw new Error('Batch admission record not confirmed');
}

/** Record only positive confirmation; never downgrade an accepted batch. */
export async function markBatchAdmissionAccepted(batchId) {
  const db = await getDb();
  const result = await db.collection(COLLECTION).updateOne(
    { batch_id: batchId, admission_status: 'unknown' },
    { $set: { admission_status: 'accepted', admission_confirmed_at: new Date() } },
    { writeConcern: { w: 'majority' }, timeoutMS: 2500 },
  );
  if (!result.acknowledged) throw new Error('Batch admission confirmation not acknowledged');
}

/** Claim the caller's token and planned jobs together before checking quota. */
export async function claimBatchSubmission({ token, batchId, jobIds, userEmail, payloadHash }) {
  const id = 'batch-token:' + createHash('sha256').update(JSON.stringify([userEmail.toLowerCase(), token])).digest('hex');
  const db = await getDb();
  const batches = db.collection(COLLECTION);
  const record = {
    _id: id, batch_id: batchId, job_ids: jobIds, user_email: userEmail, total: jobIds.length,
    payload_hash: payloadHash, admission_status: 'unknown', created_at: new Date(),
  };
  try {
    const write = await batches.insertOne(record, { writeConcern: { w: 'majority' }, timeoutMS: 5000 });
    if (!write.acknowledged) throw new Error('Batch submission claim not confirmed');
    return { created: true, record };
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const existing = await batches.findOne({ _id: id, user_email: userEmail }, {
      readConcern: { level: 'majority' }, readPreference: 'primary', timeoutMS: 2500,
    });
    if (!existing) throw new Error('Batch submission collision not confirmed');
    return { created: false, record: existing };
  }
}

export async function markBatchNotQueued(batchId) {
  const db = await getDb();
  const result = await db.collection(COLLECTION).updateOne(
    { batch_id: batchId, admission_status: 'unknown' },
    { $set: { admission_status: 'not_queued', admission_confirmed_at: new Date() } },
    { writeConcern: { w: 'majority' }, timeoutMS: 2500 },
  );
  if (!result.acknowledged) throw new Error('Batch rejection confirmation not acknowledged');
}

/**
 * Retrieve a batch and verify ownership.
 */
export async function getBatch(batchId, userEmail, isAdmin = false) {
  const db = await getDb();
  const filter = { batch_id: batchId };
  
  // Security: only allow owner or admin to view
  const batch = await db.collection(COLLECTION).findOne(filter);
  if (!batch) return null;

  if (!isAdmin && batch.user_email !== userEmail) {
    const err = new Error('Forbidden');
    err.code = 'FORBIDDEN';
    throw err;
  }

  return batch;
}
