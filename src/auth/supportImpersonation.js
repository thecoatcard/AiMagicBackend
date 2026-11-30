import { createHash, randomBytes, randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { getUser } from '../db/users.js';
import { getRedis } from '../redis/client.js';

const GRANT_TTL_SECONDS = 60;
const ACCESS_TTL_SECONDS = 15 * 60;
const GRANT_PREFIX = 'auth:support-grant:';
const SESSION_PREFIX = 'auth:support-session:';
const CONSUME_GRANT_LUA = `
  local value = redis.call('GET', KEYS[1])
  if value then redis.call('DEL', KEYS[1]) end
  return value
`;

function grantKey(grant) {
  return `${GRANT_PREFIX}${createHash('sha256').update(grant).digest('hex')}`;
}

function allowedOrigin(origin) {
  return Boolean(origin && (config.corsOrigins || [config.frontendUrl]).includes(origin));
}

export async function isAccountSessionActive(email, sessionId) {
  if (!email || !sessionId) return false;
  return Boolean(await getRedis().zscore(`sessions:v2:${email}`, sessionId));
}

export async function isSupportSessionActive(sessionId) {
  if (!sessionId) return false;
  return (await getRedis().get(`${SESSION_PREFIX}${sessionId}`)) === '1';
}

export async function revokeSupportSession(sessionId) {
  if (!sessionId) return;
  await getRedis().del(`${SESSION_PREFIX}${sessionId}`);
}

export async function createSupportGrant({ actorEmail, actorSessionId, targetEmail, tabNonce, origin }) {
  if (!allowedOrigin(origin) || !actorSessionId || !tabNonce) return null;
  const [actor, target, sessionActive] = await Promise.all([
    getUser(actorEmail),
    getUser(targetEmail),
    isAccountSessionActive(actorEmail, actorSessionId),
  ]);
  const actorIsOwner = actor?.role === 'owner' || actorEmail === config.ownerEmail;
  if (!actor || actor.status !== 'active' || !actorIsOwner || !target || target.status !== 'active' || !sessionActive) return null;

  const grant = randomBytes(32).toString('base64url');
  const value = JSON.stringify({ actorEmail, actorSessionId, targetEmail, tabNonce, origin });
  const stored = await getRedis().set(grantKey(grant), value, 'EX', GRANT_TTL_SECONDS, 'NX');
  if (stored !== 'OK') return null;
  return { grant, expires_in: GRANT_TTL_SECONDS };
}

export async function exchangeSupportGrant({ grant, tabNonce, origin }) {
  if (!allowedOrigin(origin) || !grant || !tabNonce) return null;
  const raw = await getRedis().eval(CONSUME_GRANT_LUA, 1, grantKey(grant));
  if (!raw) return null;
  const record = JSON.parse(raw);
  if (record.origin !== origin || record.tabNonce !== tabNonce) return null;

  const [actor, target, sessionActive] = await Promise.all([
    getUser(record.actorEmail),
    getUser(record.targetEmail),
    isAccountSessionActive(record.actorEmail, record.actorSessionId),
  ]);
  const actorIsOwner = actor?.role === 'owner' || record.actorEmail === config.ownerEmail;
  if (!actor || actor.status !== 'active' || !actorIsOwner || !target || target.status !== 'active' || !sessionActive) return null;

  const sessionId = randomUUID();
  const stored = await getRedis().set(`${SESSION_PREFIX}${sessionId}`, '1', 'EX', ACCESS_TTL_SECONDS, 'NX');
  if (stored !== 'OK') return null;
  const token = jwt.sign({
    email: record.targetEmail,
    role: target.role || 'user',
    impersonated: true,
    impersonator: record.actorEmail,
    impersonatorSessionId: record.actorSessionId,
    supportSession: true,
    jti: sessionId,
  }, config.jwtSecret, { expiresIn: ACCESS_TTL_SECONDS });
  return { token, expires_in: ACCESS_TTL_SECONDS, impersonating: record.targetEmail, actorEmail: record.actorEmail };
}
