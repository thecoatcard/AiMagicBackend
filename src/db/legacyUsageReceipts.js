import { getDb } from './client.js';

const COLLECTION = 'legacy_usage_receipts';
const RETAIN_MS = 7 * 86_400_000;
const WRITE = { writeConcern: { w: 'majority' }, timeoutMS: 4000 };
const TX = { readConcern: { level: 'snapshot' }, readPreference: 'primary',
  writeConcern: { w: 'majority' }, timeoutMS: 9000 };
const READ = { readConcern: { level: 'majority' }, readPreference: 'primary', timeoutMS: 4000 };
const RECEIPT_ID = /^[a-f0-9]{64}$/;

export async function ensureLegacyUsageIndexes() {
  return (await getDb()).collection(COLLECTION).createIndexes([
    { key: { expires_at: 1 }, expireAfterSeconds: 0 },
    { key: { state: 1, refund_retry_at: 1, _id: 1 } },
  ], { maxTimeMS: 5000 });
}

export async function chargeLegacyUsage({ id, email, count, window }) {
  if (!RECEIPT_ID.test(id) || typeof email !== 'string' || !email ||
      !Number.isSafeInteger(count) || count < 1 || count > 100) throw new TypeError('Invalid legacy usage receipt');
  const db = await getDb();
  return db.client.withSession(session => session.withTransaction(async () => {
    const users = db.collection('users');
    const receipts = db.collection(COLLECTION);
    const account = await users.findOne({ email }, { session, projection: { _id: 1 } });
    if (!account?._id) throw new Error('Legacy usage account unavailable');
    const existing = await receipts.findOne({ _id: id }, { session });
    if (existing) {
      if (String(existing.account_id) === String(account._id) && existing.count === count &&
          existing.account_email === email && existing.state === 'charged') return true;
      throw new Error('Legacy usage receipt identity changed');
    }
    const debit = await users.updateOne({ _id: account._id, email }, { $inc: { 'usage.total_requests': count } }, { session });
    if (!debit.acknowledged || debit.modifiedCount !== 1) throw new Error('Legacy usage charge not confirmed');
    const now = new Date();
    const receipt = await receipts.insertOne({
      _id: id, account_id: account._id, account_email: email,
      count, window: window ?? null, state: 'charged', created_at: now, expires_at: new Date(+now + RETAIN_MS),
    }, { session });
    if (!receipt.acknowledged) throw new Error('Legacy usage receipt not confirmed');
    return true;
  }, TX));
}

export async function stageLegacyUsageRefund(id, accountEmail) {
  if (!RECEIPT_ID.test(id)) throw new TypeError('Invalid legacy usage receipt');
  const db = await getDb();
  return db.client.withSession(session => session.withTransaction(async () => {
    const receipts = db.collection(COLLECTION);
    const scope = { _id: id, ...(accountEmail && { account_email: accountEmail }) };
    const receipt = await receipts.findOne(scope, { session });
    if (!receipt || receipt.state === 'settled') return null;
    if (receipt.state === 'refund_pending') return receipt;
    if (receipt.state !== 'charged') return null;
    const users = db.collection('users');
    const credit = await users.updateOne({
      _id: receipt.account_id, email: receipt.account_email, 'usage.total_requests': { $gte: receipt.count },
    }, { $inc: { 'usage.total_requests': -receipt.count } }, { session });
    if (!credit.acknowledged) throw new Error('Legacy usage credit not confirmed');
    const now = new Date();
    const fields = { state: 'refund_pending', refund_at: now, refund_retry_at: now,
      usage_credit: credit.modifiedCount === 1 ? 'credited' : 'account_or_balance_unavailable' };
    const saved = await receipts.updateOne({ ...scope, state: 'charged' }, { $set: fields }, { session });
    if (!saved.acknowledged || saved.matchedCount !== 1) throw new Error('Legacy usage refund not confirmed');
    return { ...receipt, ...fields };
  }, TX));
}

export async function listLegacyRefunds(now, limit = 20) {
  return (await getDb()).collection(COLLECTION).find({
    state: 'refund_pending', refund_retry_at: { $lte: now },
  }, READ).sort({ refund_retry_at: 1, _id: 1 }).limit(limit).toArray();
}

export async function finishLegacyRefund(id, state, now = new Date()) {
  const result = await (await getDb()).collection(COLLECTION).updateOne({ _id: id, state: 'refund_pending' }, {
    $set: { state: 'settled', redis_credit: state, settled_at: now }, $unset: { window: '', refund_retry_at: '' },
  }, WRITE);
  if (!result.acknowledged) throw new Error('Legacy Redis refund not confirmed');
}

export async function retryLegacyRefundLater(id, retryAt) {
  await (await getDb()).collection(COLLECTION).updateOne({ _id: id, state: 'refund_pending' },
    { $set: { refund_retry_at: retryAt } }, WRITE);
}
