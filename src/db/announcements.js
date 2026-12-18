import { ObjectId } from 'mongodb';
import { getDb } from './client.js';

/**
 * Create a new announcement.
 */
export async function createAnnouncement({ title, content, target_audience, created_by }) {
  const db = await getDb();
  const now = new Date();
  const announcement = {
    title,
    content,
    target_audience, // 'all' or 'premium'
    created_by,
    created_at: now,
    campaign: { state: 'queued', after_id: null, next_run_at: now, updated_at: now },
  };
  const result = await db.collection('announcements').insertOne(announcement, { writeConcern: { w: 'majority' }, timeoutMS: 5000 });
  if (!result.acknowledged) throw new Error('Announcement campaign was not confirmed');
  return publicAnnouncement({ ...announcement, _id: result.insertedId }, true);
}

const sort = { created_at: -1, _id: -1 };
const cursorPattern = '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z\\.[a-f0-9]{24}$';
export const announcementPageQuery = {
  type: 'object',
  properties: {
    limit: { type: 'integer', minimum: 1, maximum: 100 },
    cursor: { type: 'string', pattern: cursorPattern }
  },
};
const cursorRegex = new RegExp(cursorPattern);

export function parseAnnouncementCursor(value) {
  if (value === undefined) return null;
  if (!cursorRegex.test(value)) return null;
  const timestamp = value.slice(0, 24);
  const created_at = new Date(timestamp);
  if (!Number.isFinite(created_at.getTime()) || created_at.toISOString() !== timestamp) return null;
  return { created_at, _id: new ObjectId(value.slice(25)) };
}

function publicAnnouncement({ campaign, ...item }, includeDelivery = false) {
  return includeDelivery && campaign ? { ...item, delivery_status: campaign.state } : item;
}

async function listPage(filter, { limit = 100, after = null, includeDelivery = false } = {}) {
  const db = await getDb();
  if (after) {
    filter.$or = [
      { created_at: { $lt: after.created_at } },
      { created_at: after.created_at, _id: { $lt: after._id } },
    ];
  }
  const docs = await db.collection('announcements')
    .find(filter, { maxTimeMS: 3000 })
    .sort(sort)
    .limit(limit + 1)
    .toArray();
  const items = docs.slice(0, limit);
  const last = items.at(-1);
  return {
    items: items.map(item => publicAnnouncement(item, includeDelivery)),
    nextCursor: docs.length > limit ? `${last.created_at.toISOString()}.${last._id.toHexString()}` : null,
  };
}

export function listAnnouncementsForUser(plan, options) {
  return listPage({ target_audience: plan === 'premium' ? { $in: ['all', 'premium'] } : 'all' }, options);
}

export function listAllAnnouncements(options) {
  return listPage({}, { ...options, includeDelivery: true });
}

/**
 * Delete an announcement.
 */
export async function deleteAnnouncement(id) {
  const db = await getDb();
  const _id = new ObjectId(id);
  const collection = db.collection('announcements');
  const result = await collection.deleteOne({ _id, 'campaign.state': { $ne: 'running' } });
  if (result.deletedCount > 0) return true;
  if (await collection.findOne({ _id, 'campaign.state': 'running' }, { projection: { _id: 1 }, timeoutMS: 5000 })) {
    throw Object.assign(new Error('Announcement delivery is in progress'), { code: 'CAMPAIGN_IN_PROGRESS' });
  }
  return false;
}
