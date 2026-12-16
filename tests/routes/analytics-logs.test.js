import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { analyticsRoutes } from '../../src/routes/analytics.js';

const { getDb } = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('../../src/db/client.js', () => ({ getDb }));

const statuses = ['success', 'error', 'exhausted', 'empty', 'deadline_exceeded', 'cancelled'];
const emails = ['mine@example.test', 'other@example.test'];
const rows = statuses.flatMap(status => emails.map(user_email => ({
  request_id: status + ':' + user_email, status, user_email, model: 'text_fast',
})));

let app;
let user;
let find;
let countDocuments;
beforeEach(async () => {
  user = { email: emails[0], role: 'user' };
  const matches = filter => rows.filter(row => Object.entries(filter).every(([key, value]) => row[key] === value));
  find = vi.fn(filter => ({
    sort: () => ({ skip: skip => ({ limit: limit => ({ toArray: async () => matches(filter).slice(skip, skip + limit) }) }) }),
  }));
  countDocuments = vi.fn(async filter => matches(filter).length);
  getDb.mockReset().mockResolvedValue({ collection: name => {
    expect(name).toBe('requests');
    return { find, countDocuments };
  } });
  app = Fastify();
  app.addHook('onRequest', async request => { request.user = user; });
  await app.register(analyticsRoutes);
});
afterEach(async () => app?.close());

it.each(statuses)('filters %s within the signed-in user scope', async status => {
  const response = await app.inject('/v1/logs?' + new URLSearchParams({
    status, user_email: emails[1], model: 'text_fast', limit: '1', skip: '0',
  }));
  expect(response.statusCode).toBe(200);
  const expected = { status, user_email: emails[0], model: 'text_fast' };
  expect(response.json()).toEqual({
    total: 1, limit: 1, skip: 0, logs: [{ ...expected, request_id: status + ':' + emails[0] }],
  });
  expect(find).toHaveBeenCalledWith(expected, expect.anything());
  expect(countDocuments).toHaveBeenCalledWith(expected);
});

it.each(['owner', 'admin'])('lets a privileged %s combine account and status filters', async role => {
  user.role = role;
  const ownAndOther = await app.inject('/v1/logs?status=cancelled');
  expect(ownAndOther.statusCode).toBe(200);
  expect(ownAndOther.json().total).toBe(2);
  const selected = await app.inject('/v1/logs?' + new URLSearchParams({
    status: 'deadline_exceeded', user_email: emails[1],
  }));
  expect(selected.statusCode).toBe(200);
  expect(selected.json()).toMatchObject({ total: 1, logs: [{ status: 'deadline_exceeded', user_email: emails[1] }] });
  expect(countDocuments).toHaveBeenLastCalledWith({ status: 'deadline_exceeded', user_email: emails[1] });
});

it('rejects unsupported status and leaves unfiltered requests unchanged', async () => {
  const invalid = await app.inject('/v1/logs?status=not-a-status');
  expect(invalid.statusCode).toBe(400);
  expect(getDb).not.toHaveBeenCalled();
  const unfiltered = await app.inject('/v1/logs');
  expect(unfiltered.statusCode).toBe(200);
  expect(unfiltered.json().logs.map(row => row.status)).toEqual(statuses);
  expect(countDocuments).toHaveBeenCalledWith({ user_email: emails[0] });
});
