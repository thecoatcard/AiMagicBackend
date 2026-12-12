import { getDb } from '../db/client.js';
import {
  createWorkspaceMemoryStore,
  ensureWorkspaceMemoryIndexes,
  WorkspaceMemoryError,
} from '../db/workspaceMemory.js';

const COLLECTION = 'workspace_memory_notes';
const DEFAULT_ROUTE = '/v1/workspaces/default/memory-notes';

export async function initializeWorkspaceMemoryIndexes() {
  const db = await getDb();
  await ensureWorkspaceMemoryIndexes(db.collection(COLLECTION));
}

export async function workspaceMemoryRoutes(app, { database = getDb, clock } = {}) {
  async function resolveScope(request, reply) {
    reply.header('Cache-Control', 'private, no-store');
    const session = request.user;
    const hasBearer = /^Bearer \S+$/i.test(request.headers.authorization ?? '');
    if (!session?.email || !hasBearer || Object.hasOwn(request.query ?? {}, 'token')) {
      reply.code(401).send({ code: 'UNAUTHORIZED', error: 'A browser session is required' });
      return null;
    }
    const browser = session.sessionVersion === 'v2' ? session.product === 'web' : session.sessionClient === 'web';
    if (session.impersonated || !browser) {
      reply.code(403).send({ code: 'FORBIDDEN', error: 'This session cannot access private workspace memory' });
      return null;
    }
    const db = await database();
    const user = await db.collection('users').findOne({ email: session.email }, { projection: { _id: 1 } });
    if (!user?._id) {
      reply.code(401).send({ code: 'UNAUTHORIZED', error: 'Account unavailable' });
      return null;
    }
    return {
      scope: { ownerId: user._id.toString(), workspaceId: 'default' },
      store: createWorkspaceMemoryStore(db.collection(COLLECTION), { clock }),
    };
  }

  function wire(fn) {
    return async (request, reply) => {
      try {
        const access = await resolveScope(request, reply);
        if (!access) return reply;
        return await fn(access, request, reply);
      } catch (error) {
        if (error instanceof WorkspaceMemoryError) {
          return reply.code(error.code === 'MEMORY_LIMIT' ? 409 : 400)
            .send({ code: error.code, error: error.message });
        }
        // Do not log payloads or Mongo documents containing note text.
        request.log?.error?.('[workspace-memory] storage unavailable');
        return reply.code(503).send({ code: 'UNAVAILABLE', error: 'Workspace memory is unavailable' });
      }
    };
  }

  function bodyText(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).length !== 1 || !Object.hasOwn(body, 'text')) {
      throw new WorkspaceMemoryError('INVALID_MEMORY_NOTE', 'Only the text field is allowed');
    }
    return body.text;
  }

  function notFound(reply) {
    return reply.code(404).send({ code: 'NOT_FOUND', error: 'Note not found' });
  }

  app.get(DEFAULT_ROUTE, wire(async ({ scope, store }) => ({ notes: await store.list(scope) })));

  app.post(DEFAULT_ROUTE, { bodyLimit: 8_192 }, wire(async ({ scope, store }, { body }, reply) => {
    const note = await store.create(scope, bodyText(body));
    return reply.code(201).send({ note });
  }));

  app.patch(DEFAULT_ROUTE + '/:noteId', { bodyLimit: 8_192 }, wire(async ({ scope, store }, { body, params }, reply) => {
    const note = await store.update(scope, params.noteId, bodyText(body));
    return note ? { note } : notFound(reply);
  }));

  app.delete(DEFAULT_ROUTE + '/:noteId', wire(async ({ scope, store }, { params }, reply) =>
    await store.remove(scope, params.noteId) ? reply.code(204).send() : notFound(reply)));
}
