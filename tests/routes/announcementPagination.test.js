import Fastify from 'fastify';
import { ObjectId } from 'mongodb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({ find: vi.fn(), getUser: vi.fn() }));
vi.mock('../../src/db/client.js', () => ({ getDb: async () => ({ collection: () => ({ find: storage.find }) }) }));
vi.mock('../../src/db/users.js', () => ({ getUser: storage.getUser, listUsersFiltered: vi.fn() }));
vi.mock('../../src/services/email.js', () => ({ sendEmail: vi.fn() }));
import { announcementsRoutes } from '../../src/routes/announcements.js';
import { adminAnnouncementsRoutes } from '../../src/routes/admin/announcements.js';

const time = new Date('2026-01-01T00:00:00.000Z');
const doc = (n, audience = 'all') => ({ _id: new ObjectId(n.toString(16).padStart(24, '0')), created_at: time, target_audience: audience });
const docs = [doc(5, 'premium'), doc(4), doc(3), doc(2), doc(1)];
let app, sort, limit;

beforeEach(async () => {
  storage.getUser.mockReset().mockResolvedValue({ plan: 'free' });
  sort = vi.fn();
  limit = vi.fn();
  storage.find.mockReset().mockImplementation(filter => {
    const scope = typeof filter.target_audience === 'string' ? [filter.target_audience] : filter.target_audience?.$in;
    const after = filter.$or?.[1]._id.$lt.toHexString();
    const results = docs.filter(row => (!scope || scope.includes(row.target_audience)) && (!after || row._id.toHexString() < after));
    return { sort: key => {
      sort(key);
      return { limit: n => {
        limit(n);
        return { toArray: async () => results.slice(0, n) };
      } };
    } };
  });
  app = Fastify();
  app.decorateRequest('user', null);
  app.addHook('onRequest', async request => { request.user = { email: 'fixture@example.invalid' }; });
  await app.register(announcementsRoutes);
  await app.register(adminAnnouncementsRoutes);
});
afterEach(() => app.close());

it('pages the free feed in deterministic order even when timestamps tie', async () => {
  const first = await app.inject('/v1/announcements?limit=2');
  expect(first.statusCode).toBe(200);
  expect(first.json().map(row => row._id)).toEqual(docs.slice(1, 3).map(row => row._id.toHexString()));
  expect(first.headers['x-next-cursor']).toEqual(expect.any(String));
  expect(storage.find).toHaveBeenCalledWith({ target_audience: 'all' }, { maxTimeMS: 3000 });
  expect(sort).toHaveBeenCalledWith({ created_at: -1, _id: -1 });
  expect(limit).toHaveBeenCalledWith(3);
  const second = await app.inject('/v1/announcements?limit=2&cursor=' + first.headers['x-next-cursor']);
  expect(second.statusCode).toBe(200);
  expect(second.json().map(row => row._id)).toEqual(docs.slice(3).map(row => row._id.toHexString()));
  expect(second.headers).not.toHaveProperty('x-next-cursor');
});

it('includes premium entries only in the premium and admin feeds', async () => {
  storage.getUser.mockResolvedValue({ plan: 'premium' });
  const premium = await app.inject('/v1/announcements');
  const admin = await app.inject('/v1/admin/announcements');
  expect(premium.json()).toHaveLength(5);
  expect(admin.json()).toHaveLength(5);
  expect(storage.find).toHaveBeenNthCalledWith(1, { target_audience: { $in: ['all', 'premium'] } }, { maxTimeMS: 3000 });
  expect(storage.find).toHaveBeenNthCalledWith(2, {}, { maxTimeMS: 3000 });
  expect(limit.mock.calls).toEqual([[101], [101]]);
});

it.each(['limit=101', 'limit=0', 'cursor=bad', 'cursor=2026-02-30T00:00:00.000Z.000000000000000000000001'])(
  'rejects invalid page inputs before storage (%s)', async query => {
    for (const path of ['/v1/announcements', '/v1/admin/announcements']) {
      expect((await app.inject(path + '?' + query)).statusCode).toBe(400);
    }
    expect(storage.find).not.toHaveBeenCalled();
  },
);
