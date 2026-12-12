import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import {
  createWorkspaceMemoryStore, ensureWorkspaceMemoryIndexes,
  MEMORY_ACTIVE_SLOTS, MEMORY_TTL_MS,
} from '../../src/db/workspaceMemory.js';
import { workspaceMemoryRoutes } from '../../src/routes/workspaceMemory.js';

const first = 'a'.repeat(24);
const second = 'b'.repeat(24);
const primary = { ownerId: first, workspaceId: 'default' };
const otherWorkspace = { ownerId: first, workspaceId: 'c'.repeat(24) };
const near = new Date('2026-01-02T00:00:00.000Z');

function fixture() {
  let now = near;
  const entries = new Map();
  const indexes = [];
  function matches(row, query) {
    return Object.entries(query).every(([key, val]) => {
      if (val && typeof val === 'object') {
        return '$gt' in val ? row[key] > val.$gt : row[key] <= val.$lte;
      }
      return row[key] === val;
    });
  }
  const collection = {
    async createIndex(...args) { indexes.push(args); },
    find(query) {
      let limit = Infinity;
      return {
        sort() { return this; },
        limit(n) { limit = n; return this; },
        async toArray() { return [...entries.values()].filter(row => matches(row, query)).slice(0, limit); },
      };
    },
    async replaceOne(query, replacement, { upsert }) {
      const row = entries.get(query._id);
      if (upsert && row && !matches(row, query)) {
        throw Object.assign(new Error('duplicate key'), { code: 11000, keyPattern: { _id: 1 } });
      }
      entries.set(query._id, replacement);
    },
    async findOneAndUpdate(query, { $set }) {
      const row = [...entries.values()].find(el => matches(el, query));
      if (!row) return null;
      Object.assign(row, $set);
      return row;
    },
    async deleteOne(query) {
      const row = [...entries.values()].find(el => matches(el, query));
      return { deletedCount: Number(Boolean(row && entries.delete(row._id))) };
    },
  };
  const clock = () => now;
  return { entries, indexes, collection, clock, setClock: value => { now = value; } };
}

describe('workspace memory lifetime and storage', () => {
  it('is inaccessible exactly at expiry despite the row still existing, and edits do not extend retention', async () => {
    const f = fixture();
    const store = createWorkspaceMemoryStore(f.collection, { clock: f.clock });
    await ensureWorkspaceMemoryIndexes(f.collection);
    expect(f.indexes[0]).toEqual([{ expires_at: 1 }, expect.objectContaining({ expireAfterSeconds: 0 })]);
    const note = await store.create(primary, 'Original');
    f.setClock(new Date(near.getTime() + MEMORY_TTL_MS - 1));
    const edited = await store.update(primary, note.id, 'Edited');
    expect(edited.expiresAt).toBe(note.expiresAt);
    f.setClock(new Date(near.getTime() + MEMORY_TTL_MS));
    expect(f.entries.size).toBe(1);
    expect(await store.list(primary)).toEqual([]);
    expect(await store.update(primary, note.id, 'Late')).toBeNull();
    expect(await store.remove(primary, note.id)).toBe(false);
    const newNote = await store.create(primary, 'Fresh');
    expect(f.entries.size).toBe(1);
    expect(newNote.id).not.toBe(note.id);
  });

  it('caps parallel creates account-wide and separates owners and workspaces', async () => {
    const f = fixture();
    const store = createWorkspaceMemoryStore(f.collection, { clock: f.clock });
    const writes = await Promise.allSettled(Array.from({ length: 40 }, (_, i) =>
      store.create(i % 2 ? primary : otherWorkspace, 'Note ' + i)));
    expect(writes.filter(item => item.status === 'fulfilled')).toHaveLength(MEMORY_ACTIVE_SLOTS);
    expect(writes.filter(item => item.status === 'rejected' && item.reason.code === 'MEMORY_LIMIT')).toHaveLength(8);
    const [note] = await store.list(primary);
    expect(await store.update(otherWorkspace, note.id, 'No')).toBeNull();
    const foreign = { ...primary, ownerId: second };
    expect(await store.remove(foreign, note.id)).toBe(false);
    expect(await store.list(foreign)).toEqual([]);
    await expect(store.create(foreign, 'é'.repeat(513))).rejects.toMatchObject({ code: 'INVALID_MEMORY_NOTE' });
    await expect(store.create(foreign, 'OK')).resolves.toMatchObject({ text: 'OK' });
  });
});

describe('workspace memory HTTP routes', () => {
  it('requires a web identity and hides a different owner’s note', async () => {
    const f = fixture();
    const app = Fastify({ logger: false });
    app.addHook('preHandler', async request => {
      const token = request.headers.authorization?.slice(7);
      const sessions = {
        first: { email: 'one@example.test', sessionVersion: 'v2', product: 'web' },
        second: { email: 'two@example.test', sessionClient: 'web' },
        staff: { email: 'one@example.test', sessionClient: 'admin-mobile' },
        support: { email: 'one@example.test', impersonated: true },
      };
      request.user = sessions[token];
    });
    const database = async () => ({
      collection: name => name === 'users' ? {
        findOne: async ({ email }) => ({ _id: email === 'one@example.test' ? first : second }),
      } : f.collection,
    });
    await app.register(workspaceMemoryRoutes, { database, clock: f.clock });
    try {
      const url = '/v1/workspaces/default/memory-notes';
      const req = (token, method = 'GET', extra = '', payload) =>
        app.inject({ method, url: url + extra, headers: token ? { authorization: 'Bearer ' + token } : {}, payload });
      expect((await req()).statusCode).toBe(401);
      expect((await req('staff')).statusCode).toBe(403);
      expect((await req('support')).statusCode).toBe(403);
      expect((await req('first', 'GET', '?token=not-used')).statusCode).toBe(401);
      expect((await req('first', 'POST', '', { text: 'hello', owner_id: second })).statusCode).toBe(400);
      const created = await req('first', 'POST', '', { text: 'private' });
      expect(created.statusCode).toBe(201);
      expect(created.headers['cache-control']).toBe('private, no-store');
      const { note } = created.json();
      expect((await req('second')).json()).toEqual({ notes: [] });
      expect((await req('second', 'PATCH', '/' + note.id, { text: 'intruder' })).statusCode).toBe(404);
      expect((await req('second', 'DELETE', '/' + note.id)).statusCode).toBe(404);
      expect((await req('first', 'DELETE', '/' + note.id)).statusCode).toBe(204);
      expect((await req('first')).json()).toEqual({ notes: [] });
    } finally {
      await app.close();
    }
  });
});
