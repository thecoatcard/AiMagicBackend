import { marked } from 'marked';
import { config } from '../config.js';
import { sendEmail } from './email.js';
import * as store from '../db/announcementCampaigns.js';

const PAGE_SIZE = 10;

export async function runAnnouncementCampaignPage({
  persistence = store, now = () => new Date(), deliver = sendEmail, stopping = () => false,
} = {}) {
  if (stopping()) return { status: 'stopped' };
  const campaign = await persistence.claimAnnouncementCampaign(now());
  if (!campaign) return { status: 'idle' };
  if (!['all', 'premium'].includes(campaign.target_audience)) throw new Error('Unknown announcement audience');
  const recipients = await persistence.readAnnouncementCampaignRecipients(campaign, PAGE_SIZE + 1);
  const html = marked.parse(campaign.content);
  let cursor = campaign.campaign.after_id ?? null;
  for (const recipient of recipients.slice(0, PAGE_SIZE)) {
    if (stopping() || !await persistence.isAnnouncementCampaignOwner(campaign, now())) return { status: 'paused' };
    const receipt = await persistence.claimAnnouncementRecipient(campaign, recipient, now());
    if (receipt) {
      let phase;
      if (stopping() || !await persistence.isAnnouncementCampaignOwner(campaign, now())) {
        await persistence.discardUnsentAnnouncementRecipient(receipt).catch(() => {});
        return { status: 'paused' };
      }
      try {
        const result = await deliver(recipient.email, 'broadcast', {
          title: campaign.title, content: html, rawContent: campaign.content,
        });
        phase = result?.success === true ? 'accepted' : 'unconfirmed';
      } catch (error) {
        phase = error?.deliveryOutcome === 'rejected_before_send' ? 'rejected' : 'unconfirmed';
      }
      await persistence.finishAnnouncementRecipient(receipt, phase, now());
    }
    cursor = recipient._id;
  }
  const done = recipients.length <= PAGE_SIZE;
  const advanced = await persistence.advanceAnnouncementCampaign(campaign, cursor, done, now());
  return { status: advanced ? done ? 'complete' : 'progress' : 'paused' };
}

export function startAnnouncementCampaignWorker({ isReady = () => true, stopping = () => false, log = console } = {}) {
  let stopped = false;
  let active;
  const shouldStop = () => stopped || stopping();
  const tick = () => {
    if (shouldStop() || !isReady() || !config.emailApiSecret || active) return;
    active = runAnnouncementCampaignPage({ stopping: shouldStop })
      .catch(() => log.warn('[Announcements] Campaign progress could not be confirmed'))
      .finally(() => { active = null; });
  };
  const timer = setInterval(tick, 15_000);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}
