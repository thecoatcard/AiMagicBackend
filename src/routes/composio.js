import { Composio } from '@composio/core';
import { getDb } from '../db/client.js';

let client;
function composio() {
  if (!process.env.COMPOSIO_API_KEY) return null;
  return client ??= new Composio({ apiKey: process.env.COMPOSIO_API_KEY });
}

async function accountFor(email) {
  const db = await getDb();
  const user = await db.collection('users').findOne({ email }, { projection: { _id: 1 } });
  if (!user) return null;
  return { userId: `aimagic_${user._id.toString()}`, sessions: db.collection('composio_sessions') };
}

function composioStatus(error) {
  for (const value of [error?.status, error?.statusCode, error?.response?.status]) {
    const status = typeof value === 'string' && /^\d{3}$/.test(value) ? Number(value) : value;
    if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
  }
}

async function openSession(sessions, userId, sdk, saved) {
  if (saved?.sessionId) {
    try { return await sdk.use(saved.sessionId); }
    catch (err) { if (composioStatus(err) !== 404) throw err; }
  }
  const created = await sdk.create(userId);
  await sessions.updateOne({ _id: userId }, { $set: { sessionId: created.id, updatedAt: new Date() } }, { upsert: true });
  return created;
}

const slug = /^[a-z][a-z0-9_-]{0,79}$/i;
const toolSlug = /^[A-Z][A-Z0-9_]{1,119}$/;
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

  // Share setup per account in this server process, not operation results or trust decisions.
  // The flight includes the DB read and write so an older saved value cannot race a creation.
  const handles = new Map();
  const pending = new Map();
  function load(userId, sessions, sdk) {
    const active = pending.get(userId);
    if (active) return active;
    const setup = (async () => {
      const saved = await sessions.findOne({ _id: userId });
      const previous = handles.get(userId);
      if (previous && previous.expires > Date.now() && previous.session.id === saved?.sessionId) return previous;
      handles.delete(userId);
      const session = await openSession(sessions, userId, sdk, saved);
      const entry = { session, expires: Date.now() + 30_000 };
      if (handles.size >= 256) handles.delete(handles.keys().next().value);
      handles.set(userId, entry);
      return entry;
    })().finally(() => pending.delete(userId));
    pending.set(userId, setup);
    return setup;
  }

  async function withSession(request, reply, operation, { metadataTool, invalidate, metadataOnly } = {}) {
    const sdk = injectedClient ?? composio();
    let key, handle;
    try {
      const account = await accountFor(request.user.email);
      if (!account) return reply.code(401).send({ error: 'Account unavailable', code: 'UNAUTHORIZED' });
      if (metadataOnly) return await operation();
      key = account.userId;
      const [entry, metadata] = await Promise.all([
        load(key, account.sessions, sdk).then(value => (handle = value)),
        metadataTool ? sdk.tools.getRawComposioToolBySlug(metadataTool) : undefined,
      ]);
      const response = await operation(entry.session, metadata);
      if (invalidate && handles.get(key) === handle) handles.delete(key);
      return response;
    } catch (err) {
      // Re-open on the next request. Never replay an action with an uncertain outcome.
      if (handle && handles.get(key) === handle) handles.delete(key);
      const status = composioStatus(err);
      request.log.error({ status, name: err?.name }, 'Composio request failed');
      if (status === 401)
        return reply.code(502).send({ error: 'Composio authentication failed', code: 'COMPOSIO_AUTH' });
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
      return { items: page.items.map(({ slug, name, logo, isNoAuth, connection }) => ({ slug, name, logo, isNoAuth, connected: !!connection?.isActive, accountId: connection?.connectedAccount?.id ?? null })), cursor: page.cursor ?? null, totalPages: page.totalPages };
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
    }, { metadataOnly: true });
  });

  fastify.post('/v1/composio/connect', async (request, reply) => {
    const toolkit = request.body?.toolkit;
    if (typeof toolkit !== 'string' || !slug.test(toolkit)) return reply.code(400).send({ error: 'Invalid toolkit' });
    return withSession(request, reply, async (session) => {
      const link = await session.authorize(toolkit);
      return { id: link.id, redirectUrl: link.redirectUrl, status: link.status };
    }, { invalidate: true });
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
    }, { invalidate: true });
  });

  fastify.post('/v1/composio/execute', async (request, reply) => {
    const { tool, arguments: args, trustedVersion } = request.body ?? {};
    if (typeof tool !== 'string' || !toolSlug.test(tool) || !args || typeof args !== 'object' || Array.isArray(args))
      return reply.code(400).send({ error: 'Invalid tool request' });
    if (tool.startsWith('COMPOSIO_')) return reply.code(400).send({ error: 'Use the dedicated search and connect endpoints' });
    if (trustedVersion !== undefined && (typeof trustedVersion !== 'string' || trustedVersion.length > 80))
      return reply.code(400).send({ error: 'Invalid version' });
    return withSession(request, reply, async (session, metadata) => {
      if (trustedVersion) {
        if (metadata.version !== trustedVersion || !readOnlyMetadata(metadata, tool))
          return reply.code(409).send({ error: 'This action changed. Review it again before execution.', code: 'COMPOSIO_REVIEW_REQUIRED' });
      }
      return session.execute(tool, args);
    }, { metadataTool: trustedVersion ? tool : undefined });
  });
}
