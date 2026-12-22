import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { analyticsRoutes } from '../../src/routes/analytics.js';

const { find } = vi.hoisted(() => ({ find: vi.fn() }));
vi.mock('../../src/db/client.js', () => ({
  getDb: async () => ({
    collection: () => ({ find }),
  }),
}));

const models = { exact: 'models/example.+', regexLookalike: 'models/example-other' };
const columns = 'request_id,user_email,model,status,latency_ms,retries,created_at';
const sort = vi.fn();
const limit = vi.fn();
let rows;
let app;
let role;

beforeEach(async () => {
  vi.clearAllMocks();
  role = 'owner';
  rows = [];
  find.mockImplementation(filter => {
    const matching = rows.filter(row => Object.entries(filter).every(([key, value]) =>
      key === 'created_at' ? row.created_at >= value.$gte : row[key] === value));
    sort.mockImplementation(() => ({ limit }));
    limit.mockImplementation(count => ({ toArray: async () => matching.slice(0, count) }));
    return { sort };
  });
  app = Fastify();
  app.addHook('preHandler', async request => { request.user = role ? { role } : undefined; });
  await app.register(analyticsRoutes);
});

afterEach(async () => { await app.close(); });

const atAge = age => new Date(Date.now() - age * 86400_000);

it('preserves default window, row cap, CSV headers and quoted multiline fields', async () => {
  rows.push({ request_id: 'one', model: 'quoted "name",\nline', created_at: atAge(1) });
  const response = await app.inject('/v1/logs/export');
  expect(response.statusCode).toBe(200);
  expect(response.headers['content-type']).toMatch(/^text\/csv\b/);
  expect(response.headers['content-disposition']).toBe('attachment; filename="requests-7d.csv"');
  expect(response.body).toContain(columns + '\n');
  expect(response.body).toContain('one,,"quoted ""name"",\nline",');
  expect(find).toHaveBeenCalledExactlyOnceWith({ created_at: { $gte: expect.any(Date) } }, { projection: { _id: 0 } });
  expect(sort).toHaveBeenCalledWith({ created_at: -1 });
  expect(limit).toHaveBeenCalledWith(5001);
});

it.each([
  [{ model: models.exact, status: 'cancelled' }, ['matching']],
  [{ model: models.exact }, ['matching', 'model-only']],
  [{ status: 'cancelled' }, ['matching', 'status-only']],
])('applies exact export filters %j before the time window and row cap', async (filters, expected) => {
  const add = (id, model, status, age) => rows.push({ request_id: id, model, status, created_at: atAge(age) });
  add('matching', models.exact, 'cancelled', 1);
  add('model-only', models.exact, 'success', 2);
  add('status-only', models.regexLookalike, 'cancelled', 3);
  add('outside-days', models.exact, 'cancelled', 8);
  const query = new URLSearchParams({ days: '7', limit: '10', ...filters });
  const response = await app.inject('/v1/logs/export?' + query);
  expect(response.statusCode).toBe(200);
  expect(response.body.split('\n').slice(1).map(row => row.split(',')[0])).toEqual(expected);
  expect(find).toHaveBeenCalledExactlyOnceWith({ ...filters, created_at: { $gte: expect.any(Date) } }, { projection: { _id: 0 } });
  expect(limit).toHaveBeenCalledWith(11);
});

it.each(['empty', 'deadline_exceeded', 'cancelled'])('can export the same stored %s status as the list', async status => {
  rows.push({ request_id: 'in-list-and-export', status, created_at: atAge(1) });
  const response = await app.inject('/v1/logs/export?status=' + status);
  expect(response.statusCode).toBe(200);
  expect(response.body).toContain('in-list-and-export,,,' + status);
});

it.each(['status=bad', 'days=91', 'limit=10001'])('rejects invalid %s without reading logs', async query => {
  const response = await app.inject('/v1/logs/export?' + query);
  expect(response.statusCode).toBe(400);
  expect(response.headers['x-export-truncated']).toBeUndefined();
  expect(response.headers['x-export-row-limit']).toBeUndefined();
  expect(find).not.toHaveBeenCalled();
});

it.each(['admin', 'user', null])('keeps non-owner %s from reading filtered CSV', async requesterRole => {
  role = requesterRole;
  const response = await app.inject('/v1/logs/export?model=synthetic&status=error');
  expect(response.statusCode).toBe(403);
  expect(response.headers['x-export-truncated']).toBeUndefined();
  expect(response.headers['x-export-row-limit']).toBeUndefined();
  expect(find).not.toHaveBeenCalled();
});

it.each([[0, false], [1, false], [2, false], [3, true], [4, true]])(
  'reports truncation only when %d matching rows exceed a 2-row limit',
  async (matching, truncated) => {
    rows.push(
      { request_id: 'wrong-model', model: 'other', status: 'empty', created_at: atAge(1) },
      { request_id: 'wrong-status', model: 'selected', status: 'success', created_at: atAge(1) },
      { request_id: 'outside-window', model: 'selected', status: 'empty', created_at: atAge(8) },
      ...Array.from({ length: matching }, (_, i) => ({
        request_id: 'matching-' + i, model: 'selected', status: 'empty', created_at: atAge(1 + i),
      })),
    );
    const response = await app.inject('/v1/logs/export?days=7&limit=2&model=selected&status=empty');
    expect(response.statusCode).toBe(200);
    expect(response.headers['x-export-truncated']).toBe(String(truncated));
    expect(response.headers['x-export-row-limit']).toBe('2');
    expect(response.body.split('\n').slice(1).map(row => row.split(',')[0])).toEqual(
      Array.from({ length: Math.min(matching, 2) }, (_, i) => 'matching-' + i),
    );
    expect(limit).toHaveBeenCalledExactlyOnceWith(3);
  }
);

it('does not send CSV-only export metadata if the query errors', async () => {
  find.mockImplementationOnce(() => { throw new Error('synthetic storage error'); });
  const response = await app.inject('/v1/logs/export?limit=2');
  expect(response.statusCode).toBe(500);
  expect(response.headers['x-export-truncated']).toBeUndefined();
  expect(response.headers['x-export-row-limit']).toBeUndefined();
  expect(response.headers['content-type']).not.toMatch(/^text\/csv\b/);
});
