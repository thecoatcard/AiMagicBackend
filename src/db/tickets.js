import { randomUUID } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { getDb } from './client.js';
import { TICKET_STATUSES } from './ticketStatuses.js';
import { adoptTicketUpload, queueTicketAttachmentCleanup } from './ticketAttachments.js';

const MESSAGES = 'ticket_messages';
const TX = { readConcern: { level: 'snapshot' }, readPreference: 'primary', writeConcern: { w: 'majority' }, timeoutMS: 15_000 };
const TICKET_FIELDS = { _id: 1, user_email: 1, subject: 1, priority: 1, status: 1, screenshot_id: 1,
  admin_notes: 1, admin_notes_version: 1, created_at: 1, updated_at: 1 };
const INLINE_COUNT = { $size: { $ifNull: ['$messages', []] } };
const TOTAL_COUNT = { $ifNull: ['$message_count', INLINE_COUNT] };

async function addPagedMessages(db, doc, { offset = 0, limit } = {}) {
  if (!doc) return null;
  const inline = doc.messages ?? [];
  const legacyCount = doc.inline_count ?? inline.length;
  const total = doc.message_count ?? legacyCount;
  if (!Number.isSafeInteger(legacyCount) || !Number.isSafeInteger(total) || legacyCount < 0 || total < legacyCount ||
      (doc.inline_count_at_split !== undefined && doc.inline_count_at_split !== legacyCount)) {
    throw new Error('Ticket storage changed on an incompatible writer');
  }
  const end = Math.min(total, limit === undefined ? total : offset + limit);
  const externalStart = Math.max(legacyCount, offset);
  const external = end > externalStart ? await db.collection(MESSAGES).find({
    ticket_id: doc._id, sequence: { $gte: externalStart, $lt: end },
  }, { projection: { _id: 0, sequence: 1, role: 1, text: 1, screenshot_id: 1, created_at: 1 } })
    .sort({ sequence: 1 }).limit(end - externalStart).toArray() : [];
  if (external.length !== Math.max(0, end - externalStart) ||
      external.some((row, index) => row.sequence !== externalStart + index)) {
    throw new Error('Ticket message page could not be confirmed');
  }
  return serialize({ ...doc, messages: [...inline, ...external], message_count: total,
    ...(limit !== undefined && { message_offset: offset, next_message_offset: end < total ? end : null }),
  });
}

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
    col.createIndex({ screenshot_id: 1 }, { sparse: true }),
    col.createIndex({ 'messages.screenshot_id': 1 }, { sparse: true }),
    db.collection(MESSAGES).createIndex({ screenshot_id: 1 }, { sparse: true }),
    db.collection(MESSAGES).createIndex({ ticket_id: 1, sequence: 1 }, { unique: true }),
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
export async function createTicket({ userEmail, subject, description, priority = 'medium', screenshotId = null, ticketId }) {
  const db = await getDb();
  const now = new Date();
  
  // First message in the chat
  const firstMessage = {
    role: 'user',
    text: description,
    screenshot_id: screenshotId ? new ObjectId(screenshotId) : null,
    created_at: now
  };

  const document = {
    user_email: userEmail,
    subject,
    status: 'open',
    priority,
    messages: [firstMessage],
    created_at: now,
    updated_at: now,
  };
  if (screenshotId) {
    const _id = new ObjectId(ticketId);
    return db.client.withSession(session => session.withTransaction(async () => {
      await adoptTicketUpload(db, session, { fileId: screenshotId, ticketId: _id, uploader: userEmail, type: 'ticket_screenshot' });
      const result = await db.collection('tickets').insertOne({ ...document, _id }, { session });
      if (!result.acknowledged) throw new Error('Ticket creation not acknowledged');
      return serialize({ ...document, _id });
    }, TX));
  }
  const result = await db.collection('tickets').insertOne(document);
  return serialize({ ...document, _id: result.insertedId });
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

  const document = {
    user_email: userEmail,
    subject: 'Direct Support Chat',
    status: 'open',
    priority: 'medium',
    messages: [firstMessage],
    created_at: now,
    updated_at: now,
  };
  const result = await db.collection('tickets').insertOne(document);
  return serialize({ ...document, _id: result.insertedId });
}

/**
 * Fetch a single ticket by its ObjectId string.
 * Returns null if not found or id is malformed.
 */
export async function getTicketById(id, { offset = 0, limit, summary = false } = {}) {
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/i.test(id)) return null;
  try {
    const db = await getDb();
    const tickets = db.collection('tickets');
    const match = { _id: new ObjectId(id) };
    if (summary) return serialize(await tickets.findOne(match, { projection: TICKET_FIELDS }));
    if (limit === undefined) return await addPagedMessages(db, await tickets.findOne(match));
    if (!(Number.isSafeInteger(offset) && offset >= 0 && offset <= 2_000_000_000 &&
      Number.isSafeInteger(limit) && limit >= 1 && limit <= 100)) throw new Error('Invalid ticket message page');
    const [doc] = await tickets.aggregate([
      { $match: match },
      { $project: { ...TICKET_FIELDS, inline_count: INLINE_COUNT, message_count: TOTAL_COUNT, inline_count_at_split: 1,
        messages: { $slice: [{ $ifNull: ['$messages', []] }, offset, limit] } } },
    ]).toArray();
    return await addPagedMessages(db, doc, { offset, limit });
  } catch (cause) {
    throw Object.assign(new Error('Ticket data is temporarily unavailable. Please try again shortly.', { cause }), {
      statusCode: 503,
      code: 'TICKET_LOOKUP_UNAVAILABLE',
    });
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
    col.aggregate([
      { $match: filter },
      { $sort: { created_at: -1, _id: -1 } },
      { $skip: skip },
      { $limit: limit },
      { $project: { ...TICKET_FIELDS, message_count: TOTAL_COUNT,
        latest: { $ifNull: ['$last_message', { $arrayElemAt: ['$messages', -1] }] } } },
      { $project: { ...TICKET_FIELDS, message_count: 1, messages: { $cond: [
        { $gt: ['$message_count', 0] },
        [{ role: '$latest.role', text: { $substrCP: [{ $ifNull: ['$latest.text', ''] }, 0, 512] },
          screenshot_id: '$latest.screenshot_id', created_at: '$latest.created_at' }],
        [],
      ] } } },
    ]).toArray(),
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
 * Apply a ticket patch and identify its status transition atomically.
 */
export async function updateTicket(id, changes = {}) {
  return applyTicketPatch(id, changes);
}

export async function updateTicketWithNotesVersion(id, changes, expectedVersion) {
  return applyTicketPatch(id, changes, { expectedVersion });
}

async function applyTicketPatch(id, { status, priority, admin_notes }, guard) {
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/i.test(id)) return guard ? { status: 'missing' } : null;
  const set = { updated_at: new Date() };
  if (status !== undefined) set.status = status;
  if (priority !== undefined) set.priority = priority;
  if (admin_notes !== undefined) {
    set.admin_notes = admin_notes;
    set.admin_notes_version = randomUUID();
  }
  try {
    const db = await getDb();
    const collection = db.collection('tickets');
    const _id = new ObjectId(id);
    // The guarded write and status preimage come from the same atomic operation.
    const filter = { _id, ...(guard && { admin_notes_version: guard.expectedVersion }) };
    const previous = await collection.findOneAndUpdate(filter, { $set: set }, { returnDocument: 'before' });
    if (!previous) {
      if (!guard) return null;
      const existing = await collection.findOne({ _id }, { projection: { _id: 1 } });
      return { status: existing ? 'conflict' : 'missing' };
    }
    return {
      ...(guard && { status: 'saved' }),
      ticket: await addPagedMessages(db, { ...previous, ...set }),
      statusChanged: status !== undefined && previous.status !== status,
    };
  } catch (cause) {
    throw Object.assign(new Error('Could not confirm the ticket was updated. Refresh it before retrying.', { cause }), {
      statusCode: 503, code: 'TICKET_UPDATE_UNCONFIRMED',
    });
  }
}

/**
 * Append a new message to a ticket (chat).
 */
export async function appendMessage(id, { role, text, screenshotId = null, uploader }) {
  const db = await getDb();
  const now = new Date();
  const message = {
    role,
    text,
    screenshot_id: screenshotId ? new ObjectId(screenshotId) : null,
    created_at: now
  };

  const ticketId = new ObjectId(id);
  const saved = await db.client.withSession(session => session.withTransaction(async () => {
    const tickets = db.collection('tickets');
    const ticket = await tickets.findOneAndUpdate({ _id: ticketId, $expr: {
      $eq: [{ $ifNull: ['$inline_count_at_split', INLINE_COUNT] }, INLINE_COUNT],
    } }, [{
      $set: {
        message_count: { $add: [TOTAL_COUNT, 1] },
        inline_count_at_split: { $ifNull: ['$inline_count_at_split', INLINE_COUNT] },
        last_message: { $literal: { ...message, text: typeof text === 'string' ? [...text].slice(0, 512).join('') : '' } },
        updated_at: now,
      },
    }], { session, returnDocument: 'after', projection: { _id: 1, message_count: 1 } });
    if (!ticket) {
      if (await tickets.findOne({ _id: ticketId }, { session, projection: { _id: 1 } })) {
        throw new Error('Ticket storage changed on an incompatible writer');
      }
      return false;
    }
    if (screenshotId) await adoptTicketUpload(db, session, { fileId: screenshotId, ticketId, uploader, type: 'chat_image' });
    const inserted = await db.collection(MESSAGES).insertOne({
      ticket_id: ticketId, sequence: ticket.message_count - 1, ...message,
    }, { session });
    if (!inserted.acknowledged) throw new Error('Ticket message not acknowledged');
    return true;
  }, TX));
  if (saved !== true) return null;
  const updated = await getTicketById(id);
  if (!updated) throw new Error('Ticket changed after the reply was saved');
  return updated;
}

/**
 * Delete a ticket by id. Returns true if deleted.
 */
export async function deleteTicket(id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/i.test(id)) return false;
  try {
    const db = await getDb();
    const ticketId = new ObjectId(id);
    return await db.client.withSession(session => session.withTransaction(async () => {
      const ticket = await db.collection('tickets').findOneAndDelete({ _id: ticketId }, {
        session, projection: { _id: 1, user_email: 1, screenshot_id: 1, 'messages.screenshot_id': 1 },
      });
      if (!ticket) return false;
      await queueTicketAttachmentCleanup(db, session, ticket);
      const children = await db.collection(MESSAGES).deleteMany({ ticket_id: ticketId }, { session });
      if (!children.acknowledged) throw new Error('Ticket message deletion not acknowledged');
      return true;
    }, TX));
  } catch (cause) {
    throw Object.assign(new Error('Could not confirm ticket deletion. Refresh before retrying.', { cause }), {
      statusCode: 503, code: 'TICKET_DELETE_UNCONFIRMED',
    });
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
    message_count:  doc.message_count ?? doc.messages?.length ?? 0,
    ...(doc.message_offset !== undefined && { message_offset: doc.message_offset, next_message_offset: doc.next_message_offset }),
    admin_notes:    doc.admin_notes ?? null,
    admin_notes_version: doc.admin_notes_version ?? null,
    created_at:     doc.created_at,
    updated_at:     doc.updated_at,
  };
}
