import { getDb } from './client.js';
import { createHash, randomUUID } from 'node:crypto';

const MAJORITY = { writeConcern: { w: 'majority' }, timeoutMS: 5000 };
const CURRENT_READ = { readPreference: 'primary', readConcern: { level: 'majority' }, timeoutMS: 5000 };
const LEASE_MS = 60_000;
const RECIPIENTS = 'announcement_delivery_receipts';

export async function claimAnnouncementCampaign(now) {
  return (await getDb()).collection('announcements').findOneAndUpdate({
    'campaign.state': { $in: ['queued', 'running'] }, 'campaign.next_run_at': { $lte: now },
  }, { $set: {
    'campaign.state': 'running', 'campaign.lease_token': randomUUID(),
    'campaign.next_run_at': new Date(now.getTime() + LEASE_MS),
  } }, { ...MAJORITY, sort: { 'campaign.next_run_at': 1, _id: 1 }, returnDocument: 'after' });
}

function ownedCampaign(campaign, now) {
  return { _id: campaign._id, 'campaign.state': 'running', 'campaign.lease_token': campaign.campaign.lease_token,
    'campaign.next_run_at': { $gt: now } };
}

export async function isAnnouncementCampaignOwner(campaign, now) {
  return Boolean(await (await getDb()).collection('announcements').findOne(ownedCampaign(campaign, now), {
    ...CURRENT_READ, projection: { _id: 1 },
  }));
}

export async function readAnnouncementCampaignRecipients(campaign, limit) {
  const filter = { $or: [{ created_at: { $lte: campaign.created_at } }, { created_at: null }] };
  if (campaign.target_audience === 'premium') filter.plan = 'premium';
  if (campaign.campaign.after_id) filter._id = { $gt: campaign.campaign.after_id };
  return (await getDb()).collection('users').find(filter, {
    ...CURRENT_READ, projection: { _id: 1, email: 1 },
  }).sort({ _id: 1 }).limit(limit).toArray();
}

export async function claimAnnouncementRecipient(campaign, recipient, now) {
  const campaignId = campaign._id;
  const recipientId = createHash('sha256').update(JSON.stringify([String(campaignId), String(recipient._id)])).digest('hex');
  const receipt = {
    _id: recipientId, campaign_id: campaignId, claim_token: campaign.campaign.lease_token, phase: 'sending', created_at: now,
  };
  try {
    const result = await (await getDb()).collection(RECIPIENTS).insertOne(receipt, MAJORITY);
    if (!result.acknowledged) throw new Error('Announcement delivery claim not confirmed');
    return receipt;
  } catch (error) {
    if (error?.code === 11000) return null;
    throw error;
  }
}

// Only call on a path that never invoked the broker. An unacknowledged
// delete is safe: the remaining receipt will conservatively suppress replay.
export async function discardUnsentAnnouncementRecipient(receipt) {
  await (await getDb()).collection(RECIPIENTS).deleteOne(
    { _id: receipt._id, claim_token: receipt.claim_token, phase: 'sending' }, MAJORITY,
  );
}

export async function finishAnnouncementRecipient(receipt, phase, now) {
  const write = await (await getDb()).collection(RECIPIENTS).updateOne(
    { _id: receipt._id, claim_token: receipt.claim_token, phase: 'sending' },
    { $set: { phase, finished_at: now } }, MAJORITY,
  );
  if (!write.acknowledged) throw new Error('Announcement delivery result not confirmed');
}

export async function advanceAnnouncementCampaign(campaign, afterId, done, now) {
  const set = {
    'campaign.after_id': afterId, 'campaign.state': done ? 'complete' : 'queued',
    'campaign.next_run_at': now, 'campaign.updated_at': now,
    ...(done && { 'campaign.completed_at': now }),
  };
  const result = await (await getDb()).collection('announcements').updateOne(ownedCampaign(campaign, now),
    { $set: set, $unset: { 'campaign.lease_token': '' } }, MAJORITY);
  if (!result.acknowledged) throw new Error('Announcement campaign progress not confirmed');
  return result.matchedCount === 1;
}

export async function getAnnouncementDeliveryCounts(campaignId) {
  const rows = await (await getDb()).collection(RECIPIENTS).aggregate([
    { $match: { campaign_id: campaignId } }, { $group: { _id: '$phase', count: { $sum: 1 } } },
  ], { timeoutMS: 5000 }).toArray();
  const counts = (phase) => rows.find(row => row._id === phase)?.count ?? 0;
  return { accepted: counts('accepted'), rejected: counts('rejected'), unconfirmed: counts('unconfirmed') + counts('sending') };
}
