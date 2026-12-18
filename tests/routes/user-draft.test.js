import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerUserDraftRoute } from '../../src/routes/userDraft.js';

const deps = vi.hoisted(() => ({
  db: vi.fn(), session: vi.fn(), audit: vi.fn(), developer: vi.fn(), cache: vi.fn(), daily: vi.fn(), notice: vi.fn(),
}));
vi.mock('../../src/config.js', () => ({ config: { ownerEmail: 'owner@example.test' } }));
vi.mock('../../src/db/client.js', () => ({ getDb: deps.db }));
vi.mock('../../src/auth/session.js', () => ({ invalidateSession: deps.session }));
vi.mock('../../src/db/auditLog.js', () => ({ recordAuditLog: deps.audit }));
vi.mock('../../src/developer/invalidateAccounts.js', () => ({ invalidateDeveloperAccounts: deps.developer }));
vi.mock('../../src/middleware/rateLimiter.js', () => ({ invalidateUserLimitsCache: deps.cache }));
vi.mock('../../src/redis/systemConfig.js', () => ({ getPlanDailyLimit: deps.daily }));
vi.mock('../../src/services/notifications.js', () => ({ notifyPlanChanged: deps.notice }));

const target = 'target@example.test';
const baseline = {
  plan: 'free', role: 'user', premium_expires_at: null, max_requests_per_min: 60, max_requests_per_day: 5,
};
let app;
let actor;
let state;
let cas;
let find;
let referralCount;

function getField(doc, key) {
  return key.split('.').reduce((prev, part) => prev?.[part], doc);
}

function writeField(doc, key, value, remove = false) {
  const [head, nested] = key.split('.');
  const parent = nested ? (doc[head] ??= {}) : doc;
  const name = nested ?? head;
  if (remove) delete parent[name];
  else parent[name] = value;
}

function same(a, b) {
  if (b === null) return a == null;
  if (b instanceof Date) return a instanceof Date && a.valueOf() === b.valueOf();
  return a === b;
}

const save = (changes, expected = baseline, email = target) => app.inject({
  method: 'PATCH', url: '/v1/users/' + encodeURIComponent(email) + '/draft', payload: { changes, expected },
});

beforeEach(async () => {
  vi.resetAllMocks();
  deps.daily.mockResolvedValue(500);
  actor = { role: 'owner', email: 'operator@example.test' };
  state = {
    _id: 'one', email: target, role: 'user', plan: 'free', limits: { max_requests_per_min: 60, max_requests_per_day: 5 },
    usage: { total_requests: 31 },
  };
  referralCount = vi.fn(async () => 0);
  find = vi.fn(async filter => filter.email === state.email ? { _id: state._id } : null);
  cas = vi.fn(async (filter, update) => {
    if (!Object.entries(filter).every(([key, value]) => same(getField(state, key), value))) return null;
    const previous = { _id: state._id, referred_by: state.referred_by };
    for (const [key, value] of Object.entries(update.$set ?? {})) writeField(state, key, value);
    for (const key of Object.keys(update.$unset ?? {})) writeField(state, key, null, true);
    return previous;
  });
  deps.db.mockResolvedValue({ collection: () => ({ findOne: find, findOneAndUpdate: cas, countDocuments: referralCount }) });
  app = Fastify();
  app.addHook('onRequest', async request => { request.user = actor; });
  registerUserDraftRoute(app);
  await app.ready();
});

afterEach(async () => app.close());

it('sets explicit daily override atomically with a plan and role, preserving unrelated user fields', async () => {
  state.referred_by = 'referrer@example.test';
  const response = await save({ plan: 'premium', duration: '1w', role: 'admin', limits: { max_requests_per_day: 120 } });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ updated: true, email: target, changed: ['plan', 'role', 'limits'], warnings: [] });
  expect(state).toMatchObject({ plan: 'premium', role: 'admin', limits: { max_requests_per_min: 60, max_requests_per_day: 120 }, usage: { total_requests: 31 } });
  expect(state.premium_expires_at).toBeInstanceOf(Date);
  expect(cas).toHaveBeenCalledExactlyOnceWith(
    { _id: 'one', email: target, role: 'user', plan: 'free', premium_expires_at: null, 'limits.max_requests_per_day': 5 },
    { $set: { plan: 'premium', premium_expires_at: expect.any(Date), role: 'admin', 'limits.max_requests_per_day': 120 } },
    { returnDocument: 'before', upsert: false, projection: { _id: 1, referred_by: 1 } },
  );
  expect(deps.session).toHaveBeenCalledExactlyOnceWith(target);
  expect(deps.cache).toHaveBeenCalledExactlyOnceWith(target);
  expect(deps.developer).toHaveBeenCalledTimes(1);
  expect(deps.audit.mock.calls.map(([entry]) => entry.action).sort()).toEqual(['change_limits', 'change_plan', 'change_role']);
  expect(referralCount).toHaveBeenCalledExactlyOnceWith({
      referred_by: 'referrer@example.test', plan: 'premium',
      $or: [{ premium_expires_at: null }, { premium_expires_at: { $gt: expect.any(Date) } }],
    });
  expect(deps.notice).toHaveBeenCalledExactlyOnceWith(target, {
    oldPlan: 'free', newPlan: 'premium', newLimit: 120, expiresAt: expect.any(Date),
  }, { confirmDispatch: true });
});

it('resets a prior override if no genuinely new daily limit is supplied', async () => {
  const response = await save({ plan: 'premium', limits: { max_requests_per_day: 5 } });
  expect(response.statusCode).toBe(200);
  expect(state.limits.max_requests_per_day).toBeUndefined();
  expect(cas.mock.calls[0][1].$unset).toEqual({ 'limits.max_requests_per_day': '' });
  expect(deps.daily).toHaveBeenCalledExactlyOnceWith('premium');
});

it('only renews the same Premium plan when explicitly requested', async () => {
  const expiry = '2026-12-30T12:00:00.000Z';
  state.plan = 'premium';
  state.premium_expires_at = new Date(expiry);
  delete state.limits.max_requests_per_day;
  const expected = { ...baseline, plan: 'premium', premium_expires_at: expiry, max_requests_per_day: null };
  const limits = await save({ limits: { max_requests_per_min: 70 } }, expected);
  expect(limits.statusCode).toBe(200);
  expect(state.premium_expires_at.toISOString()).toBe(expiry);
  expect(deps.notice).not.toHaveBeenCalled();
  const rejected = await save({ plan: 'premium', duration: '1m' }, { ...expected, max_requests_per_min: 70 });
  expect(rejected.statusCode).toBe(400);
  const renewal = await save({ plan: 'premium', duration: '1w', renew_premium: true }, { ...expected, max_requests_per_min: 70 });
  expect(renewal.statusCode).toBe(200);
  expect(cas).toHaveBeenCalledTimes(2);
  expect(state.premium_expires_at.toISOString()).not.toBe(expiry);
  expect(deps.notice).toHaveBeenCalledTimes(1);
});

it('returns conflict without overwriting a concurrently changed dependent field', async () => {
  state.limits.max_requests_per_day = 999;
  const response = await save({ plan: 'premium', role: 'admin' });
  expect(response.statusCode).toBe(409);
  expect(response.json().code).toBe('DRAFT_CONFLICT');
  expect(state).toMatchObject({ plan: 'free', role: 'user', limits: { max_requests_per_day: 999 } });
  expect(cas).toHaveBeenCalledTimes(1);
  expect(deps.session).not.toHaveBeenCalled();
  expect(deps.audit).not.toHaveBeenCalled();
  expect(deps.cache).not.toHaveBeenCalled();
  expect(deps.notice).not.toHaveBeenCalled();
});

it('keeps unrelated concurrent changes on a limits-only draft', async () => {
  state.plan = 'premium';
  state.premium_expires_at = new Date('2026-12-30T12:00:00.000Z');
  const response = await save({ limits: { max_requests_per_min: 80 } });
  expect(response.statusCode).toBe(200);
  expect(state).toMatchObject({ plan: 'premium', limits: { max_requests_per_min: 80, max_requests_per_day: 5 } });
});

it.each([
  [{ role: 'admin', email: actorEmail() }, target],
  [{ role: 'owner', email: target.toUpperCase() }, target],
  [{ role: 'owner', email: actorEmail() }, 'owner@example.test'],
  [{ role: 'user', email: actorEmail() }, target],
])('rejects entire draft for unauthorized role change (%j to %s)', async (requester, email) => {
  actor = requester;
  const response = await save({ role: 'admin', plan: 'premium' }, baseline, email);
  expect(response.statusCode).toBe(403);
  expect(deps.db).not.toHaveBeenCalled();
});

function actorEmail() { return 'operator@example.test'; }

it.each([
  [{ plan: 'pro' }, baseline],
  [{ limits: { max_requests_per_day: 0 } }, baseline],
  [{ limits: { max_requests_per_min: 1.5 } }, baseline],
  [{ plan: 'premium', renew_premium: true }, baseline],
  [{ limits: { max_requests_per_min: 80 } }, { ...baseline, premium_expires_at: '2026-02-30T01:00:00.000Z' }],
])('rejects invalid edits/baseline before touching Mongo (%j)', async (changes, expected) => {
  const response = await save(changes, expected);
  expect(response.statusCode).toBe(400);
  expect(deps.db).not.toHaveBeenCalled();
});

it('supports normal admin plan/limit drafts without a role change', async () => {
  actor = { role: 'admin', email: actorEmail() };
  const response = await save({ plan: 'premium', limits: { max_requests_per_min: 75 } });
  expect(response.statusCode).toBe(200);
  expect(state.role).toBe('user');
  expect(state.plan).toBe('premium');
  expect(deps.session).not.toHaveBeenCalled();
});

it('distinguishes missing and unconfirmed storage outcomes from a known commit', async () => {
  expect((await save({ plan: 'premium' }, baseline, 'missing@example.test')).statusCode).toBe(404);
  expect(cas).not.toHaveBeenCalled();
  cas.mockRejectedValueOnce(new Error('private fixture storage failure'));
  const response = await save({ plan: 'premium' });
  expect(response.statusCode).toBe(503);
  expect(response.json().code).toBe('DRAFT_SAVE_UNCONFIRMED');
  expect(response.body).not.toContain('private fixture');
  expect(deps.audit).not.toHaveBeenCalled();
  expect(deps.notice).not.toHaveBeenCalled();
});

it('reports post-commit effects separately and never replays or compensates the write', async () => {
  deps.cache.mockRejectedValueOnce(new Error('private cache reason'));
  deps.session.mockRejectedValueOnce(new Error('private session reason'));
  deps.audit.mockImplementation(async entry => {
    if (entry.action === 'change_plan') throw new Error('private audit reason');
  });
  deps.notice.mockRejectedValueOnce(new Error('private dispatch reason'));
  const response = await save({ plan: 'premium', role: 'admin', limits: { max_requests_per_day: 120 } });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    updated: true,
    warnings: ['LIMITS_CACHE_UNCONFIRMED', 'SESSION_INVALIDATION_UNCONFIRMED', 'PLAN_AUDIT_UNCONFIRMED', 'PLAN_NOTIFICATION_UNCONFIRMED'],
  });
  expect(response.body).not.toContain('private');
  expect(state).toMatchObject({ plan: 'premium', role: 'admin', limits: { max_requests_per_day: 120 } });
  expect(cas).toHaveBeenCalledTimes(1);
});
