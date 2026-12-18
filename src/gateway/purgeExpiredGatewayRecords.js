import { ObjectId } from 'mongodb';

const DAY_MS = 86_400_000;
const READ_OPTIONS = { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 10_000 };
const WRITE_OPTIONS = { writeConcern: { w: 'majority' } };
const MAX_PAGE_SIZE = 1000;
const MAX_PAGES = 1000;

const TERMINAL = ['SUCCEEDED', 'FAILED', 'CANCELLED'];

// Periods are chosen-by-engineering. No approved D07 number exists yet.
// Operational rows keep 90 days. Ledger, install and audit rows keep longer.
export const RETENTION_DAYS = Object.freeze({
  gateway_requests: 90,
  gateway_provider_attempts: 90,
  gateway_live_sessions: 90,
  gateway_usage_events: 400,
  installations: 400,
  audit_log: 730,
});

async function protectRequestsWithOpenAttempts(db, rows) {
  const open = await db.collection('gateway_provider_attempts').find(
    { request_id: { $in: rows.map(row => row.request_id) }, state: { $in: ['STARTED', 'UNRESOLVED'] } },
    { ...READ_OPTIONS, projection: { _id: 0, request_id: 1 } },
  ).toArray();
  const blocked = new Set(open.map(attempt => attempt.request_id));
  return rows.filter(row => !blocked.has(row.request_id));
}

// An attempt is kept until its usage event exists, so nothing unbilled is lost.
async function keepAttemptsWithoutUsageEvent(db, rows) {
  const events = await db.collection('gateway_usage_events').find(
    { _id: { $in: rows.map(row => `attempt-final:${row.attempt_id}`) } },
    { ...READ_OPTIONS, projection: { _id: 1 } },
  ).toArray();
  const done = new Set(events.map(event => event._id));
  return rows.filter(row => done.has(`attempt-final:${row.attempt_id}`));
}

async function deleteLiveSessionPage(db, collection, selection) {
  if (typeof db.client?.withSession !== 'function') {
    throw new Error('Live session retention requires MongoDB transactions');
  }
  return db.client.withSession(session => session.withTransaction(async () => {
    // Select the exact parents that are still eligible inside the transaction.
    // No checkpoint deletion survives a conflict or an unconfirmed parent write.
    const selected = await collection.find(selection, { session, projection: { _id: 1 } }).toArray();
    if (!selected.length) return 0;
    const ids = selected.map(row => row._id);
    const result = await collection.deleteMany({ ...selection, _id: { $in: ids } }, { session });
    if (!result.acknowledged || result.deletedCount !== ids.length) {
      throw new Error('Live session retention could not confirm every parent deletion');
    }
    const checkpoints = await db.collection('gateway_live_checkpoints')
      .deleteMany({ session_id: { $in: ids } }, { session });
    if (!checkpoints.acknowledged) throw new Error('Live checkpoint retention write was not acknowledged');
    return result.deletedCount;
  }, {
    readConcern: { level: 'snapshot' },
    readPreference: 'primary',
    writeConcern: WRITE_OPTIONS.writeConcern,
    timeoutMS: 15_000,
  }));
}

// match: only these records may ever be deleted. field: the age timestamp.
const RULES = [
  { name: 'gateway_requests', field: 'updated_at', match: { state: { $in: TERMINAL } }, guard: protectRequestsWithOpenAttempts },
  { name: 'gateway_provider_attempts', field: 'updated_at', match: { state: { $in: TERMINAL } }, guard: keepAttemptsWithoutUsageEvent },
  { name: 'gateway_live_sessions', stringId: true, field: 'updated_at', match: { state: { $in: TERMINAL } }, deletePage: deleteLiveSessionPage },
  { name: 'gateway_usage_events', stringId: true, field: 'occurred_at', match: { status: { $in: TERMINAL } } },
  { name: 'installations', field: 'revoked_at', match: { state: 'revoked' } },
  { name: 'audit_log', field: 'created_at', match: {} },
];

const TOKEN_MAX_LENGTH = 4096;
const invalidToken = () => new TypeError('Invalid retention continuation token');
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function hasFields(value, fields) {
  return isRecord(value) && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

function readPositions(token, scope) {
  if (token === 'start') return {};
  if (typeof token !== 'string' || token.length > TOKEN_MAX_LENGTH || !/^[A-Za-z0-9_-]+$/.test(token)) throw invalidToken();
  let decoded;
  try {
    const bytes = Buffer.from(token, 'base64url');
    if (bytes.toString('base64url') !== token) throw invalidToken();
    decoded = JSON.parse(bytes.toString('utf8'));
  } catch { throw invalidToken(); }
  if (!hasFields(decoded, ['version', 'mode', 'database', 'positions']) || decoded.version !== 1 ||
      decoded.mode !== scope.mode || decoded.database !== scope.database ||
      !hasFields(decoded.positions, RULES.map(rule => rule.name))) throw invalidToken();
  return decoded.positions;
}

function resumeCursor(position, rule, cutoff) {
  if (position === undefined || position === null) return undefined;
  if (!hasFields(position, ['at', 'id']) || typeof position.at !== 'string' || typeof position.id !== 'string') throw invalidToken();
  const at = new Date(position.at);
  if (!Number.isFinite(at.getTime()) || at.toISOString() !== position.at || at >= cutoff) throw invalidToken();
  if (rule.stringId ? (!position.id || position.id.length > 256) : !/^[0-9a-f]{24}$/.test(position.id)) throw invalidToken();
  return { [rule.field]: at, _id: rule.stringId ? position.id : new ObjectId(position.id) };
}

function saveCursor(row, rule) {
  const at = row[rule.field];
  const id = row._id;
  if (!(at instanceof Date) || !Number.isFinite(at.getTime()) ||
      (rule.stringId ? (typeof id !== 'string' || !id || id.length > 256) : !(id instanceof ObjectId))) {
    throw new TypeError('Unexpected retention cursor in stored row');
  }
  return { at: at.toISOString(), id: rule.stringId ? id : id.toHexString() };
}

const emptyReport = exhausted => ({ scanned: 0, eligible: 0, protected: 0, deleted: 0, exhausted });

async function purgeCollection(db, rule, { apply, pageSize, maxPages, cutoff, resumeEnabled, cursor }) {
  const collection = db.collection(rule.name);
  const aged = { ...rule.match, [rule.field]: { $lt: cutoff } };
  const projection = { _id: 1, [rule.field]: 1, request_id: 1, attempt_id: 1 };
  const report = emptyReport(false);
  let position = null;

  for (let page = 0; page < maxPages; page++) {
    // The age bound and the cursor both use the same field, so combine them with $and.
    const after = cursor && { $or: [
      { [rule.field]: { $gt: cursor[rule.field] } },
      { [rule.field]: cursor[rule.field], _id: { $gt: cursor._id } },
    ] };
    const query = cursor ? { ...rule.match, $and: [{ [rule.field]: aged[rule.field] }, after] } : aged;
    const rows = await collection.find(query, { ...READ_OPTIONS, projection })
      .sort({ [rule.field]: 1, _id: 1 }).limit(pageSize).toArray();
    if (rows.length === 0) { report.exhausted = true; break; }

    cursor = rows[rows.length - 1];
    if (resumeEnabled) position = saveCursor(cursor, rule);
    const allowed = rule.guard ? await rule.guard(db, rows) : rows;
    report.scanned += rows.length;
    report.eligible += allowed.length;
    report.protected += rows.length - allowed.length;
    if (apply && allowed.length > 0) {
      // The match and age filters apply again, so a record that changed since the read survives.
      const selection = { _id: { $in: allowed.map(row => row._id) }, ...aged };
      if (rule.deletePage) {
        report.deleted += await rule.deletePage(db, collection, selection);
      } else {
        const result = await collection.deleteMany(selection, WRITE_OPTIONS);
        if (!result.acknowledged) throw new Error('Retention purge write was not acknowledged');
        report.deleted += result.deletedCount;
      }
    }
    if (rows.length < pageSize) { report.exhausted = true; break; }
  }
  return { report, position: report.exhausted ? null : position };
}

/**
 * Delete expired, terminal gateway records in bounded pages. Dry run is the
 * default and only counts. Safe to rerun. Without resume, reports are counts only.
 * Opt in with resume: 'start', then pass the returned resumeToken for the next
 * bounded chunk. A new sweep always starts from the earliest records again.
 * Not scheduled anywhere by default.
 */
export async function purgeExpiredGatewayRecords(db, {
  apply = false, now = new Date(), pageSize = 500, maxPages = 10, retentionDays = {}, resume,
} = {}) {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE ||
      !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES) {
    throw new TypeError('pageSize and maxPages must be bounded positive integers');
  }
  const mode = apply ? 'apply' : 'dry-run';
  const scope = { mode, database: db.databaseName };
  const resumeEnabled = resume !== undefined;
  if (resumeEnabled && (typeof scope.database !== 'string' || !scope.database)) throw invalidToken();
  const positions = resumeEnabled ? readPositions(resume, scope) : {};
  const plans = RULES.map(rule => {
    const days = retentionDays[rule.name] ?? RETENTION_DAYS[rule.name];
    if (!Number.isFinite(days) || days < RETENTION_DAYS[rule.name]) {
      throw new TypeError('retention days cannot be shorter than the default');
    }
    const cutoff = new Date(now.getTime() - days * DAY_MS);
    const position = positions[rule.name];
    return { rule, cutoff, exhausted: position === null, cursor: resumeCursor(position, rule, cutoff) };
  });
  const collections = {};
  const next = {};
  for (const { rule, cutoff, exhausted, cursor } of plans) {
    const outcome = exhausted ? { report: emptyReport(true), position: null }
      : await purgeCollection(db, rule, { apply, pageSize, maxPages, cutoff, resumeEnabled, cursor });
    collections[rule.name] = outcome.report;
    next[rule.name] = outcome.position;
  }
  const summary = { status: 'ready', mode, collections };
  if (resumeEnabled) {
    summary.resumeToken = Object.values(next).every(position => position === null) ? null
      : Buffer.from(JSON.stringify({ version: 1, ...scope, positions: next })).toString('base64url');
  }
  return summary;
}
