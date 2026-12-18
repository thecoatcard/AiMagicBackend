import { getDb } from './client.js';

const COLLECTION = 'config';

/**
 * Save a specific configuration document (e.g., 'system' or 'models').
 */
export async function savePersistentConfig(id, data) {
  const db = await getDb();
  await db.collection(COLLECTION).updateOne(
    { _id: id },
    { $set: { ...data, updated_at: new Date() } },
    { upsert: true }
  );
}

/** Commit a system settings mutation and return the exact committed revision. */
export async function commitSystemConfigDelta(delta) {
  const db = await getDb();
  return db.collection(COLLECTION).findOneAndUpdate(
    { _id: 'system' },
    { $set: { ...delta, updated_at: new Date() }, $inc: { revision: 1 } },
    { upsert: true, returnDocument: 'after', writeConcern: { w: 'majority' } },
  );
}

export async function initializeSystemConfig(defaults) {
  const db = await getDb();
  return db.collection(COLLECTION).findOneAndUpdate(
    { _id: 'system' },
    { $setOnInsert: { ...defaults, revision: 0, updated_at: new Date() } },
    { upsert: true, returnDocument: 'after', writeConcern: { w: 'majority' } },
  );
}

/** Commit both halves of the legacy fallback pool only if the observed revision still matches. */
export async function compareAndSetFallbackModels(expectedRevision, { fallback_models, disabled_models }) {
  if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
      expectedRevision >= Number.MAX_SAFE_INTEGER)) throw new Error('Invalid fallback configuration revision');
  const revision = (expectedRevision ?? 0) + 1;
  const db = await getDb();
  try {
    const result = await db.collection(COLLECTION).updateOne(
      { _id: 'models', revision: expectedRevision ?? { $exists: false } },
      { $set: { revision, fallback_models, disabled_models, updated_at: new Date() } },
      { upsert: expectedRevision === undefined, writeConcern: { w: 'majority' }, timeoutMS: 5000 },
    );
    if (!result.acknowledged) throw new Error('Fallback configuration commit not acknowledged');
    return result.matchedCount === 1 || result.upsertedCount === 1 ? { revision, fallback_models, disabled_models } : null;
  } catch (error) {
    // A concurrent first write can win the config document's unique _id.
    if (expectedRevision === undefined && error?.code === 11000 && error.keyPattern?._id === 1) return null;
    throw error;
  }
}

/**
 * Retrieve a persistent configuration document by ID.
 */
export async function getPersistentConfig(id, options) {
  const db = await getDb();
  return db.collection(COLLECTION).findOne({ _id: id }, options);
}
