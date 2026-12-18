import { getDb } from './client.js';
import { storeBatchQueueIntent } from './batchQueueIntent.js';

const CHARGES = 'batch_usage_charges';
const EXECUTIONS = 'batch_execution_receipts';
const TX = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' },
  readPreference: 'primary', timeoutMS: 15_000 };

/**
 * Commit the usage debit and its proof together. Existing batch executions
 * without this receipt must not debit whichever account currently owns an email.
 */
export async function chargeBatchUsage({ batchId, userEmail, jobIds, definitions }) {
  if (typeof batchId !== 'string' || typeof userEmail !== 'string' || !Array.isArray(jobIds) || !jobIds.length ||
      jobIds.length > 100 || new Set(jobIds).size !== jobIds.length) throw new TypeError('Invalid batch usage scope');
  const db = await getDb();
  return db.client.withSession(session => session.withTransaction(async () => {
    const charges = db.collection(CHARGES);
    const users = db.collection('users');
    const account = await users.findOne({ email: userEmail }, { session, projection: { _id: 1 } });
    if (!account?._id) throw new Error('Batch quota account is unavailable');
    const prior = await charges.findOne({ _id: batchId }, { session });
    if (prior) {
      if (String(prior.account_id) === String(account._id) && prior.account_email === userEmail &&
          prior.job_ids.length === jobIds.length && prior.job_ids.every((id, i) => id === jobIds[i])) {
        if (definitions) await storeBatchQueueIntent(db, session, { batchId, userEmail, jobIds, definitions });
        return true;
      }
      throw new Error('Batch quota charge does not match its admission');
    }
    const debit = await users.updateOne({ _id: account._id, email: userEmail },
      { $inc: { 'usage.total_requests': jobIds.length } }, { session });
    if (!debit.acknowledged || debit.modifiedCount !== 1) throw new Error('Batch usage debit not confirmed');
    const receipt = await charges.insertOne({
      _id: batchId, account_id: account._id, account_email: userEmail, job_ids: jobIds, created_at: new Date(),
    }, { session });
    if (!receipt.acknowledged) throw new Error('Batch usage receipt not confirmed');
    if (definitions) await storeBatchQueueIntent(db, session, { batchId, userEmail, jobIds, definitions });
    return true;
  }, TX));
}

export async function settleBatchUsageCredit(receipt) {
  const db = await getDb();
  return db.client.withSession(session => session.withTransaction(async () => {
    const executions = db.collection(EXECUTIONS);
    const scope = { _id: receipt._id, dispatch_token: receipt.dispatch_token, state: 'failed', 'refund.state': 'pending' };
    const current = await executions.findOne(scope, { session, projection: { refund: 1 } });
    if (!current) return 'no_longer_pending';
    const refund = current.refund;
    if (refund.usage_state !== 'pending') return refund.usage_state;

    const charge = await db.collection(CHARGES).findOne({
      _id: refund.batch_id, account_email: refund.account_email, job_ids: refund.request_id,
    }, { session, projection: { account_id: 1 } });
    let outcome = 'charge_unconfirmed';
    if (charge?.account_id) {
      // The original account identity, not mere reuse of its email, owns this credit.
      const debit = await db.collection('users').updateOne({
        _id: charge.account_id, email: refund.account_email, 'usage.total_requests': { $gte: 1 },
      }, { $inc: { 'usage.total_requests': -1 } }, { session });
      if (!debit.acknowledged) throw new Error('Batch usage credit was not acknowledged');
      outcome = debit.modifiedCount === 1 ? 'credited' : 'account_or_balance_unavailable';
    }
    const saved = await executions.updateOne({ ...scope, 'refund.usage_state': 'pending' },
      { $set: { 'refund.usage_state': outcome } }, { session });
    if (!saved.acknowledged || saved.matchedCount !== 1) throw new Error('Batch usage credit outcome was not acknowledged');
    return outcome;
  }, TX));
}
