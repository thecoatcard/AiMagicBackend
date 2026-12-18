import { ObjectId } from 'mongodb';
import { uploadGridFSPart } from './gridfs.js';
import { getDb } from './client.js';

const RECEIPTS = 'ticket_attachment_receipts';
const FILES = 'tools_files.files';
const CHUNKS = 'tools_files.chunks';
const WRITE = { writeConcern: { w: 'majority' }, timeoutMS: 5000 };
const READ = { readPreference: 'primary', readConcern: { level: 'majority' }, timeoutMS: 5000 };
const TX = { writeConcern: { w: 'majority' }, readConcern: { level: 'snapshot' }, readPreference: 'primary', timeoutMS: 15000 };
const UPLOAD_MS = 60_000;
const STAGE_MS = 15 * 60_000;
const REVIEW_MS = 30 * 86_400_000;

function checkedId(value) {
  if (value instanceof ObjectId) return value;
  if (typeof value !== 'string' || !/^[a-f0-9]{24}$/i.test(value)) throw new TypeError('Invalid ticket attachment identifier');
  return new ObjectId(value);
}

export async function ensureTicketAttachmentIndexes() {
  const db = await getDb();
  return db.collection(RECEIPTS).createIndexes([
    { key: { state: 1, sweep_at: 1, _id: 1 } },
    { key: { ticket_id: 1, state: 1 } },
    { key: { expires_at: 1 }, expireAfterSeconds: 0 },
  ], { maxTimeMS: 5000 });
}

export async function stageTicketUpload(bucket, part, { ticketId, uploader, type, contentType }) {
  const receipts = (await getDb()).collection(RECEIPTS);
  const id = new ObjectId();
  const ticket = checkedId(ticketId);
  const write = await receipts.insertOne({
    _id: id, ticket_id: ticket, uploader, type, state: 'uploading', sweep_at: new Date(Date.now() + STAGE_MS),
  }, WRITE);
  if (!write.acknowledged) throw new Error('Ticket attachment reservation was not acknowledged');
  // Uploads that fail retain their staging row until the safety window has elapsed.
  await uploadGridFSPart(bucket, part, {
    id, timeoutMS: UPLOAD_MS, writeConcern: { w: 'majority' }, contentType,
    metadata: { type, user: uploader, ticketId: ticket.toHexString(), ticketAttachment: true },
  }, { signal: AbortSignal.timeout(UPLOAD_MS), keepOnFailure: true });
  const ready = await receipts.updateOne({
    _id: id, state: 'uploading', sweep_at: { $gt: new Date() },
  }, { $set: { state: 'ready' } }, WRITE);
  if (!ready.acknowledged || ready.matchedCount !== 1) throw new Error('Ticket attachment readiness not confirmed');
  return id.toHexString();
}

export async function discardTicketUpload(fileId, ticketId) {
  if (!fileId) return;
  const receipts = (await getDb()).collection(RECEIPTS);
  await receipts.updateOne({
    _id: checkedId(fileId), ticket_id: checkedId(ticketId), state: 'ready',
  }, { $set: { state: 'cleanup_pending', sweep_at: new Date() } }, WRITE);
}

/** Must run inside the same transaction as the ticket or message that references this file. */
export async function adoptTicketUpload(db, session, { fileId, ticketId, uploader, type }) {
  const id = checkedId(fileId);
  const result = await db.collection(RECEIPTS).updateOne({
    _id: id, ticket_id: checkedId(ticketId), uploader, type, state: 'ready', sweep_at: { $gt: new Date() },
  }, { $set: { state: 'linked' }, $unset: { sweep_at: '' } }, { session });
  if (!result.acknowledged || result.matchedCount !== 1) throw new Error('Ticket attachment ownership was not confirmed');
}

export async function queueTicketAttachmentCleanup(db, session, ticket) {
  const receipts = db.collection(RECEIPTS);
  const queued = await receipts.updateMany({ ticket_id: ticket._id, state: 'linked' },
    { $set: { state: 'cleanup_pending', sweep_at: new Date() } }, { session });
  if (!queued.acknowledged) throw new Error('Ticket attachment cleanup could not be queued');

  const refs = new Map();
  for (const item of [ticket, ...(ticket.messages ?? [])]) {
    if (!item.screenshot_id || !ObjectId.isValid(item.screenshot_id)) continue;
    const id = checkedId(item.screenshot_id);
    refs.set(id.toHexString(), id);
  }
  const ids = [...refs.values()];
  for (let i = 0; i < ids.length; i += 128) {
    const page = ids.slice(i, i + 128);
    const legacy = await receipts.bulkWrite(page.map(id => ({ updateOne: {
      filter: { _id: id }, update: { $setOnInsert: {
        ticket_id: ticket._id, ticket_owner: ticket.user_email, legacy: true,
        state: 'cleanup_pending', sweep_at: new Date(),
      } }, upsert: true,
    } })), { session });
    if (!legacy.isOk()) throw new Error('Legacy ticket attachment cleanup could not be queued');
  }
}

function fileMatches(receipt, file) {
  if (!file) return !receipt.legacy;
  const ctx = file.metadata ?? {};
  const ticketId = receipt.ticket_id.toHexString();
  if (!receipt.legacy) return ctx.ticketAttachment === true && ctx.type === receipt.type &&
    ctx.user === receipt.uploader && ctx.ticketId === ticketId;
  return (ctx.type === 'chat_image' && ctx.ticketId === ticketId) ||
    (ctx.type === 'ticket_screenshot' && ctx.user === receipt.ticket_owner &&
      (!ctx.ticketId || ctx.ticketId === ticketId));
}

export async function sweepTicketAttachments({ now = new Date() } = {}) {
  const db = await getDb();
  const receipts = db.collection(RECEIPTS);
  const eligible = { state: { $in: ['uploading', 'ready', 'cleanup_pending'] }, sweep_at: { $lte: now } };
  const candidateIds = await receipts.find(eligible, { ...READ, projection: { _id: 1 } })
    .sort({ sweep_at: 1, _id: 1 }).limit(20).toArray();
  const report = { removed: 0, needsReview: 0, retry: 0 };
  for (const { _id } of candidateIds) {
    try {
      const outcome = await db.client.withSession(session => session.withTransaction(async () => {
        const scope = { _id, ...eligible };
        const record = await receipts.findOne(scope, { session });
        if (!record) return null;
        const file = await db.collection(FILES).findOne({ _id }, { session, projection: { metadata: 1 } });
        const repr = [_id, _id.toHexString()];
        // Verify no current reference across both formats before touching a shared bucket.
        const linked = await db.collection('tickets').findOne({
          $or: [{ screenshot_id: { $in: repr } }, { 'messages.screenshot_id': { $in: repr } }],
        }, { session, projection: { _id: 1 } }) ?? await db.collection('ticket_messages').findOne({
          screenshot_id: { $in: repr },
        }, { session, projection: { _id: 1 } });
        const safe = !linked && fileMatches(record, file);
        const settlement = await receipts.updateOne(scope, { $set: {
          state: safe ? 'purged' : 'review', ...(safe && { expires_at: new Date(now.getTime() + REVIEW_MS) }),
        }, $unset: { sweep_at: '', ...(safe && { uploader: '', ticket_owner: '' }) } }, { session });
        if (!settlement.acknowledged || settlement.matchedCount !== 1) throw new Error('Ticket attachment cleanup claim unconfirmed');
        if (!safe) return 'needsReview';
        const removed = await db.collection(FILES).deleteOne({ _id }, { session });
        const chunks = await db.collection(CHUNKS).deleteMany({ files_id: _id }, { session });
        if (!removed.acknowledged || !chunks.acknowledged) throw new Error('Ticket attachment removal unconfirmed');
        return 'removed';
      }, TX));
      if (outcome) report[outcome]++;
    } catch {
      report.retry++;
      // Preserve the ownership record and move temporarily unavailable rows behind other work.
      await receipts.updateOne({ _id, ...eligible }, { $set: { sweep_at: new Date(now.getTime() + 60_000) } }, WRITE).catch(() => {});
    }
  }
  return report;
}

export function startTicketAttachmentCleanup({ run = sweepTicketAttachments, log = console } = {}) {
  let active;
  const tick = () => {
    if (active) return;
    active = Promise.resolve().then(run)
      .then(report => { if (report.retry || report.needsReview) log.warn({ report }, 'Ticket attachment cleanup needs follow-up'); })
      .catch(() => log.warn('Ticket attachment cleanup temporarily unavailable'))
      .finally(() => { active = null; });
  };
  tick();
  const timer = setInterval(tick, 60_000);
  timer.unref?.();
  return async () => { clearInterval(timer); await active; };
}
