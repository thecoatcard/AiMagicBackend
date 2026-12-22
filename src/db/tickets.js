import { randomUUID } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { getDb } from './client.js';
import { TICKET_STATUSES } from './ticketStatuses.js';

/**
 * Create compound indexes for fast ticket lookups.
 */
export async function ensureTicketIndexes() {
  const db = await getDb();
  const col = db.collection('tickets');
  await Promise.all([
    col.createIndex({ user_email: 1 }),
    col.createIndex({ status: 1 }),
    col.createIndex({ created_at: -1 }),
  ]);
}

/**
 * Create a text index on subject + description for full-text search.
 * Call once on startup alongside ensureTicketIndexes.
 */
export async function ensureTicketTextIndex() {
  const db = await getDb();
  await db.collection('tickets').createIndex(
    { subject: 'text', description: 'text' },
    { name: 'ticket_text_search' }
  );
}

/**
 * Insert a new ticket. Returns the serialized ticket document.
 */
export async function createTicket({ userEmail, subject, description, priority = 'medium', screenshotId = null }) {
  const db = await getDb();
  const now = new Date();
  
  // First message in the chat
  const firstMessage = {
    role: 'user',
    text: description,
    screenshot_id: screenshotId ? new ObjectId(screenshotId) : null,
    created_at: now
  };

  const result = await db.collection('tickets').insertOne({
    user_email: userEmail,
    subject,
    status: 'open',
    priority,
    messages: [firstMessage],
    created_at: now,
    updated_at: now,
  });
  return getTicketById(result.insertedId.toString());
}

/**
 * Create a direct chat initiated by an admin.
 */
export async function createDirectChat({ userEmail, text }) {
  const db = await getDb();
  const now = new Date();
  
  const firstMessage = {
    role: 'owner',
    text: text,
    screenshot_id: null,
    created_at: now
  };

  const result = await db.collection('tickets').insertOne({
    user_email: userEmail,
    subject: 'Direct Support Chat',
    status: 'open',
    priority: 'medium',
    messages: [firstMessage],
    created_at: now,
    updated_at: now,
  });
  return getTicketById(result.insertedId.toString());
}

/**
 * Fetch a single ticket by its ObjectId string.
 * Returns null if not found or id is malformed.
 */
export async function getTicketById(id) {
  const db = await getDb();
  try {
    const doc = await db.collection('tickets').findOne({ _id: new ObjectId(id) });
    return serialize(doc);
  } catch {
    return null; // invalid ObjectId format
  }
}

/**
 * List tickets with optional filters, text search, date range, and pagination.
 *
 * @param {{ userEmail?, status?, priority?, search?, from?, to?, limit?, skip?, includeStatusCounts? }} opts
 */
export async function listTickets({ userEmail, status, priority, search, from, to, limit = 50, skip = 0, includeStatusCounts = false } = {}) {
  if (includeStatusCounts && !userEmail) throw new TypeError('Account scope required for ticket status counts');
  const db = await getDb();
  const filter = {};
  if (userEmail) filter.user_email = userEmail;
  if (status)    filter.status     = status;
  if (priority)  filter.priority   = priority;
  if (search)    filter.$text      = { $search: search };
  if (from || to) {
    filter.created_at = {};
    if (from) filter.created_at.$gte = new Date(from);
    if (to)   filter.created_at.$lte = new Date(to);
  }

  const col = db.collection('tickets');
  const [docs, counts] = await Promise.all([
    col.find(filter).sort({ created_at: -1 }).skip(skip).limit(limit).toArray(),
    includeStatusCounts ? countTicketStatuses(col, filter) : col.countDocuments(filter),
  ]);
  return { tickets: docs.map(serialize), ...(includeStatusCounts ? counts : { total: counts }) };
}

async function countTicketStatuses(collection, filter) {
  const rows = await collection.aggregate([
    { $match: filter },
    { $group: { _id: { $cond: [{ $in: ['$status', TICKET_STATUSES] }, '$status', 'unknown'] }, count: { $sum: 1 } } },
  ], { maxTimeMS: 3000 }).toArray();
  const by_status = Object.fromEntries([...TICKET_STATUSES, 'unknown'].map(status => [status, 0]));
  let total = 0;
  for (const { _id, count } of rows) {
    by_status[_id] = count;
    total += count;
  }
  return { total, by_status };
}

/**
 * Update a ticket status or priority.
 */
export async function updateTicket(id, changes = {}) {
  if (!ObjectId.isValid(id)) return null;
  const db = await getDb();
  const doc = await db.collection('tickets').findOneAndUpdate(
    { _id: new ObjectId(id) },
    { $set: ticketUpdateFields(changes) },
    { returnDocument: 'after' },
  );
  return serialize(doc);
}

function ticketUpdateFields({ status, priority, admin_notes }) {
  const set = { updated_at: new Date() };
  if (status !== undefined) set.status = status;
  if (priority !== undefined) set.priority = priority;
  if (admin_notes !== undefined) {
    set.admin_notes = admin_notes;
    // Legacy writers must invalidate the version a current editor opened.
    set.admin_notes_version = randomUUID();
  }
  return set;
}

export async function updateTicketWithNotesVersion(id, changes, expectedVersion) {
  if (!ObjectId.isValid(id)) return { status: 'missing' };
  const db = await getDb();
  const collection = db.collection('tickets');
  const _id = new ObjectId(id);
  const doc = await collection.findOneAndUpdate(
    { _id, admin_notes_version: expectedVersion },
    { $set: ticketUpdateFields(changes) },
    { returnDocument: 'after' },
  );
  if (doc) return { status: 'saved', ticket: serialize(doc) };
  const existing = await collection.findOne({ _id }, { projection: { _id: 1 } });
  return { status: existing ? 'conflict' : 'missing' };
}

/**
 * Append a new message to a ticket (chat).
 */
export async function appendMessage(id, { role, text, screenshotId = null }) {
  const db = await getDb();
  const now = new Date();
  const message = {
    role,
    text,
    screenshot_id: screenshotId ? new ObjectId(screenshotId) : null,
    created_at: now
  };

  try {
    const doc = await db.collection('tickets').findOneAndUpdate(
      { _id: new ObjectId(id) },
      { 
        $push: { messages: message },
        $set: { updated_at: now }
      },
      { returnDocument: 'after' }
    );
    return serialize(doc);
  } catch {
    return null;
  }
}

/**
 * Delete a ticket by id. Returns true if deleted.
 */
export async function deleteTicket(id) {
  const db = await getDb();
  try {
    const result = await db.collection('tickets').deleteOne({ _id: new ObjectId(id) });
    return result.deletedCount > 0;
  } catch {
    return false;
  }
}

/**
 * Aggregate ticket statistics broken down by status and priority.
 */
export async function getTicketStats() {
  const db = await getDb();
  const col = db.collection('tickets');
  const [total, byStatus, byPriority] = await Promise.all([
    col.countDocuments(),
    col.aggregate([{ $group: { _id: '$status',   count: { $sum: 1 } } }]).toArray(),
    col.aggregate([{ $group: { _id: '$priority', count: { $sum: 1 } } }]).toArray(),
  ]);
  return {
    total,
    by_status:   Object.fromEntries(byStatus.map(r   => [r._id, r.count])),
    by_priority: Object.fromEntries(byPriority.map(r => [r._id, r.count])),
  };
}

/**
 * Bulk close (or resolve) a list of tickets by id.
 * @param {string[]} ids    - array of ticket ObjectId strings
 * @param {string}   status - 'resolved' | 'closed'
 * @returns {{ matched: number, modified: number }}
 */
export async function bulkCloseTickets(ids, status) {
  const db = await getDb();
  const objectIds = ids
    .map(id => { try { return new ObjectId(id); } catch { return null; } })
    .filter(Boolean);

  const result = await db.collection('tickets').updateMany(
    { _id: { $in: objectIds } },
    { $set: { status, updated_at: new Date() } }
  );
  return { matched: result.matchedCount, modified: result.modifiedCount };
}

// ─── helpers ────────────────────────────────────────────────────────────────

function serialize(doc) {
  if (!doc) return null;
  return {
    id:             doc._id.toString(),
    user_email:     doc.user_email,
    subject:        doc.subject,
    priority:       doc.priority,
    status:         doc.status,
    screenshot_id:  doc.screenshot_id ? doc.screenshot_id.toString() : null,
    messages:       (doc.messages || []).map(m => ({
      role:          m.role,
      text:          m.text,
      screenshot_id: m.screenshot_id ? m.screenshot_id.toString() : null,
      created_at:    m.created_at,
    })),
    admin_notes:    doc.admin_notes ?? null,
    admin_notes_version: doc.admin_notes_version ?? null,
    created_at:     doc.created_at,
    updated_at:     doc.updated_at,
  };
}
