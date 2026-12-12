import { ObjectId } from 'mongodb';
import { authenticate } from '../auth/middleware.js';
import { ProjectScopeCreationError } from '../db/privateProjectScopeCreation.js';

const PROJECTS = '/v1/workspaces/projects';
const INSTALLATION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const WEB_BEARER = /^Bearer [A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){2}$/;

function verifiedWeb(session) {
  return session?.sessionVersion === 'v2' && session.product === 'web' &&
    !session.impersonated && !session.supportSession &&
    typeof session.email === 'string' && session.email.length <= 320 && /^[^\s@]+@[^\s@]+$/.test(session.email) &&
    typeof session.installationId === 'string' && INSTALLATION_ID.test(session.installationId);
}

/**
 * Only call with the output of real gateway authentication. The immutable
 * binding must have been issued by trusted server code after fresh verified
 * sign-in, never written from a request or backfilled from the current email.
 */
export async function resolveBoundPrivateProjectAccount(db, session) {
  if (!verifiedWeb(session)) return null;
  const exactInstallation = {
    installation_id: session.installationId, account_email: session.email,
    product: 'web', platform: 'web', state: 'active', revoked_at: null,
  };
  const installation = await db.collection('installations').findOne(exactInstallation, {
    projection: { _id: 0, installation_id: 1, account_email: 1, product: 1, platform: 1,
      state: 1, revoked_at: 1, project_account_id: 1 },
  });
  if (!installation || Object.entries(exactInstallation).some(([key, value]) => installation[key] !== value) ||
      !(installation.project_account_id instanceof ObjectId)) return null;

  const account = await db.collection('users').findOne({
    _id: installation.project_account_id, email: session.email, status: 'active',
  }, { projection: { _id: 1, email: 1, status: 1 } });
  return account?._id instanceof ObjectId && account._id.equals(installation.project_account_id) &&
    account.email === session.email && account.status === 'active' ? account._id : null;
}

function replyError(reply, status, code, error) {
  return reply.code(status).send({ code, error });
}

/**
 * Unmounted experiment. Do not add to the server startup until trusted
 * issuance/refresh binding exists and has independently passed review.
 */
export async function privateProjectWorkspaceRoutes(app, { enabled, database, reader, writer } = {}) {
  if (enabled !== true) return;
  if (typeof database !== 'function' || typeof reader?.list !== 'function' || typeof writer?.create !== 'function') {
    throw new TypeError('Private project workspace dependencies are not ready');
  }
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (request.url.includes('?') || request.headers['x-aimagic-workspace-account'] !== undefined ||
        request.headers['x-workspace-id'] !== undefined || request.headers['x-owner-id'] !== undefined) {
      return replyError(reply, 400, 'INVALID', 'Do not supply workspace or account selectors');
    }
    if (!WEB_BEARER.test(request.headers.authorization ?? '')) {
      return replyError(reply, 401, 'UNAUTHORIZED', 'A verified web session is required');
    }
    if (request.method === 'GET' &&
        (Number(request.headers['content-length'] ?? 0) > 0 || request.headers['transfer-encoding'])) {
      return replyError(reply, 400, 'INVALID', 'List does not accept a body');
    }
  });

  function scoped(operation) {
    return async (request, reply) => {
      if (!verifiedWeb(request.user)) {
        return replyError(reply, 403, 'FORBIDDEN', 'This session cannot access private projects');
      }
      try {
        const accountId = await resolveBoundPrivateProjectAccount(await database(), request.user);
        if (!accountId) return replyError(reply, 401, 'UNAUTHORIZED', 'A verified web session is required');
        return await operation(accountId, request, reply);
      } catch (error) {
        if (error instanceof ProjectScopeCreationError) {
          if (error.code === 'PROJECT_LIMIT') return replyError(reply, 409, error.code, error.message);
          if (error.code === 'INVALID_NAME') return replyError(reply, 400, error.code, error.message);
        }
        // Do not expose or record project display names, account IDs, or driver errors.
        request.log?.error?.('[private-project-workspaces] unavailable');
        return replyError(reply, 503, 'UNAVAILABLE', 'Private projects are unavailable');
      }
    };
  }

  app.get(PROJECTS, { exposeHeadRoute: false, preHandler: authenticate },
    scoped(async accountId => ({ workspaces: await reader.list({ accountId }) })));

  app.post(PROJECTS, { bodyLimit: 1024, preHandler: authenticate },
    scoped(async (accountId, request, reply) => {
      const body = request.body;
      if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json' ||
          !body || typeof body !== 'object' || Array.isArray(body) ||
          Object.keys(body).length !== 1 || !Object.hasOwn(body, 'displayName')) {
        return replyError(reply, 400, 'INVALID', 'Only a JSON displayName is allowed');
      }
      const workspace = await writer.create({ accountId, displayName: body.displayName });
      return reply.code(201).send({ workspace });
    }));
}
