import { getDb } from '../../db/client.js';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const LABEL = /^[a-z][a-z0-9_-]{0,63}$/;
const INSTALLATION = /^[A-Za-z0-9._:-]{1,128}$/;
const TERMINAL = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNRESOLVED'];
const PAGE_SIZE = 25;
const READ = { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 3_000 };
const isDate = date => date instanceof Date && Number.isFinite(date.getTime());
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);

async function recover(db, records, row, signal, now) {
  if (!matches(row?._id, UUID) || row.session_id !== row._id || !matches(row.attempt_id, UUID) ||
      typeof row.account_email !== 'string' || row.account_email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(row.account_email) ||
      !matches(row.installation_id, INSTALLATION) || !matches(row.product, LABEL) || !matches(row.operation, LABEL)) return 'inconsistent';

  const scope = { account_email: row.account_email, product: row.product, operation: row.operation };
  const binding = { _id: row._id, session_id: row.session_id, attempt_id: row.attempt_id,
    installation_id: row.installation_id, ...scope };
  const identity = { request_id: row.session_id, attempt_id: row.attempt_id };
  const event = await db.collection('gateway_usage_events').findOne({
    _id: 'attempt-final:' + row.attempt_id, ...identity, ...scope,
    status: { $in: TERMINAL }, retry_planned: { $ne: true },
  }, { ...READ, projection: { _id: 0, status: 1, occurred_at: 1, credential_id: 1 } });
  if (signal?.aborted) return 'stopped';
  if (!event) return 'pending';
  if (!matches(event.credential_id, UUID) || !isDate(event.occurred_at) || !TERMINAL.includes(event.status)) return 'inconsistent';

  // A partially written terminal event does not by itself authorize a
  // public state change. The general reconciler settles these exact rows first.
  const [admission, attempt] = await Promise.all([
    db.collection('gateway_requests').findOne({
      request_id: row.session_id, installation_id: row.installation_id, ...scope, state: event.status,
    }, { ...READ, projection: { _id: 1 } }),
    db.collection('gateway_provider_attempts').findOne({
      ...identity, attempt_number: 1, credential_id: event.credential_id, state: event.status,
    }, { ...READ, projection: { _id: 1 } }),
  ]);
  if (signal?.aborted) return 'stopped';
  if (!admission || !attempt) return 'pending';

  const result = await records.updateOne({ ...binding, state: 'OPEN' }, {
    $set: { state: event.status, close_reason: 'reconciled_terminal_usage', finished_at: event.occurred_at, updated_at: new Date(now()) },
  }, { writeConcern: { w: 'majority' }, timeoutMS: 5_000 });
  if (!result.acknowledged) return 'unavailable';
  return result.modifiedCount === 1 ? 'reconciled' : 'unchanged';
}

/** Scan bounded pages of stale OPEN sessions; never dispatch, release or synthesize usage. */
export async function runLiveTerminalRecoveryPage({ before, after = null, signal, loadDb = getDb, now = Date.now } = {}) {
  if (signal?.aborted) return { nextCursor: after, counts: {} };
  if (!isDate(before) || (after !== null &&
      (!isDate(after.updatedAt) || after.updatedAt >= before || typeof after.id !== 'string'))) throw new TypeError('Invalid Live recovery cursor');
  const db = await loadDb();
  if (signal?.aborted) return { nextCursor: after, counts: {} };
  const records = db.collection('gateway_live_sessions');
  const filter = { state: 'OPEN', updated_at: { $lt: before }, _id: { $type: 'string' } };
  if (after) filter.$or = [
    { updated_at: { $gt: after.updatedAt } },
    { updated_at: after.updatedAt, _id: { $gt: after.id } },
  ];
  const rows = await records.find(filter, { ...READ, projection: {
    _id: 1, session_id: 1, attempt_id: 1, account_email: 1, installation_id: 1, product: 1, operation: 1, updated_at: 1,
  } }).sort({ updated_at: 1, _id: 1 }).limit(PAGE_SIZE + 1).toArray();
  const page = rows.slice(0, PAGE_SIZE);
  const counts = {};
  for (const row of page) {
    if (signal?.aborted) return { nextCursor: after, counts };
    let status;
    try { status = await recover(db, records, row, signal, now); }
    catch { status = 'unavailable'; }
    if (signal?.aborted) return { nextCursor: after, counts };
    counts[status] = (counts[status] ?? 0) + 1;
  }
  const last = page.at(-1);
  return { nextCursor: rows.length > PAGE_SIZE ? { id: last._id, updatedAt: last.updated_at } : null, counts };
}
