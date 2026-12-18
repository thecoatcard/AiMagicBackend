import { getDb } from './client.js';

const COLLECTION = 'queue_bulk_operations';
const options = { writeConcern: { w: 'majority' }, timeoutMS: 5000 };

async function collection() {
  return (await getDb()).collection(COLLECTION);
}

export async function readQueueOperation(id, actor) {
  return (await collection()).findOne({ _id: id, actor }, {
    readPreference: 'primary', readConcern: { level: 'majority' }, timeoutMS: 5000,
  });
}

export async function claimQueueOperation(record) {
  try {
    const result = await (await collection()).insertOne(record, options);
    if (!result.acknowledged) throw new Error('Queue operation not confirmed');
    return { created: true, record };
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const existing = await readQueueOperation(record._id, record.actor);
    if (!existing) throw new Error('Queue operation collision not confirmed');
    return { created: false, record: existing };
  }
}

export async function saveQueueOperation(id, actor, changes) {
  const result = await (await collection()).updateOne({ _id: id, actor, state: 'running' },
    { $set: { ...changes, updated_at: new Date() } }, options);
  if (!result.acknowledged || result.matchedCount !== 1) throw new Error('Queue operation update not confirmed');
}
