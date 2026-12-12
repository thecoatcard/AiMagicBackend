import { getDb } from '../db/client.js';
import { createMongoChatRunState, ensureChatRunStateIndexes } from '../db/chatRunState.js';

const RUN_URL = '/v1/chat/runs/:runId';
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CANCELLING = new Set(['cancel_requested', 'cancelled']);
const CANCELLABLE = new Set(['queued', 'running']);

function notFound(reply) {
  return reply.code(404).send({ error: 'Run not found', code: 'NOT_FOUND' });
}

export async function chatRunStatusRoutes(fastify) {
  let prepared;
  async function storeFor(db) {
    if (!prepared) {
      const collection = db.collection('chat_runs');
      prepared = ensureChatRunStateIndexes(collection).then(() => createMongoChatRunState(collection)).catch((error) => {
        prepared = undefined;
        throw error;
      });
    }
    return prepared;
  }

  // Guard before the parent auth hook: never allow legacy query credentials.
  fastify.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (Object.keys(request.query ?? {}).length) {
      return reply.code(400).send({ error: 'Query parameters are not accepted', code: 'INVALID_REQUEST' });
    }
    if (typeof request.headers.authorization !== 'string' || !request.headers.authorization.startsWith('Bearer ')) {
      return reply.code(401).send({ error: 'Bearer authentication required', code: 'UNAUTHORIZED' });
    }
  });

  async function scoped(request, reply, operation) {
    const user = request.user;
    // The production Next BFF cookie is a verified installation token from
    // the first-party web exchange. Native products do not qualify.
    const isWeb = user?.sessionVersion === 'v2'
      ? user.product === 'web' && typeof user.installationId === 'string' && user.installationId.length > 0
      : Boolean(user?.sessionId) && user.sessionClient === 'web';
    if (!isWeb || user.impersonated || user.supportSession || typeof user.email !== 'string') {
      return reply.code(403).send({ error: 'Account session required', code: 'FORBIDDEN' });
    }
    if (!RUN_ID.test(request.params.runId) || request.body !== undefined) {
      return reply.code(400).send({ error: 'Invalid run request', code: 'INVALID_REQUEST' });
    }
    try {
      const db = await getDb();
      // No shared/user-selectable workspaces in this slice. Use the immutable
      // account record identity, never an email hash, role or client identifier.
      const account = await db.collection('users').findOne(
        { email: user.email, status: { $ne: 'blocked' } },
        { projection: { _id: 1 }, readPreference: 'primary' },
      );
      const id = account?._id?.toHexString?.();
      if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id)) return notFound(reply);
      const scope = { userId: id, workspaceId: 'private-web-chat-v1' };
      return await operation(await storeFor(db), scope, request.params.runId);
    } catch {
      return reply.code(503).send({ error: 'Run status unavailable', code: 'UNAVAILABLE' });
    }
  }

  fastify.get(RUN_URL, { exposeHeadRoute: false }, (request, reply) => scoped(request, reply, async (store, scope, id) => {
    const receipt = await store.get(scope, id);
    return receipt ?? notFound(reply);
  }));

  fastify.post(RUN_URL + '/cancel', { bodyLimit: 512 }, (request, reply) => scoped(request, reply, async (store, scope, id) => {
    // Replay success after an earlier cancellation, including cancellation
    // acknowledgement by a future worker. A CAS race never overwrites a winner.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const receipt = await store.get(scope, id);
      if (!receipt) return notFound(reply);
      if (CANCELLING.has(receipt.state)) return receipt;
      if (receipt.state === 'expired') return reply.code(410).send({ error: 'Run expired', code: 'RUN_EXPIRED' });
      if (!CANCELLABLE.has(receipt.state)) break;
      const next = await store.transition(scope, id, { command: 'cancel', expectedRevision: receipt.revision });
      if (next.outcome === 'applied') return next.receipt;
      if (next.outcome === 'expired') return reply.code(410).send({ error: 'Run expired', code: 'RUN_EXPIRED' });
      if (next.outcome === 'not_found') return notFound(reply);
    }
    return reply.code(409).send({ error: 'Run could not be cancelled', code: 'CANCEL_CONFLICT' });
  }));
}
