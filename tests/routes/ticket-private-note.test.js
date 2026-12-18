import Fastify from 'fastify';
import { ObjectId } from 'mongodb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ticketsRoutes } from '../../src/routes/tickets.js';

const deps = vi.hoisted(() => ({ db: vi.fn(), audit: vi.fn(), closed: vi.fn() }));
vi.mock('../../src/db/client.js', () => ({ getDb: deps.db }));
vi.mock('../../src/db/auditLog.js', () => ({ writeAuditLog: deps.audit }));
vi.mock('../../src/services/notifications.js', () => ({
  notifyTicketCreated: vi.fn(), notifyTicketReply: vi.fn(), notifyTicketClosed: deps.closed, notifyAdminNewTicket: vi.fn(),
}));

const ticketId = '507f1f77bcf86cd799439011';
const path = '/v1/tickets/' + ticketId;
let ticket;
let app;
let find;
let update;

beforeEach(async () => {
  vi.resetAllMocks();
  ticket = { _id: new ObjectId(ticketId), user_email: 'holder@example.test', status: 'open', priority: 'medium', admin_notes: 'private fixture' };
  find = vi.fn(async (filter, options) => ticket && filter._id.equals(ticket._id)
    ? (options?.projection?._id ? { _id: ticket._id } : { ...ticket }) : null);
  update = vi.fn(async (filter, command, options) => {
    if (!ticket || !filter._id.equals(ticket._id)) return null;
    if (Object.hasOwn(filter, 'admin_notes_version') &&
        filter.admin_notes_version !== (ticket.admin_notes_version ?? null)) return null;
    const before = { ...ticket };
    Object.assign(ticket, command.$set);
    return options?.returnDocument === 'before' ? before : { ...ticket };
  });
  deps.db.mockResolvedValue({ collection: () => ({ findOne: find, findOneAndUpdate: update }) });
  app = Fastify();
  app.addHook('onRequest', async request => {
    const role = request.headers['x-fixture-role'] ?? 'owner';
    request.user = { role, email: role === 'user' ? 'holder@example.test' : 'staff@example.test' };
  });
  await app.register(ticketsRoutes);
});

afterEach(async () => app.close());

const get = (role = 'owner') => app.inject({ url: path, headers: { 'x-fixture-role': role } });
const patch = (payload, role = 'owner', url = path) =>
  app.inject({ method: 'PATCH', url, payload, headers: { 'x-fixture-role': role } });

it('protects two staff editors of an initially unversioned note, with no sensitive conflict or audit data', async () => {
  expect((await get('admin')).json()).toMatchObject({ admin_notes: 'private fixture', admin_notes_version: null });
  const [a, b] = await Promise.all([
    patch({ admin_notes: 'editor A', expected_admin_notes_version: null }, 'owner'),
    patch({ admin_notes: 'editor B', expected_admin_notes_version: null }, 'admin'),
  ]);
  expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
  const winner = a.statusCode === 200 ? a.json() : b.json();
  const rejected = a.statusCode === 409 ? a : b;
  expect(winner.admin_notes_version).toMatch(/^[a-f0-9-]{36}$/);
  expect(ticket.admin_notes).toBe(winner.admin_notes);
  expect(rejected.json()).toEqual({
    code: 'TICKET_NOTE_CONFLICT',
    error: 'Private notes changed since you opened the editor. Reload and review before saving.',
  });
  expect(deps.audit).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(deps.audit.mock.calls)).not.toMatch(/editor [AB]|admin_notes|private fixture/);
  expect(JSON.stringify(deps.audit.mock.calls)).not.toContain(winner.admin_notes_version);
  expect(deps.closed).not.toHaveBeenCalled();
  expect(find.mock.calls.at(-1)[1]).toEqual({ projection: { _id: 1 } });
});

it('rotates compatibility note versions even on ABA and rejects a stale repeated request without an effect', async () => {
  const old = (await patch({ admin_notes: 'A' })).json();
  const middle = (await patch({ admin_notes: 'B' }, 'admin')).json();
  const latest = (await patch({ admin_notes: 'A' }, 'admin')).json();
  expect(new Set([old.admin_notes_version, middle.admin_notes_version, latest.admin_notes_version]).size).toBe(3);
  const rejected = await patch({ admin_notes: 'old intent', expected_admin_notes_version: old.admin_notes_version });
  expect(rejected.statusCode).toBe(409);

  const intended = { admin_notes: 'new intent', expected_admin_notes_version: latest.admin_notes_version };
  const success = await patch(intended);
  expect(success.statusCode).toBe(200);
  const replay = await patch(intended);
  expect(replay.statusCode).toBe(409);
  expect(ticket.admin_notes_version).toBe(success.json().admin_notes_version);
  expect(deps.audit).toHaveBeenCalledTimes(4);
});

it('keeps unrelated priority updates version-stable and mixed guarded writes atomic', async () => {
  const initial = (await patch({ admin_notes: 'initial', expected_admin_notes_version: null })).json();
  const priority = await patch({ priority: 'high' }, 'admin');
  expect(priority.statusCode).toBe(200);
  expect(priority.json().admin_notes_version).toBe(initial.admin_notes_version);
  const newer = (await patch({ admin_notes: 'newer', expected_admin_notes_version: initial.admin_notes_version })).json();

  const rejected = await patch({
    status: 'closed', priority: 'low', admin_notes: 'loser', expected_admin_notes_version: initial.admin_notes_version,
  });
  expect(rejected.statusCode).toBe(409);
  expect(ticket).toMatchObject({ priority: 'high', status: 'open', admin_notes: 'newer', admin_notes_version: newer.admin_notes_version });
  expect(deps.closed).not.toHaveBeenCalled();
  expect(deps.audit).toHaveBeenCalledTimes(3);
  const accepted = await patch({ status: 'closed', admin_notes: '', expected_admin_notes_version: newer.admin_notes_version });
  expect(accepted.statusCode).toBe(200);
  expect(accepted.json()).toMatchObject({ admin_notes: '', status: 'closed' });
  expect(deps.closed).toHaveBeenCalledTimes(1);
  expect(deps.audit).toHaveBeenCalledTimes(4);
});

it('does not disclose either staff note field to the ticket holder, or let them change it', async () => {
  ticket.admin_notes_version = '12345678-1234-1234-1234-123456789abc';
  const response = await get('user');
  expect(response.statusCode).toBe(200);
  expect(response.json()).not.toHaveProperty('admin_notes');
  expect(response.json()).not.toHaveProperty('admin_notes_version');
  expect((await patch({ admin_notes: 'user edit', expected_admin_notes_version: null }, 'user')).statusCode).toBe(403);
  expect(update).not.toHaveBeenCalled();
});

it('rejects version-only or invalid version input and keeps missing distinct from database failure', async () => {
  expect((await patch({ expected_admin_notes_version: null })).statusCode).toBe(400);
  expect((await patch({ admin_notes: 'edit', expected_admin_notes_version: 'invalid' })).statusCode).toBe(400);
  expect(update).not.toHaveBeenCalled();
  expect((await patch({ admin_notes: 'edit', expected_admin_notes_version: null }, 'admin', '/v1/tickets/not-an-id')).statusCode).toBe(404);
  ticket = null;
  expect((await patch({ admin_notes: 'edit', expected_admin_notes_version: null })).statusCode).toBe(404);
  for (const payload of [{ admin_notes: 'edit', expected_admin_notes_version: null }, { admin_notes: 'old client' }]) {
    update.mockRejectedValueOnce(new Error('synthetic private storage detail'));
    const response = await patch(payload);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ code: 'DB_UNAVAILABLE', error: 'Database unavailable' });
  }
  expect(deps.audit).not.toHaveBeenCalled();
});
