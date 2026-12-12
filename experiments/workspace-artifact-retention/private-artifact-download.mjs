import { RETENTION_THRESHOLD_BYTES } from './temporary-artifact-service.mjs';

const ID = /^[A-Za-z0-9_-]{1,128}(?![\s\S])/;
const FILENAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.(txt|md|json)(?![\s\S])/i;
const RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\./i;
const validId = value => typeof value === 'string' && ID.test(value);
const miss = reply => reply.code(404).send({ error: 'Workspace file not found' });
const disabled = reply => reply.code(503).send({ error: 'Workspace file service unavailable' });

// Current users collection uses Mongo ObjectIds. Never create or repair an account here.
export function createExactAccountIdResolver(users) {
  if (typeof users?.find !== 'function') throw new Error('Account lookup unavailable');
  return async email => {
    if (typeof email !== 'string' || !email || email.length > 320) return null;
    const usersFound = await users.find({ email }, {
      projection: { _id: 1, email: 1, status: 1 },
      collation: { locale: 'simple' },
      limit: 2,
    }).toArray();
    const account = usersFound[0];
    if (usersFound.length !== 1 || account.email !== email || account.status === 'blocked' ||
        account._id?._bsontype !== 'ObjectId') return null;
    const id = account._id.toHexString();
    return /^[a-f0-9]{24}(?![\s\S])/.test(id) ? id : null;
  };
}

// Review-only, unregistered by the app. Inject src/auth/middleware.js authenticate and a
// verified server-owned scope resolver at bootstrap; never use request parameters as scope.
export async function registerPrivateArtifactDownload(app, {
  enabled = false, authenticate, resolveAccountId, resolvePrivateWorkspaceId, storage, now = Date.now,
} = {}) {
  if (enabled !== true) return false;
  if (typeof authenticate !== 'function' || typeof resolveAccountId !== 'function' ||
      typeof resolvePrivateWorkspaceId !== 'function' ||
      typeof storage?.download !== 'function' || typeof now !== 'function') {
    throw new Error('Private artifact download dependencies unavailable');
  }

  app.get('/v1/workspace-artifacts/:artifactId/download', { exposeHeadRoute: false, async preHandler(request, reply) {
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Content-Type-Options', 'nosniff');
    if (Object.keys(request.query ?? {}).length > 0 ||
        typeof request.headers.authorization !== 'string' ||
        !/^Bearer [A-Za-z0-9._-]+(?![\s\S])/.test(request.headers.authorization)) {
      return reply.code(401).send({ error: 'Normal web session required' });
    }
    return authenticate(request, reply);
  } }, async (request, reply) => {
    const { user, params: { artifactId } } = request;
    const normalV2Web = user?.sessionVersion === 'v2' && user.product === 'web' &&
      validId(user.installationId);
    const normalLegacyWeb = !user?.sessionVersion && user?.sessionClient === 'web' &&
      validId(user.sessionId);
    if ((!normalV2Web && !normalLegacyWeb) || user.impersonated || user.supportSession ||
        user.isSupportSession || typeof user.email !== 'string' || !user.email) {
      return reply.code(403).send({ error: 'Normal web session required' });
    }
    if (!validId(artifactId)) return miss(reply);
    try {
      const ownerId = await resolveAccountId(user.email);
      if (!validId(ownerId)) return miss(reply);
      const workspaceId = await resolvePrivateWorkspaceId(ownerId);
      if (!validId(workspaceId)) return miss(reply);
      const { artifact, bytes } = await storage.download({ ownerId }, workspaceId, artifactId);
      const name = artifact?.filename;
      if (artifact?.id !== artifactId || artifact?.workspaceId !== workspaceId ||
          typeof name !== 'string' || !FILENAME.test(name) || RESERVED.test(name) ||
          !Number.isSafeInteger(artifact.expiresAt) || artifact.expiresAt <= now() ||
          !Buffer.isBuffer(bytes) || bytes.byteLength === 0 || bytes.byteLength >= RETENTION_THRESHOLD_BYTES ||
          bytes.byteLength !== artifact.byteLength) return miss(reply);
      // Avoid leaking auth metadata, object fingerprints, content, or signed links.
      reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
      reply.header('Content-Disposition', 'attachment; filename="' + name + '"');
      return reply.type('application/octet-stream').send(bytes);
    } catch (error) {
      if (error?.status === 404) return miss(reply);
      return disabled(reply);
    }
  });
  return true;
}
