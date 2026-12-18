import { randomUUID } from 'node:crypto';
import * as receipts from '../db/scheduledSummaryReceipts.js';

const COLLECT_LEASE_MS = 60_000;

export async function deliverScheduledSummary({ day, collect, deliver, store = receipts, now = () => new Date() }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new TypeError('Invalid reporting day');
  const token = randomUUID();
  const start = now();
  const claim = await store.claimScheduledSummary(day, token, start, new Date(start.getTime() + COLLECT_LEASE_MS));
  if (!claim || claim.token !== token) return { status: 'already_claimed' };
  let summary;
  try {
    summary = { ...await collect(), date: day };
  } catch {
    await store.abandonSummaryCollection(day, token, now()).catch(() => {});
    return { status: 'collection_failed' };
  }
  // An expired or superseded collector must never emit an email.
  if (!await store.startSummaryDelivery(day, token, now(), summary)) return { status: 'claim_lost' };
  let phase;
  try {
    await deliver(summary);
    phase = 'accepted';
  } catch {
    // The bridge gives no exactly-once delivery guarantee after an ambiguous
    // send. Leave the durable receipt closed to automatic retries.
    phase = 'unconfirmed';
  }
  const committed = await store.finishSummaryDelivery(day, token, now(), phase).catch(() => false);
  return { status: committed ? phase : 'unconfirmed' };
}
