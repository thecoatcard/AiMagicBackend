import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { aggregate } from '../helpers/gatewayUsageFixture.js';

const { getDb } = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('../../src/db/client.js', () => ({ getDb }));
vi.mock('../../src/services/notifications.js', () => ({
  notifyTicketCreated: vi.fn(), notifyTicketReply: vi.fn(), notifyTicketClosed: vi.fn(), notifyAdminNewTicket: vi.fn(),
}));
import { ticketsRoutes } from '../../src/routes/tickets.js';

let app;
let rows;
let finder;
let count;
let grouped;
let role;
const account = 'target@example.test';
const own = 'own@example.test';
const other = 'foreign@example.test';

function ticket(id, status, user_email = account, priority = 'medium') {
  return { _id: String(id), user_email, status, subject: 'Fixture', priority, created_at: new Date(1_798_000_000_000 + id * 1000) };
}

function url(params = {}) {
  return '/v1/tickets?' + new URLSearchParams(params);
}

beforeEach(async () => {
  vi.resetAllMocks();
  role = 'owner';
  rows = [];
  finder = vi.fn(filter => ({
    sort: sort => ({
      skip: skip => ({
        limit: limit => ({
          toArray: async () => aggregate(rows, [{ $match: filter }, { $sort: sort }]).slice(skip, skip + limit),
        }),
      }),
    }),
  }));
  count = vi.fn(async filter => aggregate(rows, [{ $match: filter }]).length);
  grouped = vi.fn(pipeline => ({ toArray: async () => aggregate(rows, pipeline) }));
  const aggregateTickets = (pipeline, options) => {
    if (pipeline.some(stage => stage.$group)) return grouped(pipeline, options);
    const skip = pipeline.find(stage => stage.$skip !== undefined)?.$skip;
    const limit = pipeline.find(stage => stage.$limit !== undefined)?.$limit;
    if (!Number.isSafeInteger(skip) || !Number.isSafeInteger(limit) || !pipeline.some(stage => stage.$project?.messages)) {
      throw new Error('Expected a bounded ticket preview pipeline');
    }
    return finder(pipeline[0].$match).sort(pipeline[1].$sort).skip(skip).limit(limit);
  };
  getDb.mockResolvedValue({ collection: () => ({ find: finder, countDocuments: count, aggregate: aggregateTickets }) });
  app = Fastify();
  app.addHook('onRequest', async request => { request.user = { email: own, role }; });
  await app.register(ticketsRoutes);
});

afterEach(async () => { await app.close(); });

it('counts >50 tickets for the exact account even when newer rows hide its open tickets', async () => {
  rows = [
    ticket(1, 'open'), ticket(2, 'open'), ticket(3, 'in_progress'), ticket(4, 'resolved'), ticket(5, 'unexpected'),
    ...Array.from({ length: 55 }, (_, i) => ticket(i + 6, 'closed')),
    ticket(61, 'open', other), ticket(62, 'closed', other),
  ];
  const params = { email: account, include_status_counts: 'true' };
  const first = await app.inject(url(params));
  expect(first.statusCode).toBe(200);
  const initial = first.json();
  expect(initial.tickets).toHaveLength(50);
  expect(initial.tickets.every(t => t.status === 'closed' && t.user_email === account)).toBe(true);
  expect(initial.tickets[0].id).toBe('60');
  expect(initial.total).toBe(60);
  expect(initial.by_status).toEqual({ open: 2, in_progress: 1, resolved: 1, closed: 55, unknown: 1 });
  expect(grouped).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining([{ $match: { user_email: account } }]), { maxTimeMS: 3000 });
  expect(count).not.toHaveBeenCalled();

  role = 'admin';
  const later = await app.inject(url({ ...params, skip: '55', limit: '3' }));
  expect(later.statusCode).toBe(200);
  expect(later.json().tickets.map(t => t.id)).toEqual(['5', '4', '3']);
  expect(later.json().by_status).toEqual(initial.by_status);
  expect(later.json().total).toBe(initial.total);
});

it('uses the same status/priority filters for counts and rows and fills unrepresented statuses with zero', async () => {
  rows = [ticket(1, 'open', account, 'high'), ticket(2, 'open'), ticket(3, 'closed', account, 'high'), ticket(4, 'open', other, 'high')];
  const params = { email: account, status: 'open', priority: 'high', include_status_counts: 'true', limit: '1' };
  const response = await app.inject(url(params));
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    total: 1, tickets: [{ id: '1' }], by_status: { open: 1, in_progress: 0, resolved: 0, closed: 0, unknown: 0 },
  });
  expect(grouped.mock.calls[0][0][0]).toEqual({ $match: finder.mock.calls[0][0] });
});

it('returns exact known zeros for an empty account', async () => {
  rows = [ticket(1, 'open', other)];
  const response = await app.inject(url({ email: account, include_status_counts: 'true' }));
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ tickets: [], total: 0, by_status: { open: 0, in_progress: 0, resolved: 0, closed: 0, unknown: 0 } });
});

it('keeps the default list response and count path for staff and self-scoped users', async () => {
  rows = [ticket(1, 'open', own), ticket(2, 'open', account)];
  const staff = await app.inject(url({ email: account, include_status_counts: 'false' }));
  expect(staff.statusCode).toBe(200);
  expect(staff.json()).toMatchObject({ total: 1, tickets: [{ user_email: account }] });
  expect(staff.json()).not.toHaveProperty('by_status');

  role = 'user';
  const user = await app.inject(url({ email: account }));
  expect(user.statusCode).toBe(200);
  expect(user.json()).toMatchObject({ total: 1, tickets: [{ user_email: own }] });
  expect(user.json()).not.toHaveProperty('by_status');
  expect(count).toHaveBeenCalledTimes(2);
  expect(grouped).not.toHaveBeenCalled();
});

it.each([{}, { email: '' }, { email: 'not-an-email' }])('blocks invalid or missing opt-in account scope %j before DB', async params => {
  const response = await app.inject(url({ include_status_counts: 'true', ...params }));
  expect(response.statusCode).toBe(400);
  expect(getDb).not.toHaveBeenCalled();
});

it('denies a nonstaff status-count request before DB', async () => {
  role = 'user';
  const response = await app.inject(url({ email: account, include_status_counts: 'true' }));
  expect(response.statusCode).toBe(403);
  expect(getDb).not.toHaveBeenCalled();
});

it('returns sanitized unavailable rather than reporting zero on grouped storage failure', async () => {
  grouped.mockReturnValueOnce({ toArray: async () => { throw new Error('private fixture storage detail'); } });
  const response = await app.inject(url({ email: account, include_status_counts: 'true' }));
  expect(response.statusCode).toBe(503);
  expect(response.json()).toEqual({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
});
