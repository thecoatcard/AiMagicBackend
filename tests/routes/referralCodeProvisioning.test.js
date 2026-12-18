import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
const mock = vi.hoisted(() => ({ getUser: vi.fn(), provisionReferralCode: vi.fn(), giftPremium: vi.fn() }));
vi.mock('../../src/db/users.js', () => ({
  ...mock,
  getReferrals: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
  parseReferralCursor: value => value === 'page-fixture' ? { fixture: true } : null,
  getReferralOverviewCounts: vi.fn().mockResolvedValue({ referral_count: 2, premium_referrals_count: 1 }),
}));
import { referralRoutes } from '../../src/routes/referrals.js';
import { getReferrals } from '../../src/db/users.js';
import { GiftEligibilityError } from '../../src/db/giftEligibilityError.js';

it('keeps eligibility errors separate from unknown write outcomes and does not expose dependency details', async () => {
  const app = Fastify();
  const email = 'giver@example.test';
  try {
    app.decorateRequest('user', null);
    app.addHook('onRequest', async request => { request.user = { email }; });
    await app.register(referralRoutes);
    const gift = () => app.inject({ method: 'POST', url: '/referrals/gift', payload: { email: 'Recipient@example.test' } });
    mock.giftPremium.mockClear()
      .mockRejectedValueOnce(new GiftEligibilityError('PREMIUM_REQUIRED', 'Only premium users can gift premium'))
      .mockRejectedValueOnce(new Error('fixture internal dependency detail'))
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const ineligible = await gift();
    expect(ineligible.statusCode).toBe(400);
    expect(ineligible.json()).toMatchObject({ code: 'PREMIUM_REQUIRED' });
    const unavailable = await gift();
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toMatchObject({ code: 'GIFT_OUTCOME_UNCONFIRMED' });
    expect(unavailable.body).not.toContain('fixture internal dependency detail');
    expect((await gift()).statusCode).toBe(503);
    expect((await gift()).statusCode).toBe(200);
    expect(mock.giftPremium.mock.calls).toEqual(Array.from({ length: 4 }, () => [email, 'recipient@example.test']));
  } finally { await app.close(); }
});

it('returns one masked page, advertises continuation, and rejects bad page inputs', async () => {
  const email = 'fixture@example.invalid';
  const app = Fastify();
  try {
    app.decorateRequest('user', null);
    app.addHook('onRequest', async request => { request.user = { email }; });
    await app.register(referralRoutes);
    const created_at = new Date('2026-01-01T00:00:00.000Z');
    vi.mocked(getReferrals).mockClear().mockResolvedValueOnce({
      items: [{ email: 'referral@example.test', plan: 'premium', created_at, _id: 'hidden-id' }],
      nextCursor: 'page-fixture',
    }).mockResolvedValueOnce({ items: [], nextCursor: null });
    const first = await app.inject('/referrals/list?limit=1');
    expect(first.json()).toEqual({ next_cursor: 'page-fixture', referrals: [
      { email_masked: 're***@example.test', plan: 'premium', created_at: created_at.toISOString() },
    ] });
    expect((await app.inject('/referrals/list?cursor=page-fixture&limit=1')).json()).toEqual({ referrals: [] });
    expect((await app.inject('/referrals/list?cursor=wrong')).statusCode).toBe(400);
    expect((await app.inject('/referrals/list?limit=101')).statusCode).toBe(400);
    expect(getReferrals.mock.calls).toEqual([[email, { limit: 1, after: null }], [email, { limit: 1, after: { fixture: true } }]]);
  } finally { await app.close(); }
});

it('loads an existing legacy referral from the dedicated provisioning path', async () => {
  const email = 'fixture@example.invalid';
  mock.getUser.mockResolvedValueOnce({ email, last_login: new Date('2024-01-02T03:04:05.000Z') });
  mock.provisionReferralCode.mockResolvedValueOnce({ email, referral_code: '12AB34CD', referral_count: 99 });
  const app = Fastify();
  try {
    app.decorateRequest('user', null);
    app.addHook('onRequest', async request => { request.user = { email }; });
    await app.register(referralRoutes);
    const response = await app.inject('/referrals/me');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ referral_code: '12AB34CD', referral_count: 2, premium_referrals_count: 1 });
    expect(mock.provisionReferralCode).toHaveBeenCalledWith(email);
  } finally { await app.close(); }
});
