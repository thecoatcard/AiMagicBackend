import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { Composio } from '@composio/core';
import { getDb } from '../db/client.js';
import { watchStreamDisconnect } from './streamCancellation.js';
import { compactComposioSearch, exactComposioSchema, isDiscoverableTool } from './composioDiscovery.js';
import { classifyComposioSchemaSignal, composioReliabilityShadow, recognizedComposioToolkit } from '../gateway/composioReliabilityShadow.js';
import { composioConnectShadow } from '../gateway/composioConnectShadow.js';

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
const exactSlug = /^[a-z][a-z0-9_-]{0,79}$/;
const markerPattern = /^[a-f0-9]{64}$/;
async function exactToolkit(session, toolkit) {
  const signal = AbortSignal.timeout(5_000);
  const seen = new Set();
  let cursor, match;
  for (let index = 0; index < 3; index++) {
    let page;
    try {
      page = await session.toolkits({ toolkits: [toolkit], limit: 2, ...(cursor ? { cursor } : {}) }, { signal, maxRetries: 0 });
    } catch (error) {
      if (signal.aborted) return null;
      throw error;
    }
    if (signal.aborted || !Array.isArray(page?.items)) return null;
    for (const item of page.items) {
      if (item?.slug !== toolkit) continue;
      if (match) return null;
      match = item;
    }
    cursor = page.cursor;
    if (cursor == null) {
      if (!match || (Number.isInteger(page.totalPages) && page.totalPages > index + 1)) return null;
      return match;
    }
    if (typeof cursor !== 'string' || !cursor || cursor.length > 1024 || seen.has(cursor)) return null;
    seen.add(cursor);
  }
  return null;
}
const SCHEMA_PROOF_TTL_MS = 120_000;
const schemaProofPattern = /^([1-9]\d{11,14})\.([a-f0-9]{64})$/;
function schemaProofMac(owner, tool, expiresAt) {
  return createHmac('sha256', config.jwtSecret).update(JSON.stringify(['composio-schema:v1', owner, tool, expiresAt])).digest('hex');
}
function schemaProof(owner, tool, now = Date.now()) {
  const expiresAt = now + SCHEMA_PROOF_TTL_MS;
  return `${expiresAt}.${schemaProofMac(owner, tool, expiresAt)}`;
}
function validSchemaProof(proof, owner, tool, now = Date.now()) {
  const match = typeof proof === 'string' && schemaProofPattern.exec(proof);
  if (!match) return false;
  const expiresAt = Number(match[1]);
  // Allow small clock skew between replicas, not arbitrarily future expiry.
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + SCHEMA_PROOF_TTL_MS + 5_000) return false;
  return timingSafeEqual(Buffer.from(match[2], 'hex'), Buffer.from(schemaProofMac(owner, tool, expiresAt), 'hex'));
}
function disconnectMarker(owner, toolkit, accountId) {
  return createHmac('sha256', config.jwtSecret).update(JSON.stringify(['composio-disconnect:v1', owner, toolkit, accountId])).digest('hex');
}
function readOnlyMetadata(metadata, tool) {
  const tags = Array.isArray(metadata.tags) ? metadata.tags : [];
  return tags.includes('readOnlyHint') && !tags.some(tag => ['createHint', 'updateHint', 'destructiveHint'].includes(tag))
    && !/(?:^|_)(?:CREATE|UPDATE|DELETE|REMOVE|SEND|POST|PUT|PATCH|WRITE|PUBLISH|ARCHIVE|REVOKE)(?:_|$)/.test(tool);
}

export async function composioRoutes(fastify, { client: injectedClient,
  reliabilityShadow = config.gatewayDecisionShadowEnabled ? composioReliabilityShadow : null,
  connectShadow = config.gatewayDecisionShadowEnabled ? composioConnectShadow : null } = {}) {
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

  async function withSession(request, reply, operation, { invalidate, metadataOnly } = {}) {
    const sdk = injectedClient ?? composio();
    let key, handle;
    try {
      const account = await accountFor(request.user.email);
      if (!account) return reply.code(401).send({ error: 'Account unavailable', code: 'UNAUTHORIZED' });
      if (metadataOnly) return await operation(account.userId);
      key = account.userId;
      handle = await load(key, account.sessions, sdk);
      const response = await operation(handle.session, key);
      if (invalidate && handles.get(key) === handle) handles.delete(key);
      return response;
    } catch (err) {
      // Re-open on the next request. Never replay an action with an uncertain outcome.
      if (handle && handles.get(key) === handle) handles.delete(key);
      return brokerFailure(request, reply, err);
    }
  }

  function brokerFailure(request, reply, err) {
    const status = composioStatus(err);
    request.log.error({ status, name: err?.name }, 'Composio request failed');
    if (status === 429 || /quota|limit exceeded/i.test(err?.message ?? ''))
      return reply.code(429).send({ error: 'Composio usage limit reached. Try again when the plan resets.', code: 'COMPOSIO_LIMIT' });
    return reply.code(502).send({ error: 'Composio is temporarily unavailable', code: 'COMPOSIO_ERROR' });
  }

  fastify.get('/v1/composio/toolkits', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const search = String(request.query?.search ?? '').slice(0, 100);
    const cursor = String(request.query?.cursor ?? '').slice(0, 300);
    return withSession(request, reply, async (session, owner) => {
      const page = await session.toolkits({ limit: 50, ...(search && { search }), ...(cursor && { cursor }) });
      return { items: page.items.map(({ slug, name, logo, isNoAuth, connection }) => {
        const accountId = connection?.connectedAccount?.id ?? null;
        const connectionState = toolkitConnectionState(isNoAuth, connection);
        return { slug, name, logo, isNoAuth, connected: !!connection?.isActive, accountId, connectionState,
          ...(connectionState === 'connected' && exactSlug.test(slug) && {
            disconnectMarker: disconnectMarker(owner, slug, accountId),
          }) };
      }), cursor: page.cursor ?? null, totalPages: page.totalPages };
    });
  });

  fastify.get('/v1/composio/toolkit-status', async (request, reply) => {
    const toolkit = request.query?.toolkit;
    if (typeof toolkit !== 'string' || !exactSlug.test(toolkit)) return reply.code(400).send({ error: 'Invalid toolkit' });
    reply.header('Cache-Control', 'private, no-store');
    return withSession(request, reply, async (session, owner) => {
      const unknown = { toolkit, connectionState: 'unknown' };
      const match = await exactToolkit(session, toolkit);
      if (!match) return unknown;
      const connectionState = toolkitConnectionState(match.isNoAuth, match.connection);
      try { connectShadow?.status({ owner, toolkit, state: connectionState, accountId: match.connection?.connectedAccount?.id }); }
      catch { /* A status read must not depend on shadow reporting. */ }
      return { toolkit, connectionState };
    });
  });

  fastify.get('/v1/composio/search', async (request, reply) => {
    const query = String(request.query?.q ?? '').trim().slice(0, 200);
    if (!query) return reply.code(400).send({ error: 'Search query required' });
    const compact = request.query?.view === 'compact';
    if (compact) reply.header('Cache-Control', 'private, no-store');
    const signal = watchStreamDisconnect(reply.raw, () => {});
    return withSession(request, reply, async (session, owner) => {
      if (signal.aborted) return;
      try {
        const result = await session.search({ query }, { signal, maxRetries: 0 });
        if (signal.aborted) return;
        if (!compact) return result;
        const catalogue = compactComposioSearch(result);
        return { ...catalogue, items: catalogue.items.map(item => ({ ...item, schemaProof: schemaProof(owner, item.tool) })) };
      } catch (error) { if (!signal.aborted) throw error; }
    });
  });

  fastify.get('/v1/composio/tool-schema', async (request, reply) => {
    const tool = request.query?.tool;
    if (!isDiscoverableTool(tool)) return reply.code(400).send({ error: 'Invalid tool' });
    reply.header('Cache-Control', 'private, no-store');
    const signal = watchStreamDisconnect(reply.raw, () => {});
    return withSession(request, reply, async (owner) => {
      if (signal.aborted) return;
      const discovery = request.headers['x-composio-schema-proof'];
      const discoveryRequired = () => reply.code(428).send({ error: 'Search for this action again before requesting its schema.', code: 'COMPOSIO_SCHEMA_DISCOVERY_REQUIRED' });
      if (!validSchemaProof(discovery, owner, tool)) return discoveryRequired();
      // This SDK endpoint retrieves catalogue metadata only: no connected account, user data or router session.
      const observe = status => {
        try {
          if (!status || !reliabilityShadow) return;
          const toolkit = recognizedComposioToolkit(tool);
          if (toolkit) reliabilityShadow.observe(toolkit, status);
        } catch { /* No effect on Composio discovery. */ }
      };
      try {
        const metadata = await (injectedClient ?? composio()).tools.getRawComposioToolBySlug(tool, undefined, { signal, maxRetries: 0 });
        if (!signal.aborted) {
          if (!validSchemaProof(discovery, owner, tool)) return discoveryRequired();
          observe('observed');
          return exactComposioSchema(tool, metadata);
        }
      } catch (error) {
        if (signal.aborted) return;
        observe(classifyComposioSchemaSignal(error));
        if (error?.name === 'ComposioToolNotFoundError' || error?.name === 'ComposioToolSchemaInvalidError') {
          return { tool, schemaStatus: 'unsupported' };
        }
        throw error;
      }
    }, { metadataOnly: true });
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
    return withSession(request, reply, async (session, owner) => {
      let link;
      try { link = await session.authorize(toolkit); }
      catch (error) {
        try {
          const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
          if (Number.isInteger(status) && status >= 400 && status < 600) connectShadow?.requested({ owner, toolkit, verdict: 'rejected' });
        } catch { /* Leave the original broker error unchanged. */ }
        throw error;
      }
      try { connectShadow?.requested({ owner, toolkit, receipt: link, verdict: 'issued' }); }
      catch { /* Never retry or change an authorization flow to obtain telemetry. */ }
      return { id: link.id, redirectUrl: link.redirectUrl, status: link.status };
    }, { invalidate: true });
  });

  // Slug-only clients must not be able to delete a different account than the one reviewed.
  fastify.post('/v1/composio/disconnect', async (_request, reply) =>
    reply.code(409).send({ error: 'Refresh or update the app to review the exact connection before disconnecting.', code: 'COMPOSIO_REVIEW_REQUIRED' }));

  // Versioned route so a new client cannot accidentally invoke an older slug-only handler.
  fastify.post('/v1/composio/disconnect-confirmed', async (request, reply) => {
    const { toolkit, disconnectMarker: expected } = request.body ?? {};
    const review = () => reply.code(409).send({ error: 'Could not confirm the same connection. Refresh and review it before disconnecting.', code: 'COMPOSIO_REVIEW_REQUIRED' });
    if (typeof toolkit !== 'string' || !exactSlug.test(toolkit) || typeof expected !== 'string' || !markerPattern.test(expected)) return review();
    return withSession(request, reply, async (session, owner) => {
      const item = await exactToolkit(session, toolkit);
      const state = item ? toolkitConnectionState(item.isNoAuth, item.connection) : 'unknown';
      if (state === 'disconnected') return { outcome: 'already-disconnected' };
      if (state !== 'connected') return review();
      const accountId = item.connection.connectedAccount.id;
      const actual = disconnectMarker(owner, toolkit, accountId);
      if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'))) return review();
      await (injectedClient ?? composio()).connectedAccounts.delete(accountId);
      return { outcome: 'removed-confirmed-connection' };
    }, { invalidate: true });
  });

  fastify.post('/v1/composio/execute', async (request, reply) => {
    const { tool, arguments: args, trustedVersion } = request.body ?? {};
    if (typeof tool !== 'string' || !toolSlug.test(tool) || !args || typeof args !== 'object' || Array.isArray(args))
      return reply.code(400).send({ error: 'Invalid tool request' });
    if (tool.startsWith('COMPOSIO_')) return reply.code(400).send({ error: 'Use the dedicated search and connect endpoints' });
    if (trustedVersion !== undefined && (typeof trustedVersion !== 'string' || trustedVersion.length > 80))
      return reply.code(400).send({ error: 'Invalid version' });
    // This SDK session.execute contract cannot pin or attest the executed tool version.
    // A metadata read before or after execution is not proof of the version invoked.
    if (trustedVersion !== undefined)
      return reply.code(409).send({ error: 'The executed action version cannot be guaranteed. Review it before running.', code: 'COMPOSIO_REVIEW_REQUIRED' });
    const signal = watchStreamDisconnect(reply.raw, () => {});
    return withSession(request, reply, async (session) => {
      if (signal.aborted) return;
      try {
        const result = await session.execute(tool, args, undefined, { signal, maxRetries: 0 });
        return { ...result, reviewedExecution: null }; // external data never grants review trust
      } catch (error) {
        if (signal.aborted) return;
        const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
        if ((status === 400 || status === 422) && error?.name === 'ComposioToolExecutionError') {
          // A provider rejection isn't an unavailable gateway. Never forward raw provider
          // messages or arguments, and never retry the action here.
          request.log.warn({ status, tool }, 'Composio rejected action');
          return reply.code(422).send({ error: 'Composio rejected this action', code: 'COMPOSIO_ACTION_REJECTED' });
        }
        throw error;
      }
    });
  });
}
