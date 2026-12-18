import { getDb } from './client.js';

const COLLECTION = 'notification_delivery_receipts';
const writeOptions = { writeConcern: { w: 'majority' }, timeoutMS: 5000 };

async function collection() {
  return (await getDb()).collection(COLLECTION);
}

export async function claimScheduledSummary(day, token, now, until) {
  const id = 'daily-summary:' + day;
  try {
    return await (await collection()).findOneAndUpdate({
      _id: id,
      $or: [{ phase: 'retryable' }, { phase: 'collecting', claim_until: { $lte: now } }],
    }, {
      $setOnInsert: { day, created_at: now },
      $set: { token, claim_until: until, phase: 'collecting', updated_at: now },
    }, { ...writeOptions, upsert: true, returnDocument: 'after' });
  } catch (error) {
    if (error?.code === 11000) return null; // Another replica already owns this day's receipt.
    throw error;
  }
}

async function transition(day, token, from, phase, now, metadata = {}, mustOwnLiveClaim = false) {
  const result = await (await collection()).updateOne({
    _id: 'daily-summary:' + day, token, phase: from,
    ...(mustOwnLiveClaim && { claim_until: { $gt: now } }),
  }, { $set: { ...metadata, phase, updated_at: now } }, writeOptions);
  if (!result.acknowledged) throw new Error('Daily summary transition was not confirmed');
  return result.matchedCount === 1;
}

export const abandonSummaryCollection = (day, token, now) => transition(day, token, 'collecting', 'retryable', now);
export const startSummaryDelivery = (day, token, now, summary) =>
  transition(day, token, 'collecting', 'sending', now, { summary }, true);
export const finishSummaryDelivery = (day, token, now, phase) => transition(day, token, 'sending', phase, now);
