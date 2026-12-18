import { getDb } from './client.js';

const COLLECTION = 'notification_delivery_receipts';
const options = { writeConcern: { w: 'majority' }, timeoutMS: 5000 };

async function collection() {
  return (await getDb()).collection(COLLECTION);
}

export async function claimAlertDelivery(id, token, now, nextWindow, leaseUntil, retainUntil) {
  const inWindow = { $gt: [{ $ifNull: ['$window_until', now] }, now] };
  try {
    return await (await collection()).findOneAndUpdate({
      _id: id,
      $or: [
        { window_until: { $exists: false } },
        { window_until: { $lte: now }, $or: [{ phase: { $ne: 'sending' } }, { lease_until: { $lte: now } }] },
        { phase: 'rejected', retry_count: { $lt: 1 }, next_attempt_at: { $lte: now } },
      ],
    }, [{ $set: {
      token, phase: 'sending', updated_at: now, lease_until: leaseUntil, expires_at: retainUntil,
      window_until: { $cond: [inWindow, '$window_until', nextWindow] },
      retry_count: { $cond: [inWindow, { $add: ['$retry_count', 1] }, 0] },
    } }], { ...options, upsert: true, returnDocument: 'after' });
  } catch (error) {
    if (error?.code === 11000) return null;
    throw error;
  }
}

export async function finishAlertDelivery(id, token, phase, now, retryAt) {
  const result = await (await collection()).updateOne({ _id: id, token, phase: 'sending' },
    { $set: { phase, updated_at: now, next_attempt_at: retryAt } }, options);
  if (!result.acknowledged) throw new Error('Alert delivery disposition was not confirmed');
  return result.matchedCount === 1;
}
