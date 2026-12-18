import { getDb } from './client.js';

const AUDIT_WARNING_INTERVAL_MS = 60_000;
let lastFailureWarningAt = null;
let unreportedFailures = 0;

function noteAuditWriteFailure() {
  unreportedFailures++;
  const now = Date.now();
  const age = lastFailureWarningAt === null ? Infinity : now - lastFailureWarningAt;
  if (age >= 0 && age < AUDIT_WARNING_INTERVAL_MS) return;
  lastFailureWarningAt = now;
  const count = unreportedFailures;
  unreportedFailures = 0;
  // Never include the event, user identifiers, or raw database error.
  try { console.warn('[audit] Best-effort audit writes were not confirmed', { count }); }
  catch { /* Logging must never fail the original request. */ }
}

/**
 * Ensure indexes for the audit_log collection.
 */
export async function ensureAuditLogIndexes() {
  const db = await getDb();
  const col = db.collection('audit_log');
  await Promise.all([
    col.createIndex({ actor_email: 1 }),
    col.createIndex({ action: 1 }),
    col.createIndex({ target_email: 1 }),
    col.createIndex({ created_at: -1, _id: -1 }),
  ]);
}

/**
 * Write an audit log entry. Fire-and-forget — never throws, never blocks.
 *
 * @param {{ actorEmail: string, action: string, targetEmail?: string, meta?: object }} opts
 */
export function writeAuditLog({ actorEmail, action, targetEmail = null, meta = {} }) {
  getDb()
    .then(db =>
      db.collection('audit_log').insertOne({
        actor_email:  actorEmail,
        action,
        target_email: targetEmail,
        meta,
        created_at:   new Date(),
      })
    )
    .catch(noteAuditWriteFailure); // never block the request path
}

/** Persist a security-critical audit event before reporting success. */
export async function recordAuditLog({ actorEmail, action, targetEmail = null, meta = {} }) {
  const db = await getDb();
  await db.collection('audit_log').insertOne({
    actor_email: actorEmail,
    action,
    target_email: targetEmail,
    meta,
    created_at: new Date(),
  });
}

/**
 * List audit log entries with optional filters and pagination.
 *
 * @param {{ actorEmail?, action?, targetEmail?, from?, to?, limit?, skip? }} opts
 */
export async function listAuditLog({
  actorEmail,
  action,
  targetEmail,
  from,
  to,
  limit = 100,
  skip = 0,
} = {}) {
  const db = await getDb();
  const filter = {};
  if (actorEmail)  filter.actor_email  = actorEmail;
  if (action)      filter.action       = action;
  if (targetEmail) filter.target_email = targetEmail;
  if (from || to) {
    filter.created_at = {};
    if (from) filter.created_at.$gte = new Date(from);
    if (to)   filter.created_at.$lte = new Date(to);
  }

  const col = db.collection('audit_log');
  const [logs, total] = await Promise.all([
    col.find(filter, { projection: { _id: 0 } })
      .sort({ created_at: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .toArray(),
    col.countDocuments(filter),
  ]);
  return { logs, total };
}
