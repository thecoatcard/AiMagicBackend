import { createHash, randomUUID } from 'node:crypto';
import * as receipts from '../db/alertDeliveryReceipts.js';

const MAX_WINDOW_SECONDS = 86_400;
const ACKNOWLEDGMENT_LEASE_MS = 120_000;
const SAFE_RETRY_DELAY_MS = 30_000;
const RETAIN_MS = 86_400_000;

/** Never reserve or send from an uncoordinated local throttle. */
export async function deliverThrottledAlert(key, ttlSeconds, deliver, {
  store = receipts, now = () => new Date(),
} = {}) {
  const seconds = Math.min(MAX_WINDOW_SECONDS, Math.ceil(ttlSeconds));
  if (!Number.isSafeInteger(seconds) || seconds < 1) return { status: 'disabled' };
  const id = 'alert:' + createHash('sha256').update(key).digest('hex');
  const token = randomUUID();
  const start = now();
  const windowUntil = new Date(start.getTime() + seconds * 1000);
  const lease = new Date(start.getTime() + ACKNOWLEDGMENT_LEASE_MS);
  const retain = new Date(Math.max(windowUntil.getTime(), lease.getTime()) + RETAIN_MS);
  const claim = await store.claimAlertDelivery(id, token, start, windowUntil, lease, retain);
  if (!claim || claim.token !== token) return { status: 'suppressed' };
  let phase;
  try {
    const reply = await deliver();
    phase = reply?.success === true ? 'accepted' : 'unconfirmed';
  } catch (error) {
    phase = error?.deliveryOutcome === 'rejected_before_send' ? 'rejected' : 'unconfirmed';
  }

  const finished = now();
  const retryAt = phase === 'rejected' ? new Date(finished.getTime() + SAFE_RETRY_DELAY_MS) : null;
  const recorded = await store.finishAlertDelivery(id, token, phase, finished, retryAt).catch(() => false);
  return { status: recorded ? phase : 'unconfirmed' };
}
