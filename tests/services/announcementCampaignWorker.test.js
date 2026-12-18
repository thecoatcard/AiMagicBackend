import { expect, it, vi } from 'vitest';
import { runAnnouncementCampaignPage } from '../../src/services/announcementCampaignWorker.js';

function fixture(count = 1) {
  const recipients = Array.from({ length: count }, (_, i) => ({ _id: String(i).padStart(2, '0'), email: i + '@example.test' }));
  const record = { _id: 'fixture', title: 'Update', content: '**Fixture**', target_audience: 'all', campaign: { after_id: null, state: 'queued' } };
  const receipts = new Map();
  const store = {
    claimAnnouncementCampaign: vi.fn(async () => {
      if (record.campaign.state !== 'queued') return null;
      record.campaign.state = 'running';
      return structuredClone(record);
    }),
    isAnnouncementCampaignOwner: vi.fn(async () => true),
    readAnnouncementCampaignRecipients: vi.fn(async (campaign, limit) => recipients
      .filter(row => campaign.campaign.after_id === null || row._id > campaign.campaign.after_id).slice(0, limit)),
    claimAnnouncementRecipient: vi.fn(async (_campaign, row) => {
      if (receipts.has(row._id)) return null;
      const receipt = { id: row._id, phase: 'sending' };
      receipts.set(row._id, receipt);
      return receipt;
    }),
    discardUnsentAnnouncementRecipient: vi.fn(async ({ id }) => receipts.delete(id)),
    finishAnnouncementRecipient: vi.fn(async ({ id }, phase) => { receipts.get(id).phase = phase; }),
    advanceAnnouncementCampaign: vi.fn(async (_campaign, afterId, done) => {
      record.campaign.after_id = afterId;
      record.campaign.state = done ? 'complete' : 'queued';
      return true;
    }),
  };
  return { persistence: store, record, receipts };
}

it('only one replica sends a claimed campaign and records the broker outcome', async () => {
  const { persistence, receipts } = fixture();
  const sending = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const deliver = vi.fn(() => { sending.resolve(); return finish.promise; });
  const first = runAnnouncementCampaignPage({ persistence, deliver });
  await sending.promise;
  await expect(runAnnouncementCampaignPage({ persistence, deliver })).resolves.toEqual({ status: 'idle' });
  finish.resolve({ success: true });
  await expect(first).resolves.toEqual({ status: 'complete' });
  expect(receipts.get('00').phase).toBe('accepted');
  expect(deliver).toHaveBeenCalledExactlyOnceWith('0@example.test', 'broadcast', expect.objectContaining({
    title: 'Update', content: expect.stringContaining('<strong>Fixture</strong>'),
  }));
});

it('resumes a bounded page without resending after a lost progress acknowledgment', async () => {
  const { persistence, record, receipts } = fixture(11);
  const deliver = vi.fn().mockRejectedValueOnce(new Error('fixture acknowledgment lost')).mockResolvedValue({ success: true });
  persistence.advanceAnnouncementCampaign.mockRejectedValueOnce(new Error('fixture progress update lost'));
  await expect(runAnnouncementCampaignPage({ persistence, deliver })).rejects.toThrow('fixture progress update lost');
  expect(deliver).toHaveBeenCalledTimes(10);
  expect(receipts.get('00').phase).toBe('unconfirmed');
  record.campaign.state = 'queued'; // Simulate a replacement replica after lease expiry.
  await expect(runAnnouncementCampaignPage({ persistence, deliver })).resolves.toEqual({ status: 'progress' });
  expect(deliver).toHaveBeenCalledTimes(10);
  await expect(runAnnouncementCampaignPage({ persistence, deliver })).resolves.toEqual({ status: 'complete' });
  expect(deliver).toHaveBeenCalledTimes(11);
  expect(deliver).toHaveBeenLastCalledWith('10@example.test', 'broadcast', expect.any(Object));
});

it('releases a definitely unused recipient receipt if the campaign loses ownership before send', async () => {
  const { persistence, receipts } = fixture();
  persistence.isAnnouncementCampaignOwner.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const deliver = vi.fn();
  await expect(runAnnouncementCampaignPage({ persistence, deliver })).resolves.toEqual({ status: 'paused' });
  expect(deliver).not.toHaveBeenCalled();
  expect(receipts.size).toBe(0);
});
