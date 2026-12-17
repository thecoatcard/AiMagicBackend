import { Composio } from '@composio/core';
import { getDb } from '../db/client.js';

let client;
function composio() {
  if (!process.env.COMPOSIO_API_KEY) return null;
  return client ??= new Composio({ apiKey: process.env.COMPOSIO_API_KEY });
}

async function sessionFor(email, sdk) {
  const db = await getDb();
  const user = await db.collection('users').findOne({ email }, { projection: { _id: 1 } });
  if (!user) return null;
  const userId = `aimagic_${user._id.toString()}`;
  const sessions = db.collection('composio_sessions');
  const saved = await sessions.findOne({ _id: userId });
  if (saved?.sessionId) {
    try { return await sdk.use(saved.sessionId); }
    catch (err) { if (err?.status !== 404 && err?.statusCode !== 404) throw err; }
  }
  const created = await sdk.create(userId);
  await sessions.updateOne({ _id: userId }, { $set: { sessionId: created.id, updatedAt: new Date() } }, { upsert: true });
  return created;
}

const slug = /^[a-z][a-z0-9_-]{0,79}$/i;
const toolSlug = /^[A-Z][A-Z0-9_]{1,119}$/;

function toolkitConnectionState(isNoAuth, connection) {
  if (isNoAuth === true) return 'no-auth';
  if (isNoAuth !== false || typeof connection?.isActive !== 'boolean') return 'unknown';
  const account = connection.connectedAccount;
  if (account == null) return connection.isActive ? 'unknown' : 'disconnected';
  if (typeof account.id !== 'string' || !account.id.trim() || typeof account.status !== 'string') return 'unknown';
  if (account.status === 'ACTIVE') return connection.isActive ? 'connected' : 'unknown';
  if (connection.isActive) return 'unknown';
  if (['INITIALIZING', 'INITIATED'].includes(account.status)) return 'pending';
  if (['FAILED', 'EXPIRED', 'INACTIVE', 'REVOKED'].includes(account.status)) return 'disconnected';
  return 'unknown';
}
function readOnlyMetadata(metadata, tool) {
  const tags = Array.isArray(metadata.tags) ? metadata.tags : [];
  return tags.includes('readOnlyHint') && !tags.some(tag => ['createHint', 'updateHint', 'destructiveHint'].includes(tag))
    && !/(?:^|_)(?:CREATE|UPDATE|DELETE|REMOVE|SEND|POST|PUT|PATCH|WRITE|PUBLISH|ARCHIVE|REVOKE)(?:_|$)/.test(tool);
}

export async function composioRoutes(fastify, { client: injectedClient } = {}) {
  fastify.addHook('preHandler', async (request, reply) => {
    if (request.user?.impersonated || request.user?.sessionClient === 'admin-mobile')
      return reply.code(403).send({ error: 'This session cannot use Composio', code: 'FORBIDDEN' });
    if (!injectedClient && !composio())
      return reply.code(503).send({ error: 'Composio is not configured', code: 'COMPOSIO_UNAVAILABLE' });
  });

  async function withSession(request, reply, operation) {
    try {
      const session = await sessionFor(request.user.email, injectedClient ?? composio());
      if (!session) return reply.code(401).send({ error: 'Account unavailable', code: 'UNAUTHORIZED' });
      return await operation(session);
    } catch (err) {
      const status = Number(err?.status ?? err?.statusCode ?? err?.response?.status);
      request.log.error({ status: Number.isFinite(status) ? status : undefined, name: err?.name }, 'Composio request failed');
      if (status === 429 || /quota|limit exceeded/i.test(err?.message ?? ''))
        return reply.code(429).send({ error: 'Composio usage limit reached. Try again when the plan resets.', code: 'COMPOSIO_LIMIT' });
      return reply.code(502).send({ error: 'Composio is temporarily unavailable', code: 'COMPOSIO_ERROR' });
    }
  }

  fastify.get('/v1/composio/toolkits', async (request, reply) => {
    const search = String(request.query?.search ?? '').slice(0, 100);
    const cursor = String(request.query?.cursor ?? '').slice(0, 300);
    return withSession(request, reply, async (session) => {
      const page = await session.toolkits({ limit: 50, ...(search && { search }), ...(cursor && { cursor }) });
      return { items: page.items.map(({ slug, name, logo, isNoAuth, connection }) => ({ slug, name, logo, isNoAuth, connected: !!connection?.isActive, accountId: connection?.connectedAccount?.id ?? null, connectionState: toolkitConnectionState(isNoAuth, connection) })), cursor: page.cursor ?? null, totalPages: page.totalPages };
    });
  });

  fastify.get('/v1/composio/toolkit-status', async (request, reply) => {
    const toolkit = request.query?.toolkit;
    if (typeof toolkit !== 'string' || !/^[a-z][a-z0-9_-]{0,79}$/.test(toolkit)) return reply.code(400).send({ error: 'Invalid toolkit' });
    reply.header('Cache-Control', 'private, no-store');
    return withSession(request, reply, async (session) => {
      const unknown = { toolkit, connectionState: 'unknown' };
      const signal = AbortSignal.timeout(5_000);
      const seen = new Set();
      let cursor, match;
      for (let index = 0; index < 3; index++) {
        let page;
        try {
          page = await session.toolkits({ toolkits: [toolkit], limit: 2, ...(cursor ? { cursor } : {}) }, { signal, maxRetries: 0 });
        } catch (error) {
          if (signal.aborted) return unknown;
          throw error;
        }
        if (signal.aborted || !Array.isArray(page?.items)) return unknown;
        for (const item of page.items) {
          if (item?.slug !== toolkit) continue;
          if (match) return unknown;
          match = item;
        }
        cursor = page.cursor;
        if (cursor == null) {
          if (!match || (Number.isInteger(page.totalPages) && page.totalPages > index + 1)) return unknown;
          return { toolkit, connectionState: toolkitConnectionState(match.isNoAuth, match.connection) };
        }
        if (typeof cursor !== 'string' || !cursor || cursor.length > 1024 || seen.has(cursor)) return unknown;
        seen.add(cursor);
      }
      return unknown;
    });
  });

  fastify.get('/v1/composio/search', async (request, reply) => {
    const query = String(request.query?.q ?? '').trim().slice(0, 200);
    if (!query) return reply.code(400).send({ error: 'Search query required' });
    return withSession(request, reply, (session) => session.search({ query }));
  });

  fastify.get('/v1/composio/tool-meta', async (request, reply) => {
    const tool = request.query?.tool;
    if (typeof tool !== 'string' || !toolSlug.test(tool) || tool.startsWith('COMPOSIO_'))
      return reply.code(400).send({ error: 'Invalid tool' });
    return withSession(request, reply, async () => {
      const metadata = await (injectedClient ?? composio()).tools.getRawComposioToolBySlug(tool);
      return { tool, version: metadata.version ?? null, readOnly: readOnlyMetadata(metadata, tool) };
    });
  });

  fastify.post('/v1/composio/connect', async (request, reply) => {
    const toolkit = request.body?.toolkit;
    if (typeof toolkit !== 'string' || !slug.test(toolkit)) return reply.code(400).send({ error: 'Invalid toolkit' });
    return withSession(request, reply, async (session) => {
      const link = await session.authorize(toolkit);
      return { id: link.id, redirectUrl: link.redirectUrl, status: link.status };
    });
  });

  fastify.post('/v1/composio/disconnect', async (request, reply) => {
    const toolkit = request.body?.toolkit;
    if (typeof toolkit !== 'string' || !slug.test(toolkit)) return reply.code(400).send({ error: 'Invalid toolkit' });
    return withSession(request, reply, async (session) => {
      const page = await session.toolkits({ toolkits: [toolkit], limit: 1 });
      const item = page.items.find((entry) => entry.slug === toolkit);
      const accountId = item?.connection?.connectedAccount?.id;
      if (!item?.connection?.isActive || !accountId) return reply.code(404).send({ error: 'Connection not found' });
      await (injectedClient ?? composio()).connectedAccounts.delete(accountId);
      return { disconnected: true };
    });
  });

  fastify.post('/v1/composio/execute', async (request, reply) => {
    const { tool, arguments: args, trustedVersion } = request.body ?? {};
    if (typeof tool !== 'string' || !toolSlug.test(tool) || !args || typeof args !== 'object' || Array.isArray(args))
      return reply.code(400).send({ error: 'Invalid tool request' });
    if (tool.startsWith('COMPOSIO_')) return reply.code(400).send({ error: 'Use the dedicated search and connect endpoints' });
    if (trustedVersion !== undefined && (typeof trustedVersion !== 'string' || trustedVersion.length > 80))
      return reply.code(400).send({ error: 'Invalid version' });
    return withSession(request, reply, async (session) => {
      if (trustedVersion) {
        const metadata = await (injectedClient ?? composio()).tools.getRawComposioToolBySlug(tool);
        if (metadata.version !== trustedVersion || !readOnlyMetadata(metadata, tool))
          return reply.code(409).send({ error: 'This action changed. Review it again before execution.', code: 'COMPOSIO_REVIEW_REQUIRED' });
      }
      return session.execute(tool, args);
    });
  });
}
