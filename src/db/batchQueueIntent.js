import { getDb } from './client.js';
import { canonicalPayloadHash } from './admissions.js';

const COLLECTION = 'batch_queue_intents';
const WRITE = { writeConcern: { w: 'majority' }, timeoutMS: 5000 };
const READ = { readConcern: { level: 'majority' }, readPreference: 'primary', timeoutMS: 5000 };

export async function ensureBatchQueueIntentIndexes() {
  return (await getDb()).collection(COLLECTION).createIndexes([
    { key: { state: 1, next_check_at: 1, _id: 1 } },
    { key: { expires_at: 1 }, expireAfterSeconds: 0 },
  ], { maxTimeMS: 5000 });
}

export async function storeBatchQueueIntent(db, session, { batchId, userEmail, jobIds, definitions }) {
  // Persist the exact bounded queue payload, without undefined keys or any API secret.
  const jobs = JSON.parse(JSON.stringify(definitions));
  if (!Array.isArray(jobs) || jobs.length !== jobIds.length || jobs.some((job, index) =>
    job.opts?.jobId !== jobIds[index] || job.data?.requestId !== jobIds[index] ||
    job.data.batchId !== batchId || job.data.userEmail !== userEmail || job.data.prompt_index !== index)) {
    throw new Error('Batch queue intent does not match the admitted jobs');
  }
  const digest = canonicalPayloadHash(jobs);
  const saved = await db.collection(COLLECTION).updateOne({ _id: batchId, account_email: userEmail, digest }, {
    $setOnInsert: {
      account_email: userEmail, digest, state: 'pending', definitions: jobs,
      next_check_at: new Date(), created_at: new Date(),
    },
  }, { session, upsert: true });
  if (!saved.acknowledged) throw new Error('Batch queue intent not acknowledged');
}

export async function pendingBatchQueueIntents({ db, now = new Date() } = {}) {
  const collection = (db ?? await getDb()).collection(COLLECTION);
  return collection.find({ state: 'pending', next_check_at: { $lte: now } }, READ)
    .sort({ next_check_at: 1, _id: 1 }).limit(5).toArray();
}

export async function readBatchQueueIntent(batchId, userEmail, { db } = {}) {
  return (db ?? await getDb()).collection(COLLECTION).findOne({ _id: batchId, account_email: userEmail },
    { ...READ, projection: { state: 1 } });
}

export async function finishOrRescheduleBatchQueueIntent(entry, { started, now = new Date(), delayMs = 10_000, db } = {}) {
  const collection = (db ?? await getDb()).collection(COLLECTION);
  const patch = started
    ? { $set: { state: 'handed_off', handed_off_at: now, expires_at: new Date(+now + 7 * 86_400_000) },
      $unset: { definitions: '', next_check_at: '' } }
    : { $set: { next_check_at: new Date(+now + delayMs) } };
  const saved = await collection.updateOne({ _id: entry._id, digest: entry.digest, state: 'pending' }, patch, WRITE);
  if (!saved.acknowledged) throw new Error('Batch queue recovery outcome not acknowledged');
}
