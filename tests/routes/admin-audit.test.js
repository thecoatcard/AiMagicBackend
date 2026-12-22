import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { adminAuditRoutes } from '../../src/routes/admin/audit.js';

const { getDb } = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('../../src/db/client.js', () => ({ getDb }));

let app;
let find;
let countDocuments;
let cursor;
beforeEach(async () => {
  find = vi.fn();
  countDocuments = vi.fn(async () => 1);
  cursor = {
    sort: vi.fn(() => cursor), skip: vi.fn(() => cursor), limit: vi.fn(() => cursor),
    toArray: vi.fn(async () => [{ action: 'test' }]),
  };
  find.mockReturnValue(cursor);
  getDb.mockReset().mockResolvedValue({ collection: () => ({ find, countDocuments }) });
  app = Fastify();
  await app.register(adminAuditRoutes);
});
afterEach(async () => app.close());

const call = query => app.inject('/v1/admin/audit-log?' + new URLSearchParams(query));

it.each([
  { from: 'not a date' },
  { from: '' },
  { from: '12/30/2026' },
  { from: '2026' },
  { from: '2023-02-29', to: '2023-03-08' },
  { to: '2024-02-30T12:00:00.000Z' },
  { to: '2024-02-29T24:00:00Z' },
  { to: '2024-02-29T23:59:59' },
  { to: '2024-02-29T01:02:03+24:00' },
  { from: '2024-03-02', to: '2024-02-29' },
  { from: '2024-02-29T01:00:00-02:00', to: '2024-02-29T02:00:00Z' },
])('rejects invalid audit bounds before the database: %j', async query => {
  const response = await call(query);
  expect(response.statusCode).toBe(400);
  expect(response.json().code).toBe('INVALID_REQUEST');
  expect(getDb).not.toHaveBeenCalled();
});

it('keeps Android day endpoints inclusive and retains other filters and pagination', async () => {
  const from = '2024-02-29T00:00:00.000Z';
  const to = '2024-02-29T23:59:59.999Z';
  const response = await call({ from, to, actor_email: 'owner@example.test', target_email: 'user@example.test',
    action: 'block_user', limit: '20', skip: '40' });
  const filters = { created_at: { $gte: new Date(from), $lte: new Date(to) },
    actor_email: 'owner@example.test', target_email: 'user@example.test', action: 'block_user' };
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ logs: [{ action: 'test' }], total: 1 });
  expect(find).toHaveBeenCalledExactlyOnceWith(filters, { projection: { _id: 0 } });
  expect(countDocuments).toHaveBeenCalledExactlyOnceWith(filters);
  expect(cursor.limit).toHaveBeenCalledWith(20);
  expect(cursor.skip).toHaveBeenCalledWith(40);
});

it.each([
  [{ to: '2024-02-29' }, { $lte: new Date('2024-02-29T00:00:00.000Z') }],
  [{ from: '2024-03-01T01:00:01.5+01:00' }, { $gte: new Date('2024-03-01T00:00:01.500Z') }],
  [{ from: '2024-02-29', to: '2024-02-29T00:00:00Z' },
    { $gte: new Date('2024-02-29T00:00:00.000Z'), $lte: new Date('2024-02-29T00:00:00.000Z') }],
])('preserves valid date-only, offset, or equal bounds %j', async (query, created_at) => {
  expect((await call(query)).statusCode).toBe(200);
  expect(countDocuments).toHaveBeenCalledExactlyOnceWith({ created_at });
});

it('does not apply dates when the web caller omits them', async () => {
  expect((await call({ action: 'test' })).statusCode).toBe(200);
  expect(countDocuments).toHaveBeenCalledExactlyOnceWith({ action: 'test' });
});
