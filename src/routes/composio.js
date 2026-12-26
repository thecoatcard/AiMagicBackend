import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { config } from '../config.js';
import { requireOwner } from '../auth/roles.js';
import { validateInstallationAccessToken } from '../auth/v2Session.js';
import { validConnectionPrincipal } from './composioConnectionAttempts.js';
import { Composio } from '@composio/core';
import { knownRead, knownMutation, verifiedLegacyRead, verifiedReadContract } from '../services/composioActionPolicy.js';
import { getDb } from '../db/client.js';
import { verifyReadOnlyConnectIngress } from '../services/readOnlyProjectConnection.js';
import { watchStreamDisconnect } from './streamCancellation.js';
import { compactComposioSearch, exactComposioSchema, isDiscoverableTool, explicitReadDiscovery, scopedReadCatalogue } from './composioDiscovery.js';
import { classifyComposioSchemaSignal, composioReliabilityShadow, recognizedComposioToolkit } from '../gateway/composioReliabilityShadow.js';
import { composioConnectShadow } from '../gateway/composioConnectShadow.js';
import { createCatalogueCache } from './composioCatalogueCache.js';
import { resolveVerifiedConnection, resolveVerifiedConnections, hasMutationConnectionProof, composioSessionId, scopeMismatch, assertPrivateSessionIdentity,
  assertPrivateSession, toolkitConnectionState, exactToolkit, exactSlug, validToolkitCursor, isPrivateProviderAccount } from './composioConnectionProof.js';

let client;
function composio() {
  if (!process.env.COMPOSIO_API_KEY) return null;
  return client ??= new Composio({ apiKey: process.env.COMPOSIO_API_KEY });
}

const SETUP_TIMEOUT_MS = 10_000;
const SESSION_WRITE = { writeConcern: { w: 'majority' }, timeoutMS: 5000 };
const SESSION_READ = { readPreference: 'primary', readConcern: { level: 'majority' }, timeoutMS: 5000 };

const CLAIM_ERROR_REASONS = new Set([
  'provider_timeout',
  'provider_error',
  'missing_session_id',
  'scope_mismatch',
  'instant_enabled',
  'instant_policy_unknown',
  'policy_refresh_failed',
  'checkpoint_failed',
  'persist_failed',
]);

function classifyClaimError(err) {
  if (err?.scopeReason === 'instant_enabled') return 'instant_enabled';
  if (err?.scopeReason === 'instant_policy_unknown') return 'instant_policy_unknown';
  if (err?.scopeReason === 'legacy_policy_migration_unconfirmed') return 'policy_refresh_failed';
  if (err?.code === 'COMPOSIO_ACCOUNT_SCOPE_MISMATCH') return 'scope_mismatch';
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError' || /timeout|aborted/i.test(err?.message ?? '')) return 'provider_timeout';
  return 'provider_error';
}

function claimReference(owner, claimId) {
  if (typeof claimId !== 'string' || !claimId || typeof owner !== 'string' || !owner) return null;
  return createHmac('sha256', config.jwtSecret)
    .update(JSON.stringify(['composio-claim-ref:v1', owner, claimId]))
    .digest('hex')
    .slice(0, 16);
}

function sessionSetupPending(claim, { claimId = claim?.id, owner } = {}) {
  const active = claim?.startedAt instanceof Date && Date.now() - claim.startedAt.getTime() <= 2 * SETUP_TIMEOUT_MS;
  const claimRef = claimReference(owner, claimId);
  return Object.assign(new Error('Composio session setup is not confirmed'), {
    code: active ? 'COMPOSIO_SESSION_PENDING' : 'COMPOSIO_SESSION_UNCONFIRMED',
    ...(claimRef ? { claimRef } : {}),
  });
}

// Sessions created before private ownership enforcement can have the provider's
// default Instant policy enabled. Never make a foreign/pinned session usable.
// For an independently verified and unpinned saved session, tighten only its
// Instant policy in place, preserving all personal connections. Read back the
// provider's actual new state before permitting any operation.
async function prepareSavedPrivateSession(session, owner, expectedId, sdk) {
  assertPrivateSessionIdentity(session, owner, expectedId);
  const instant = session.config?.instant;
  if (instant === false) return assertPrivateSession(session, owner, expectedId);
  // Missing Instant metadata is unverified, not implicit permission. Only
  // a restrictive update and independent read-back can establish policy.
  // Permit boolean instant === true so it is tightened to false via update + readback;
  // continue failing closed on null/arrays/other types or missing update().
  const instantTightenable = instant === true || instant === undefined ||
    (instant !== null && typeof instant === 'object' && !Array.isArray(instant));
  if (!instantTightenable || typeof session.update !== 'function')
    throw scopeMismatch('instant_policy_unknown');
  const version = session.configVersion;
  try {
    await session.update({ instant: false,
      ...(Number.isInteger(version) && version > 0 ? { expectedConfigVersion: version } : {}),
    }, { signal: AbortSignal.timeout(5_000), maxRetries: 0 });
  } catch {
    // The provider may have applied the restrictive change despite a conflict
    // or a lost acknowledgement. Never replay it blindly or trust its result.
  }
  let verified;
  try { verified = await sdk.use(expectedId, undefined, { signal: AbortSignal.timeout(5_000), maxRetries: 0 }); }
  catch { throw scopeMismatch('legacy_policy_migration_unconfirmed'); }
  assertPrivateSessionIdentity(verified, owner, expectedId);
  if (verified.config?.instant !== false) throw scopeMismatch('legacy_policy_migration_unconfirmed');
  return assertPrivateSession(verified, owner, expectedId);
}

// Older projects reject explicit account selection in Tool Router (provider 4300).
// Use the direct account-bound API only for independently verified, unrestricted
// single-account sessions. Anything with hooks, tool/approval policies or unknown
// config stays on the router; don't bypass provider policies or retry a write.
function useExplicitLegacyExecution(session) {
  const c = session?.config;
  if (c?.multi_account?.enable !== false) return false;
  const allowed = new Set(['user_id','instant','manage_connections','workbench','multi_account','preload','search','execute','connected_accounts','toolkits','tools','hooks','auth_configs']);
  if (Object.keys(c).some(k => !allowed.has(k))) return false;
  const empty = value => value === undefined || (value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0);
  if (![c.toolkits,c.tools,c.auth_configs].every(empty) || (c.hooks !== undefined && (!Array.isArray(c.hooks) || c.hooks.length))) return false;
  if (c.search?.enable === false || Object.keys(c.execute ?? {}).some(k => k !== 'enable_multi_execute')) return false;
  if (c.multi_account.require_explicit_selection === true) return false;
  return true;
}

function composioStatus(error) {
  for (const value of [error?.status, error?.statusCode, error?.response?.status]) {
    const status = typeof value === 'string' && /^\d{3}$/.test(value) ? Number(value) : value;
    if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
  }
}

async function accountFor(email, accountId) {
  if (typeof email !== 'string' || !email.trim()) return null;
  const db = await getDb();
  const users = db.collection('users');
  let user = null;
  if (accountId != null) {
    if (typeof accountId !== 'string' || !/^[a-f0-9]{24}$/i.test(accountId)) return null;
    user = await users.findOne({ _id: new ObjectId(accountId) }, { ...SESSION_READ, projection: { _id: 1, email: 1, status: 1, deleted_at: 1 } });
    if (!user || user.deleted_at || (user.status !== undefined && user.status !== 'active')) return null;
    if (typeof user.email !== 'string' || user.email.toLowerCase() !== email.trim().toLowerCase()) return null;
    return { owner: `aimagic_${user._id.toString()}`, db };
  }
  const normalized = String(email).trim().toLowerCase();
  const matches = await users.find({ email: normalized }, { ...SESSION_READ, projection: { _id: 1, status: 1, deleted_at: 1 }, collation: { locale: 'en', strength: 2 } }).limit(2).toArray();
  if (matches.length !== 1) return null;
  user = matches[0];
  if (!user || user.deleted_at || (user.status !== undefined && user.status !== 'active')) return null;
  return user ? { owner: `aimagic_${user._id.toString()}`, db } : null;
}

// Only a bounded exact provider identifier from our own completed create call
// can support automatic recovery. No unknown legacy or timed-out create claim
// is cleared based on time, nor is any second session created.
const validProviderSessionId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(id);
const KNOWN_CLAIM_STAGES = new Set(['assert_private_session', 'persist_session']);
async function recoverKnownSessionClaim(userId, saved, sessions, sdk) {
  const claim=saved.setupClaim, id=claim?.candidateSessionId;
  if(!claim?.id || !(claim.startedAt instanceof Date) || !Number.isFinite(claim.startedAt.getTime()) || !KNOWN_CLAIM_STAGES.has(claim.stage) || !validProviderSessionId(id) || typeof sdk?.use!=='function')return null;
  let verified;
  try {
    verified=await sdk.use(id,undefined,{signal:AbortSignal.timeout(SETUP_TIMEOUT_MS),maxRetries:0});
    const instant = verified?.config?.instant;
    const tightenable = instant === true || instant === undefined ||
      (instant !== null && typeof instant === 'object' && !Array.isArray(instant));
    if (claim.stage === 'assert_private_session' ||
        (claim.stage === 'persist_session' && verified?.config?.user_id === userId && tightenable) ||
        Date.now()-claim.startedAt.getTime() > 4*SETUP_TIMEOUT_MS) {
      verified = await prepareSavedPrivateSession(verified,userId,id,sdk);
    } else assertPrivateSession(verified,userId,id);
  }catch{return null;}
  const owned={_id:userId,'setupClaim.id':claim.id,'setupClaim.stage':claim.stage,'setupClaim.candidateSessionId':id,
    'setupClaim.startedAt':claim.startedAt,sessionId:saved.sessionId??null};
  const write=await sessions.updateOne(owned,{$set:{sessionId:id,updatedAt:new Date()},$unset:{setupClaim:''}},SESSION_WRITE).catch(()=>null);
  if(write?.acknowledged&&write.matchedCount===1)return verified;
  // A competing verified adoption or a lost write acknowledgement is safe
  // only when the exact same session is durably stored and the fence is gone.
  const current=await sessions.findOne({_id:userId},SESSION_READ).catch(()=>null);
  return current?.sessionId===id&&!current.setupClaim?verified:null;
}
async function sessionFor(userId, sessions, sdk, handles) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const saved = await sessions.findOne({ _id: userId }, SESSION_READ);
    if (saved?.setupClaim) {
      handles.delete(userId);
      const recovered=await recoverKnownSessionClaim(userId,saved,sessions,sdk);
      if(recovered)return keepSession(handles,userId,recovered);
      throw Object.assign(sessionSetupPending(saved.setupClaim, { owner: userId }), { setupStage: saved.setupClaim.stage || 'existing_claim' });
    }
    const cached = handles.get(userId);
    if (cached && cached.expires > Date.now() && composioSessionId(cached.session) === saved?.sessionId) {
      assertPrivateSession(cached.session, userId, saved.sessionId);
      return cached;
    }
    handles.delete(userId);
    if (saved?.sessionId) {
      try {
        const session = await sdk.use(saved.sessionId, undefined, { signal: AbortSignal.timeout(SETUP_TIMEOUT_MS), maxRetries: 0 });
        return keepSession(handles, userId, await prepareSavedPrivateSession(session, userId, saved.sessionId, sdk));
      }
      catch (err) { if (composioStatus(err) !== 404) throw err; }
    }
    const claimedAt = new Date();
    const setupClaim = { id: randomUUID(), startedAt: claimedAt, updatedAt: claimedAt, stage: 'create_started' };
    const scoped = {
      _id: userId, setupClaim: { $exists: false },
      sessionId: saved?.sessionId ?? null,
    };
    let claim;
    try {
      claim = await sessions.updateOne(scoped, { $set: { setupClaim } }, { ...SESSION_WRITE, upsert: !saved });
    } catch (err) {
      if (err?.code === 11000) continue;
      throw sessionSetupPending({ startedAt: new Date() });
    }
    if (!claim.acknowledged) throw sessionSetupPending({ startedAt: new Date() });
    if (claim.matchedCount !== 1 && claim.upsertedCount !== 1) continue;

    const owned = { _id: userId, 'setupClaim.id': setupClaim.id };
    const markClaimStage = async (stage, candidate, errorReason) => {
      const fields = {
        'setupClaim.updatedAt': new Date(),
        ...(stage ? { 'setupClaim.stage': stage } : {}),
        ...(validProviderSessionId(candidate) ? { 'setupClaim.candidateSessionId': candidate } : {}),
        ...(CLAIM_ERROR_REASONS.has(errorReason) ? { 'setupClaim.lastErrorReason': errorReason } : {}),
      };
      await sessions.updateOne(owned, { $set: fields }, SESSION_WRITE).catch(() => {});
    };
    let created;
    try {
      created = await sdk.create(userId, { instant: false }, { signal: AbortSignal.timeout(SETUP_TIMEOUT_MS), maxRetries: 0 });
    } catch (err) {
      // An explicit rejection can be retried by the next request. Transport
      // errors and upstream 5xx do not prove no session was created.
      const status = composioStatus(err);
      if ([400, 401, 403, 422, 429].includes(status)) {
        await sessions.updateOne(owned, { $unset: { setupClaim: '' } }, SESSION_WRITE).catch(() => {});
        throw err;
      }
      await markClaimStage('provider_create', undefined, classifyClaimError(err));
      throw Object.assign(sessionSetupPending(null, { claimId: setupClaim.id, owner: userId }), { setupStage: 'provider_create' });
    }
    const createdId = composioSessionId(created);
    if (!validProviderSessionId(createdId)) {
      await markClaimStage('missing_session_identifier', undefined, 'missing_session_id');
      throw Object.assign(sessionSetupPending(null, { claimId: setupClaim.id, owner: userId }), { setupStage: 'missing_session_identifier' });
    }
    // A mismatched/unknown provider session must never be persisted as this
    // user's session. Leave the setup claim in place for safe reconciliation.
    let verifiedIdentity=false;
    let checkpointed=false;
    try {
      assertPrivateSessionIdentity(created,userId,createdId);
      verifiedIdentity=true;
      // Durably record every verified candidate before final publication,
      // even if already private. Unknown/no-ID create outcomes stay fenced.
      {
        const checkpoint = await sessions.updateOne({...owned,'setupClaim.startedAt':setupClaim.startedAt,
          sessionId:saved?.sessionId??null},{$set:{'setupClaim.stage':'persist_session',
          'setupClaim.candidateSessionId':createdId,'setupClaim.updatedAt':new Date()}},SESSION_WRITE);
        if (!checkpoint.acknowledged || checkpoint.matchedCount !== 1) throw Object.assign(sessionSetupPending(setupClaim, { owner: userId }), { claimErrorReason: 'checkpoint_failed' });
        checkpointed=true;
      }
      if(created.config?.instant!==false && typeof sdk.use==='function'){
        // Some provider create responses may omit or lag the session policy.
        // Retrieve the exact same ID and verify the same owner; if needed
        // tighten only its Instant policy and read it back before adoption.
        const fresh=await sdk.use(createdId,undefined,{signal:AbortSignal.timeout(SETUP_TIMEOUT_MS),maxRetries:0});
        created=await prepareSavedPrivateSession(fresh,userId,createdId,sdk);
      }
      assertPrivateSession(created,userId,createdId);
    }catch(err){
      const reason = err?.claimErrorReason ?? classifyClaimError(err);
      if (checkpointed) {
        // Keep stage === 'persist_session' and candidateSessionId intact after
        // the checkpoint so recoverKnownSessionClaim can tighten and adopt it.
        await markClaimStage(undefined, createdId, reason);
      } else {
        await markClaimStage('assert_private_session', verifiedIdentity ? createdId : undefined, reason);
      }
      throw err;
    }

    const update = { $set: { sessionId: createdId, updatedAt: new Date() }, $unset: { setupClaim: '' } };
    for (let save = 0; save < 2; save++) {
      const write = await sessions.updateOne(owned, update, SESSION_WRITE).catch(() => null);
      if (write?.acknowledged && write.matchedCount === 1) return keepSession(handles, userId, created);
      const current = await sessions.findOne({ _id: userId }, SESSION_READ).catch(() => null);
      if (current?.sessionId === createdId && !current.setupClaim) return keepSession(handles, userId, created);
      if (current?.setupClaim?.id !== setupClaim.id) break;
    }
    await markClaimStage('persist_session', createdId, 'persist_failed');
    throw Object.assign(sessionSetupPending(setupClaim, { owner: userId }), { setupStage: 'persist_session' });
  }
  throw sessionSetupPending({ startedAt: new Date() });
}

function keepSession(handles, owner, session) {
  const handle = { session, expires: Date.now() + 30_000 };
  if (handles.size >= 256) handles.delete(handles.keys().next().value);
  handles.set(owner, handle);
  return handle;
}

const slug = /^[a-z][a-z0-9_-]{0,79}$/i;
const toolSlug = /^[A-Z][A-Z0-9_]{1,119}$/;
const GITHUB_REPO_LIST = 'GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER';
const GITHUB_REPO_READ = 'github_repository_summary_v1';
const REPO_LIMIT = 30;
const REPO_FULL_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}\/[A-Za-z0-9_.-]{1,100}$/;

const markerPattern = /^[a-f0-9]{64}$/;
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
// Separate domain from disconnect authorization. The marker proves only
// this account's selected personal read connection, not general permission.
const READ_PROVENANCE_TOOLKITS = new Set(['gmail','notion','googlesheets','googledrive','github','googlecalendar']);
// The marker is connection proof, never authority to expand an automatic
// GitHub file read into directories, credential files or arbitrary routing.
function safeGitHubReadMarkerArgs(args){
  if(!args||typeof args!=='object'||Array.isArray(args)||!Object.keys(args).every(k=>['owner','repo','path','ref'].includes(k)))return false;
  const {owner,repo,path,ref}=args;
  return typeof owner==='string'&&/^[a-z0-9][a-z0-9-]{0,99}$/i.test(owner)&&typeof repo==='string'&&/^[a-z0-9][a-z0-9_.-]{0,99}$/i.test(repo)&&typeof path==='string'&&path.length<=240&&path.split('/').every(seg=>/^[a-z0-9_][a-z0-9_.-]{0,119}$/i.test(seg))&&
    /\.(?:md|mdx|rst|txt|adoc|js|mjs|cjs|jsx|ts|tsx|java|kt|py|go|rs|cs|cpp|c|h|rb|php|swift|html|css|scss|sql)$/i.test(path)&&!/(?:^|[/_.-])(?:env|vault|auth|keystore|keychain|config|settings|backup|account)(?:$|[/_.-])/i.test(path)&&!/secret|credential|password|token|private[-_]?key|api[-_]?key|id[-_]rsa|id[-_]ed25519/i.test(path)&&
    (ref===undefined||typeof ref==='string'&&/^[a-z0-9][a-z0-9_./-]{0,99}$/i.test(ref)&&!ref.includes('..'));
}
function readConnectionMarker(owner, toolkit, accountId) {
  return createHmac('sha256', config.jwtSecret).update(JSON.stringify(['composio-read-connection:v1',owner,toolkit,accountId])).digest('hex');
}
function normalizedExecutionResult(outcome, { legacy = false, expectedReadMarker } = {}) {
  const explicit = outcome && Object.hasOwn(outcome,'resultType');
  let resultType=explicit ? outcome.resultType : legacy && outcome?.successful===true ? 'completed' : legacy && outcome?.successful===false ? 'failed' : 'unknown';
  if(!['completed','failed','blocked','unknown'].includes(resultType)||
     (resultType==='completed'&&outcome?.successful===false)||
     (['failed','blocked'].includes(resultType)&&outcome?.successful===true)) resultType='unknown';
  // Only this broker may emit an attested marker, not provider payloads.
  const transport=outcome&&typeof outcome==='object'&&!Array.isArray(outcome)
    ? Object.fromEntries(Object.entries(outcome).filter(([key])=>key!=='readConnectionMarker')):{};
  return {...transport,resultType,successful:resultType==='completed',reviewedExecution:null,
    ...(expectedReadMarker!==undefined&&resultType==='completed'&&{readConnectionMarker:expectedReadMarker})};
}
function conflictingReadMetadata(metadata,tool) {
  const tags=Array.isArray(metadata?.tags)?metadata.tags:[];
  return tags.some(tag=>['createHint','updateHint','destructiveHint','writeHint','writeOnlyHint'].includes(tag)) ||
    /(?:^|_)(?:CREATE|UPDATE|DELETE|REMOVE|SEND|POST|PUT|PATCH|WRITE|PUBLISH|ARCHIVE|REVOKE)(?:_|$)/.test(tool);
}
function readOnlyMetadata(metadata, tool) {
  const tags = Array.isArray(metadata.tags) ? metadata.tags : [];
  return tags.includes('readOnlyHint') && !conflictingReadMetadata(metadata,tool);
}

// Scheduled executor keeps its existing narrower singleton/read proof checks.
// Public metadata must not advertise a generic tag as server authority.
function serverReadMetadata(metadata,tool){
  return !!verifiedReadContract({tool,metadata});
}
export async function composioRoutes(fastify, { client: injectedClient,
  reliabilityShadow = config.gatewayDecisionShadowEnabled ? composioReliabilityShadow : null,
  connectShadow = config.gatewayDecisionShadowEnabled ? composioConnectShadow : null, catalogueNow=Date.now,
  connectionAttemptCapability=null, readOnlyConnectionCapability=null, getReadOnlyConnectionCapability=null, readOnlyFence=null, validateConnectionIdentity=token=>validateInstallationAccessToken(token,{requireVerifiedIdentity:true}) } = {}) {
  async function authorizeConnected(request,reply){
    const auth=request.headers?.authorization,user=request.user;
    if(user?.impersonated||user?.supportSession||user?.sessionClient==='admin-mobile'){
      reply.code(403).send({error:'This session cannot use Composio',code:'FORBIDDEN'});return false;
    }
    // Fresh immutable private identity; native or legacy email-only tokens
    // cannot resolve a replacement account by an email lookup.
    const denied=()=>{reply.code(403).send({error:'Sign in again with a verified account installation to use connected apps.',code:'COMPOSIO_IDENTITY_UPGRADE_REQUIRED'});return false;};
    if(user?.sessionVersion!=='v2'||typeof auth!=='string'||!/^Bearer [^\s]+$/.test(auth)||Object.hasOwn(request.query??{},'token'))return denied();
    let live;
    try{live=await validateConnectionIdentity(auth.slice(7));}
    catch{reply.code(503).send({error:'Connected-app authorization is unavailable.',code:'COMPOSIO_AUTH_UNAVAILABLE'});return false;}
    if(live?.valid!==true||typeof live.verifiedAccountId!=='string'||live.verifiedAccountId!==live.accountId||
        live.accountId!==user.accountId||live.installationId!==user.installationId||live.product!==user.product||
        live.email?.toLowerCase()!==user.email?.toLowerCase())return denied();
    request.user={...user,role:live.role,plan:live.plan};
    return true;
  }
  fastify.addHook('preHandler', async (request, reply) => {
    reply.header('Cache-Control','private, no-store');
    if(await authorizeConnected(request,reply)!==true)return;
    if(!injectedClient&&!composio())return reply.code(503).send({error:'Composio is not configured',code:'COMPOSIO_UNAVAILABLE'});
  });
  async function withBrokerErrors(request, reply, operation) {
    try { return await operation(); }
    catch (err) {
      if (err?.code === 'COMPOSIO_ACCOUNT_SCOPE_MISMATCH') {
        request.log.warn({ code: err.code, reason: err.scopeReason ?? 'unknown' }, 'Composio session scope mismatch');
        return reply.code(403).send({ error: 'Connected-app session ownership could not be verified.', code: err.code });
      }
      if (err?.code === 'COMPOSIO_SESSION_PENDING') {
        request.log.info({ code: err.code, ...(err.claimRef?{claimRef:err.claimRef}:{}) }, 'Composio session setup pending');
        return reply.header('Retry-After', '2').code(503).send({
          error: 'The connected-app session is still being prepared. Try again shortly.', code: err.code,
          ...(err.claimRef?{claimRef:err.claimRef}:{}),
        });
      }
      if (err?.code === 'COMPOSIO_SESSION_UNCONFIRMED') {
        request.log.warn({
          code: err.code,
          stage: err.setupStage || 'existing_claim',
          ...(err.claimRef ? { claimRef: err.claimRef } : {}),
        }, 'Composio session setup unconfirmed');
        return reply.code(503).send({
          error: 'Connected-app setup could not be confirmed. Contact support before reconnecting.',
          code: err.code,
          ...(err.claimRef ? { claimRef: err.claimRef } : {}),
        });
      }
      const status = composioStatus(err);
      request.log.error({ status: Number.isFinite(status) ? status : undefined, name: err?.name }, 'Composio request failed');
      if (status === 429 || /quota|limit exceeded/i.test(err?.message ?? ''))
        return reply.code(429).send({ error: 'Composio usage limit reached. Try again when the plan resets.', code: 'COMPOSIO_LIMIT' });
      return reply.code(502).send({ error: 'Composio is temporarily unavailable', code: 'COMPOSIO_ERROR' });
    }
  }

  const handles = new Map();
  const pending = new Map();
  // Only sanitized display catalogue data is retained. Approval metadata
  // never reads completed cache entries; execution fetches provider metadata
  // and ownership directly again. Connection status and connected-account
  // lists remain fresh on every request.
  const secret=config.jwtSecret;
  const compactSearchCache=createCatalogueCache({secret,now:catalogueNow,ttlMs:12_000,maxEntries:64,maxBytes:2*1024*1024});
  const schemaCache=createCatalogueCache({secret,now:catalogueNow,ttlMs:20_000,maxEntries:128,maxBytes:1024*1024});
  const metadataFlight=createCatalogueCache({secret,now:catalogueNow,maxEntries:0,maxBytes:0});
  const invalidateCatalogue=owner=>{compactSearchCache.resetOwner(owner);schemaCache.resetOwner(owner);metadataFlight.resetOwner(owner);};
  function catalogueMetadata(owner,tool,signal){
    return metadataFlight.read({owner,key:tool,signal,useCache:false,loader:async sharedSignal=>{
      const metadata=await (injectedClient ?? composio()).tools.getRawComposioToolBySlug(tool, undefined,
        {signal:AbortSignal.any([sharedSignal,AbortSignal.timeout(10_000)]),maxRetries:0});
      if (metadata?.slug !== tool) {
        throw Object.assign(new Error('Composio returned mismatched tool metadata'), { name: 'ComposioToolSchemaInvalidError' });
      }
      return {tool,version:typeof metadata.version==='string'&&/^[A-Za-z0-9._:-]{1,80}$/.test(metadata.version)?metadata.version:null,versionPinning:false,readOnly:serverReadMetadata(metadata,tool),risk:serverReadMetadata(metadata,tool)?'verified-read':knownMutation(tool)??'unsupported',...exactComposioSchema(tool,metadata)};
    }});
  }


  async function withSession(request, reply, operation, { metadataOnly, invalidate } = {}) {
    return withBrokerErrors(request, reply, async () => {
      const account = request.user?.accountId ? await accountFor(request.user.email, request.user.accountId) : null;
      if (!account) return reply.code(401).send({ error: 'Account unavailable', code: 'UNAUTHORIZED' });
      const { owner, db } = account;
      if (metadataOnly) return operation(undefined, owner);
      let setup = pending.get(owner);
      if (!setup) {
        setup = sessionFor(owner, db.collection('composio_sessions'), injectedClient ?? composio(), handles)
          .finally(() => pending.delete(owner));
        pending.set(owner, setup);
      }
      const handle = await setup;
      try {
        assertPrivateSession(handle.session, owner);
        const result = await operation(handle.session, owner);
        if (invalidate) { if(handles.get(owner)===handle) handles.delete(owner); invalidateCatalogue(owner); }
        return result;
      } catch (err) {
        if (handles.get(owner) === handle) handles.delete(owner);
        if(invalidate)invalidateCatalogue(owner);
        throw err;
      }
    });
  }

  // The staged provider may activate a private account before the separately
  // authenticated browser callback confirms the exact attempt. Deny data use
  // and connected status while that attempt remains unresolved.
  async function guardedConnectionProof(proof){
    if(proof?.status!=='connected')return proof;
    try {
      if(connectionAttemptCapability&&await connectionAttemptCapability.broker?.allowsConnectedProof?.(proof)!==true)return {status:'unknown'};
      if(readOnlyFence&&await readOnlyFence(proof)!==true)return {status:'unknown'};
      return proof;
    }catch{return {status:'unknown'};}
  }

  // Bounded aggregate proof diagnostics only; never provider IDs, raw rows,
  // account emails, request targets, tokens or external exception details.
  function connectionDiagnostics(request,lane){
    const counts=Object.create(null);
    return {
      observe(code,count){
        if(typeof code==='string'&&/^(provider|session)_[a-z_]{1,60}$/.test(code)&&Number.isSafeInteger(count)&&count>0&&Object.keys(counts).length<32)
          counts[code]=Math.min(200,(counts[code]??0)+count);
      },
      finish(connected,unknown,total){
        if(!unknown&&!counts.provider_exact_scope_recovered&&!counts.provider_private_default_acl_normalized)return;
        try{request.log.info({lane,connected,unknown,total,reasonCounts:counts},'Composio connection proof diagnostic');}catch{}
      }
    };
  }
  fastify.get('/v1/composio/toolkits', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const search = String(request.query?.search ?? '').slice(0, 100);
    const cursor = request.query?.cursor;
    const rawSlugs = request.query?.slugs;
    const slugs = typeof rawSlugs === 'string' ? rawSlugs.split(',') : [];
    if (rawSlugs !== undefined && (!slugs.length || slugs.length > 12 || new Set(slugs).size !== slugs.length || slugs.some(s => !exactSlug.test(s)) || search || cursor))
      return reply.code(400).send({ error: 'Invalid toolkit filter', code: 'INVALID_TOOLKIT_FILTER' });
    if (cursor !== undefined && cursor !== '' && !validToolkitCursor(cursor)) {
      return reply.code(400).send({ error: 'Invalid toolkit catalogue cursor', code: 'INVALID_CURSOR' });
    }
    return withSession(request, reply, async (session, owner) => {
      const page = await session.toolkits({ limit: 50, ...(search && { search }), ...(cursor && { cursor }), ...(slugs.length && { toolkits: slugs }) }, { signal: AbortSignal.timeout(10000), maxRetries: 0 });
      const items = slugs.length ? page.items.filter(item => slugs.includes(item.slug)) : page.items;
      if (page.cursor != null && page.cursor !== '' && !validToolkitCursor(page.cursor)) {
        return reply.code(502).send({ error: 'Composio returned an invalid catalogue page', code: 'COMPOSIO_ERROR' });
      }
      const diagnostics=connectionDiagnostics(request,'catalogue');
      const proofs = await resolveVerifiedConnections({sdk:injectedClient??composio(),session,owner,items,onDiagnostic:diagnostics.observe});
      const visibleItems=await Promise.all(items.map(async item => {
        const { slug, name, logo, isNoAuth, connection } = item;
        const proof=await guardedConnectionProof(proofs.get(slug));
        const accountId=proof?.accountId??null;
        const connectionState=proof?.status??'unknown';
        return { slug, name, logo, isNoAuth, connected: connectionState==='connected', accountId, connectionState,
          ...(hasMutationConnectionProof(proof) && exactSlug.test(slug) && {
            disconnectMarker: disconnectMarker(owner, slug, accountId),
          }) };
      }));
      diagnostics.finish(visibleItems.filter(i=>i.connected).length,visibleItems.filter(i=>i.connectionState==='unknown').length,visibleItems.length);
      return {items:visibleItems,cursor: page.cursor || null,totalPages:page.totalPages};
    });
  });

  fastify.get('/v1/composio/toolkit-status', async (request, reply) => {
    const toolkit = request.query?.toolkit;
    if (typeof toolkit !== 'string' || !exactSlug.test(toolkit)) return reply.code(400).send({ error: 'Invalid toolkit' });
    reply.header('Cache-Control', 'private, no-store');
    return withSession(request, reply, async (session, owner) => {
      const diagnostics=connectionDiagnostics(request,'status');
      const proof=await guardedConnectionProof(await resolveVerifiedConnection({sdk:injectedClient??composio(),session,owner,toolkit,onDiagnostic:diagnostics.observe}));
      const connectionState=proof.status;
      diagnostics.finish(connectionState==='connected'?1:0,connectionState==='unknown'?1:0,1);
      try { connectShadow?.status({ owner, toolkit, state: connectionState, accountId: proof.accountId }); }
      catch { /* A status read must not depend on shadow reporting. */ }
      return { toolkit, connectionState, ...(request.query?.readProof==='1'&&connectionState==='connected'&&READ_PROVENANCE_TOOLKITS.has(toolkit)&&{
        readConnectionMarker:readConnectionMarker(owner,toolkit,proof.accountId),
      }) };
    });
  });

  async function scopedReadHints(session, owner, plan, signal) {
    // Independent live ownership check. Do not use a search response or a
    // cached catalogue row as evidence that the user's integration is active.
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(6_000)]);
    const sdk=injectedClient??composio();
    try {
      const proof=await guardedConnectionProof(await resolveVerifiedConnection({sdk,session,owner,toolkit:plan.toolkit,signal:deadline}));
      const connectionState=proof.status;
      if(connectionState!=='connected')return {items:[],connectionState};
      const rows=await Promise.allSettled(plan.tools.map(async tool=>{
        const metadata=await sdk.tools.getRawComposioToolBySlug(tool,undefined,{signal:deadline,maxRetries:0});
        if (deadline.aborted || metadata?.slug!==tool || metadata?.toolkit?.slug!==plan.toolkit || conflictingReadMetadata(metadata,tool)) return null;
        const schema=exactComposioSchema(tool,metadata);
        if (schema.schemaStatus!=='available') return null;
        // Missing readOnlyHint does not hide a documented read action,
        // but neither discovery nor a catalogue slug attests permission.
        // Fresh tool-meta/execute still require the explicit read-only tag.
        return {tool,summary:tool.toLowerCase().replaceAll('_',' ').slice(0,96),inputSchema:schema.inputSchema,
          readMetadataStatus:serverReadMetadata(metadata,tool)?'read_only_hint':'manual_review_required'};
      }));
      return {connectionState:'connected',items:deadline.aborted?[]:rows.flatMap(row=>row.status==='fulfilled'&&row.value?[row.value]:[])};
    } catch { return {items:[],connectionState:'unknown'}; } // scoped discovery remains unavailable; never infer ownership
  }

  fastify.get('/v1/composio/search', async (request, reply) => {
    const query = String(request.query?.q ?? '').trim().slice(0, 200);
    if (!query) return reply.code(400).send({ error: 'Search query required' });
    const flowView = request.query?.view === 'flow';
    const compact = request.query?.view === 'compact' || flowView;
    const readPlan=flowView?explicitReadDiscovery(query):null;
    if (compact) reply.header('Cache-Control', 'private, no-store');
    const signal = watchStreamDisconnect(reply.raw, () => {});
    return withSession(request, reply, async (session, owner) => {
      if (signal.aborted) return;
      try {
        if (!compact) return await session.search({query},{signal,maxRetries:0});
        const hints=readPlan?scopedReadHints(session,owner,readPlan,signal):null;
        const catalogue=await compactSearchCache.read({owner,key:[composioSessionId(session),session.configVersion??null,flowView?'flow':'compact',query],signal,
          cacheWhen:value=>value.status==='available'&&Number.isInteger(value.matchCount)&&value.resultCount>0,
          loader:async sharedSignal=>{
            const result=await session.search({query,...(readPlan&&{toolkits:[readPlan.toolkit]})},{signal:AbortSignal.any([sharedSignal,AbortSignal.timeout(readPlan?5_000:10_000)]),maxRetries:0});
            const normalized=compactComposioSearch(result);
            return {...normalized,items:normalized.items.map(item=>{
              if(!flowView)return item;
              const raw=result?.toolSchemas?.[item.tool];
              // SDK 0.33 may explicitly return a schema reference or a partial
              // schema. Never pass those off as an exact contract. The proof
              // below remains available for the dedicated metadata endpoint.
              const schema=exactComposioSchema(item.tool,{slug:raw?.toolSlug,inputParameters:raw?.hasFullSchema===false||raw?.schemaRef?undefined:raw?.inputSchema});
              return schema.schemaStatus==='available'?{...item,inputSchema:schema.inputSchema}:item;
            })};
          }}).catch(error=>{if(!readPlan)throw error;return {status:'unavailable',items:[],resultCount:0,matchCount:null,truncated:false};});
        const selected=readPlan?scopedReadCatalogue(catalogue,readPlan,await hints):catalogue;
        if(signal.aborted)return;
        // Never cache owner-specific proof capability or its expiry.
        return {...selected,items:selected.items.map(item=>({...item,schemaProof:schemaProof(owner,item.tool)}))};
      } catch (error) { if (!signal.aborted) throw error; }
    });
  });

  fastify.get('/v1/composio/tool-schema', async (request, reply) => {
    const tool = request.query?.tool;
    if (!isDiscoverableTool(tool)) return reply.code(400).send({ error: 'Invalid tool' });
    reply.header('Cache-Control', 'private, no-store');
    const signal = watchStreamDisconnect(reply.raw, () => {});
    return withBrokerErrors(request, reply, async () => {
      const account = await accountFor(request.user?.email,request.user?.accountId);
      if (!account) return reply.code(401).send({ error: 'Account unavailable', code: 'UNAUTHORIZED' });
      if (signal.aborted) return;
      const discovery = request.headers['x-composio-schema-proof'];
      const {owner} = account;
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
        const schema=await schemaCache.read({owner,key:tool,signal,cacheWhen:value=>value.schemaStatus==='available',
          loader:async sharedSignal=>{
            const {schemaStatus,inputSchema}=await catalogueMetadata(owner,tool,sharedSignal);
            if(!sharedSignal.aborted)observe('observed');
            return {tool,schemaStatus,...(inputSchema&&{inputSchema})};
          }});
        if (!signal.aborted) {
          if (!validSchemaProof(discovery, owner, tool)) return discoveryRequired();
          return tool === GITHUB_REPO_LIST && schema.schemaStatus === 'available'
            ? { ...schema, fixedRead: GITHUB_REPO_READ } : schema;
        }
      } catch (error) {
        if (signal.aborted) return;
        observe(classifyComposioSchemaSignal(error));
        if (error?.name === 'ComposioToolNotFoundError' || error?.name === 'ComposioToolSchemaInvalidError') {
          return { tool, schemaStatus: 'unsupported' };
        }
        throw error;
      }
    });
  });

  fastify.get('/v1/composio/tool-meta', async (request, reply) => {
    const tool = request.query?.tool;
    if (typeof tool !== 'string' || !toolSlug.test(tool) || tool.startsWith('COMPOSIO_'))
      return reply.code(400).send({ error: 'Invalid tool' });
    const signal=watchStreamDisconnect(reply.raw,()=>{});
    return withSession(request, reply, async (_session,owner) => {
      try { return await catalogueMetadata(owner,tool,signal); }
      catch(error){
        if(signal.aborted)return;
        if(error?.name==='ComposioToolNotFoundError')return {tool,schemaStatus:'not_found'};
        if(error?.name==='ComposioToolSchemaInvalidError')return {tool,schemaStatus:'unsupported'};
        throw error;
      }
    }, { metadataOnly: true });
  });

  // Old clients cannot start an unfenced OAuth link. A project-wide callback
  // verifier requires independent staging and explicit rollout across products;
  // no environment toggle enables it and no production callback is implemented
  // here. Only an explicitly integrated server capability can issue links.
  fastify.post('/v1/composio/connect', async (_request,reply)=>
    reply.code(409).send({error:'Update the app to use verified connection attempts.',code:'COMPOSIO_CONNECT_UPGRADE_REQUIRED'}));
  const verifierUnavailable=reply=>reply.code(503).send({
    error:'Verified OAuth connection setup is not available. Contact support before reconnecting.',code:'COMPOSIO_CONNECTION_VERIFIER_REQUIRED'});
  async function attemptPrincipal(request){
    const user=request.user,authorization=request.headers.authorization;
    if(user?.sessionVersion!=='v2'||typeof authorization!=='string'||!authorization.startsWith('Bearer ')||
      Object.hasOwn(request.query??{},'token'))return null;
    const live=await validateConnectionIdentity(authorization.slice(7));
    if(live?.valid!==true||typeof live.verifiedAccountId!=='string'||live.accountId!==live.verifiedAccountId||
       live.accountId!==user.accountId||live.installationId!==user.installationId||live.product!==user.product||
       live.email?.toLowerCase()!==user.email?.toLowerCase())return null;
    // Verified installation ID is the immutable login epoch (revocation is
    // irreversible; token refresh retains it). Never derive from email/token.
    const principal={owner:'aimagic_'+live.accountId,accountId:live.accountId,installationId:live.installationId,
      sessionEpoch:live.installationId,product:live.product};
    return validConnectionPrincipal(principal)?principal:null;
  }

  const resolvedReadOnlyCapability=readOnlyConnectionCapability??(typeof getReadOnlyConnectionCapability==='function'?getReadOnlyConnectionCapability():null);
  if(resolvedReadOnlyCapability){
    const BASE='/v3/composio/project-verifier';
    const verifyFlowPrincipal=async request=>{
      const p=await attemptPrincipal(request).catch(()=>null);
      return p?.product==='flow'?p:null;
    };
    fastify.get(BASE+'/capabilities',async(request,reply)=>{
      const p=await verifyFlowPrincipal(request);
      if(!p)return reply.code(403).send({state:'unavailable'});
      if(!resolvedReadOnlyCapability.config.linksEnabled||!verifyReadOnlyConnectIngress(request,resolvedReadOnlyCapability.config))return reply.code(503).send({state:'unavailable'});
      // Installed v1 clients validate the original five slugs as a closed
      // set. Keep their exact response valid; only an explicit v2 feature
      // opt-in sees Calendar. The capability's wire schema remains version 1.
      const query=request.query??{},keys=Object.keys(query);
      if(keys.length&&(keys.length!==1||keys[0]!=='clientCapabilityVersion'||!['1','2'].includes(query.clientCapabilityVersion)))
        return reply.code(400).send({state:'unavailable'});
      const toolkits=await resolvedReadOnlyCapability.availableToolkits({includeCalendar:query.clientCapabilityVersion==='2'});
      if(!toolkits.length)return reply.code(503).send({state:'unavailable'});
      return {
        version:1,
        readOnlyConnect:true,
        toolkits,
        capabilities:{
          readOnlyConnect:true,
          reconnect:false,
          disconnect:false,
          cloudWrites:false,
          gmailDraft:false,
          gmailSend:false,
        },
        unsupportedReasons:{
          reconnect:'Disconnect and reconnect require independent approval protocol setup before replacing an existing connection.',
          disconnect:'Disconnecting a connected app requires the independently verified approval protocol (COMPOSIO_APPROVAL_PROTOCOL_REQUIRED).',
          cloudWrites:'Connected-app writes and mutations are blocked until independent action review is enabled (COMPOSIO_APPROVAL_PROTOCOL_REQUIRED).',
          gmailDraft:'Creating Gmail drafts requires independent action review approval (COMPOSIO_APPROVAL_PROTOCOL_REQUIRED).',
          gmailSend:'Sending Gmail emails requires independent action review approval (COMPOSIO_APPROVAL_PROTOCOL_REQUIRED).',
        },
      };
    });
    fastify.post(BASE+'/start',async(request,reply)=>{
      const b=request.body,p=await verifyFlowPrincipal(request);
      if(!p)return reply.code(403).send({state:'unavailable'});
      if(!resolvedReadOnlyCapability.config.linksEnabled||!verifyReadOnlyConnectIngress(request,resolvedReadOnlyCapability.config))return reply.code(503).send({state:'unavailable'});
      if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).length!==2||
        !Object.hasOwn(b,'toolkit')||!Object.hasOwn(b,'clientRequestId')||
        typeof b.toolkit!=='string'||!Object.hasOwn(resolvedReadOnlyCapability.config.pins,b.toolkit)||
        typeof b.clientRequestId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(b.clientRequestId))
        return reply.code(400).send({state:'unavailable'});
      return withSession(request,reply,async(session,owner)=>{
        if(owner!==p.owner)return reply.code(403).send({state:'unavailable'});
        const proof=await resolveVerifiedConnection({sdk:injectedClient??composio(),session,owner,toolkit:b.toolkit});
        if(proof.status!=='disconnected'||proof.owner!==owner||proof.toolkit!==b.toolkit){
          const alreadyConnected=proof.status==='connected';
          return reply.code(409).send({
            state:'unavailable',
            code:alreadyConnected?'COMPOSIO_RECONNECT_NOT_ENABLED':'COMPOSIO_CONNECTION_UNCONFIRMED',
            error:alreadyConnected
              ?'This app is already connected. Disconnect/reconnect requires independent approval before replacing an existing connection.'
              :'Could not confirm that this app is currently disconnected. Refresh and try again.',
          });
        }
        const r=await resolvedReadOnlyCapability.start({principal:p,toolkit:b.toolkit,clientRequestId:b.clientRequestId,
          sessionId:proof.sessionId,sessionPolicyFingerprint:proof.sessionPolicyFingerprint,previousAccountId:proof.accountId});
        return r;
      },{invalidate:true});
    });
    fastify.get(BASE+'/status/:attemptId',async(request,reply)=>{
      const p=await verifyFlowPrincipal(request);
      if(!p||Object.keys(request.query??{}).length)return reply.code(403).send({state:'unavailable'});
      if(!verifyReadOnlyConnectIngress(request,resolvedReadOnlyCapability.config))return reply.code(503).send({state:'unavailable'});
      return resolvedReadOnlyCapability.status({principal:p,attemptId:request.params.attemptId});
    });
  }

  const hasAttemptCapability=()=>connectionAttemptCapability?.broker&&
    typeof connectionAttemptCapability.broker.start==='function'&&typeof connectionAttemptCapability.broker.status==='function'&&
    typeof connectionAttemptCapability.broker.callbackTarget==='function'&&typeof connectionAttemptCapability.broker.completeCallback==='function'&&
    typeof connectionAttemptCapability.broker.allowsConnectedProof==='function'&&
    typeof connectionAttemptCapability.registerCallback==='function';
  fastify.post('/v1/composio/connect-attempt',async(request,reply)=>{
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['toolkit','clientRequestId'].includes(k))||
      typeof body.toolkit!=='string'||!exactSlug.test(body.toolkit)||typeof body.clientRequestId!=='string'||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(body.clientRequestId))
      return reply.code(400).send({error:'Invalid connection attempt.',code:'INVALID_REQUEST'});
    if(!hasAttemptCapability())return verifierUnavailable(reply);
    const principal=await attemptPrincipal(request).catch(()=>null);
    if(!principal)return reply.code(403).send({error:'Verified installation authorization required.',code:'COMPOSIO_REVIEW_REQUIRED'});
    return withSession(request,reply,async(session,owner)=>{
      if(owner!==principal.owner)return reply.code(403).send({error:'Connected-app ownership could not be verified.',code:'COMPOSIO_ACCOUNT_SCOPE_MISMATCH'});
      const toolkit=body.toolkit, proof=await resolveVerifiedConnection({sdk:injectedClient??composio(),session,owner,toolkit});
      const started=Date.now();let verifiedSession;
      const sdk=injectedClient??composio();
      const result=await connectionAttemptCapability.broker.start({principal,toolkit,proof,clientRequestId:body.clientRequestId,
        reauthorize:()=>attemptPrincipal(request),registerCallback:connectionAttemptCapability.registerCallback,
        verifyBeforeAuthorize:async binding=>{
          if(binding.sessionId!==composioSessionId(session)||binding.sessionPolicyFingerprint!==proof.sessionPolicyFingerprint||typeof sdk.use!=='function')return null;
          const signal=AbortSignal.timeout(8_000);
          const fresh=await sdk.use(binding.sessionId,undefined,{signal,maxRetries:0});
          assertPrivateSession(fresh,owner,binding.sessionId);
          const liveProof=await resolveVerifiedConnection({sdk,session:fresh,owner,toolkit,signal});
          if(liveProof?.status!=='disconnected'||liveProof.sessionPolicyFingerprint!==binding.sessionPolicyFingerprint)return null;
          verifiedSession=fresh;return liveProof;
        },
        authorize:async({callbackUrl})=>{
          if(!verifiedSession)throw Error('Private callback session unavailable');
          const link=await verifiedSession.authorize(toolkit,{callbackUrl,experimental:{accountType:'PRIVATE'}},{signal:AbortSignal.timeout(10000),maxRetries:0});
          try{connectShadow?.requested({owner,toolkit,receipt:link,verdict:'issued'});}catch{}
          return link;
        }});
      // Only the broker's native receipt fields are returned. Callback URL,
      // correlation and provider-account identifiers never enter this response.
      const {state,attemptId,claimRef,expiresAt,reason,redirectUrl}=result;
      const publicResult={state,...(attemptId&&{attemptId}),...(claimRef&&{claimRef}),...(expiresAt&&{expiresAt}),...(reason&&{reason})};
      if(state==='callback_ready'&&typeof redirectUrl==='string')try{
        const url=new URL(redirectUrl);
        if(url.origin==='https://connect.composio.dev'&&!url.username&&!url.password&&!url.search&&!url.hash&&/^\/link\/[A-Za-z0-9_-]{1,200}\/?$/.test(url.pathname))publicResult.redirectUrl=url.href;
      }catch{}
      // Stable opaque reference, closed stage, bounded duration only. No
      // provider identifiers, URL, nonce, email or tool contents in logs.
      request.log.info({toolkit,state:publicResult.state,claimRef:publicResult.claimRef??null,elapsedMs:Date.now()-started},'Composio connection attempt');
      return publicResult;
    },{invalidate:true});
  });
  fastify.get('/v1/composio/connect-attempt',async(request,reply)=>{
    if(!hasAttemptCapability())return verifierUnavailable(reply);
    const {toolkit,attemptId}=request.query??{};
    if(Object.keys(request.query??{}).some(k=>!['toolkit','attemptId'].includes(k))||
       typeof toolkit!=='string'||!exactSlug.test(toolkit)||typeof attemptId!=='string')
      return reply.code(400).send({error:'Invalid connection attempt.',code:'INVALID_REQUEST'});
    const principal=await attemptPrincipal(request).catch(()=>null);
    if(!principal)return reply.code(403).send({error:'Verified installation authorization required.',code:'COMPOSIO_REVIEW_REQUIRED'});
    return withBrokerErrors(request,reply,async()=>{
      const account=await accountFor(request.user.email,request.user.accountId);
      if(account?.owner!==principal.owner)return reply.code(403).send({error:'Connected-app ownership could not be verified.',code:'COMPOSIO_ACCOUNT_SCOPE_MISMATCH'});
      const result=await connectionAttemptCapability.broker.status({principal,toolkit,attemptId});
      return result.state==='not_found'?reply.code(404).send(result):result;
    });
  });

  // Client-local marker/card is target binding, never independent approval.
  // Until the server review capability supports disconnect, deny both legacy
  // mutation routes before any provider call, including exact valid markers.
  const approvalProtocolRequired=reply=>reply.code(428).send({error:'Use the independently verified connected-action approval protocol.',code:'COMPOSIO_APPROVAL_PROTOCOL_REQUIRED'});
  fastify.post('/v1/composio/disconnect',async(_request,reply)=>approvalProtocolRequired(reply));
  fastify.post('/v1/composio/disconnect-confirmed',async(_request,reply)=>approvalProtocolRequired(reply));
  // Refresh provider-side session and exact selected account after earlier
  // discovery and immediately before the data read. A changed revision or
  // policy cannot silently substitute a different approved target.
  async function refreshReadTarget({request,reply,sdk,session,owner,toolkit,selected,signal}){
    if(await authorizeConnected(request,reply)!==true||signal.aborted)return null;
    if(typeof sdk.use!=='function'){reply.code(428).send({error:'Current private read target cannot be confirmed.',code:'COMPOSIO_READ_TARGET_UNSUPPORTED'});return null;}
    const current=await sdk.use(composioSessionId(session),undefined,{signal,maxRetries:0});
    assertPrivateSession(current,owner,composioSessionId(session));
    const proof=await guardedConnectionProof(await resolveVerifiedConnection({sdk,session:current,owner,toolkit,signal}));
    if(signal.aborted)return null;
    if(proof.status!=='connected'||['owner','sessionId','toolkit','accountId','connectionRevision','sessionPolicyFingerprint'].some(key=>proof[key]!==selected[key])){
      reply.code(409).send({error:'Could not confirm the same private read connection.',code:'COMPOSIO_REVIEW_REQUIRED'});return null;
    }
    return current;
  }
  // SDK session.proxyExecute resolves by toolkit and cannot specify an account.
  // A complete independent PRIVATE/ACTIVE listing and explicit single-account
  // session policy must prove that the selected target is the only candidate.
  async function solePrivateGithub(sdk,session,owner,selected,signal){
    if(session.config?.multi_account?.enable!==false||session.config.multi_account.require_explicit_selection===true)return false;
    let cursor;const seen=new Set();let found=false;
    for(let pageNo=0;pageNo<3;pageNo++){
      if(signal.aborted)return false;
      const page=await sdk.connectedAccounts.list({userIds:[owner],accountType:'PRIVATE',toolkitSlugs:['github'],statuses:['ACTIVE'],limit:100,...(cursor?{cursor}:{})},{signal,maxRetries:0});
      if(signal.aborted||!Array.isArray(page?.items)||page.items.length>100)return false;
      for(const row of page.items){
        if(found||row?.id!==selected.accountId||row?.toolkit?.slug!=='github'||row.status!=='ACTIVE'||row.isDisabled!==false||
          [row.userId,row.user_id].some(v=>v!==undefined&&v!==owner)||
          !isPrivateProviderAccount(row)||
          [row.is_disabled,row.authConfig?.isDisabled,row.auth_config?.is_disabled].some(v=>v!==undefined&&v!==false))return false;
        found=true;
      }
      cursor=page.nextCursor;
      if(cursor==null||cursor==='')return found&&(!Number.isInteger(page.totalPages)||page.totalPages<=pageNo+1);
      if(typeof cursor!=='string'||cursor.length>1024||seen.has(cursor))return false;
      seen.add(cursor);
    }
    return false;
  }
  // This is a fixed HTTP read, not an automatically approved version of a
  // remotely mutable catalogue action. Never accept a caller's URL or options.
  fastify.get('/v1/composio/github-repository-summary', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (Object.keys(request.query ?? {}).length || request.body !== undefined) {
      return reply.code(400).send({ error: 'Repository summary accepts no parameters' });
    }
    const disconnected = watchStreamDisconnect(reply.raw, () => {});
    const signal = AbortSignal.any([disconnected, AbortSignal.timeout(15_000)]);
    return withSession(request, reply, async (session, owner) => {
      if (disconnected.aborted) return;
      const proof = request.headers['x-composio-schema-proof'];
      if (!validSchemaProof(proof, owner, GITHUB_REPO_LIST)) {
        return reply.code(428).send({ error: 'Discover the GitHub repository list first.', code: 'COMPOSIO_SCHEMA_DISCOVERY_REQUIRED' });
      }
      const connected=await guardedConnectionProof(await resolveVerifiedConnection({sdk:injectedClient??composio(),session,owner,toolkit:'github',signal}));
      if (disconnected.aborted) return;
      if(connected.status!=='connected')return reply.code(409).send({ error:'Could not verify an active GitHub connection.',code:'COMPOSIO_CONNECTION_REQUIRED' });
      signal.throwIfAborted();
      if (!validSchemaProof(proof, owner, GITHUB_REPO_LIST)) {
        return reply.code(428).send({ error: 'The repository list discovery expired.', code: 'COMPOSIO_SCHEMA_DISCOVERY_REQUIRED' });
      }
      const githubSdk=injectedClient??composio();
      const freshSession=await refreshReadTarget({request,reply,sdk:githubSdk,session,owner,toolkit:'github',selected:connected,signal});
      if(!freshSession)return;
      if(!await solePrivateGithub(githubSdk,freshSession,owner,connected,signal))return reply.code(428).send({error:'GitHub repository summary requires a verified sole private account.',code:'COMPOSIO_READ_TARGET_UNSUPPORTED'});
      if(await authorizeConnected(request,reply)!==true)return;
      signal.throwIfAborted();
      if (typeof freshSession.proxyExecute !== 'function') {
        return reply.code(503).send({ error: 'GitHub repository summary is unavailable', code: 'COMPOSIO_UNAVAILABLE' });
      }
      if (!validSchemaProof(proof, owner, GITHUB_REPO_LIST)) {
        return reply.code(428).send({ error: 'The repository list discovery expired.', code: 'COMPOSIO_SCHEMA_DISCOVERY_REQUIRED' });
      }
      if((await guardedConnectionProof(connected)).status!=='connected')return reply.code(409).send({error:'Connection has not been independently verified.',code:'COMPOSIO_CONNECTION_REQUIRED'});
      if(connectionAttemptCapability&&await authorizeConnected(request,reply)!==true)return;
      signal.throwIfAborted();
      if(!validSchemaProof(proof,owner,GITHUB_REPO_LIST))return reply.code(428).send({error:'The repository list discovery expired.',code:'COMPOSIO_SCHEMA_DISCOVERY_REQUIRED'});
      const result = await freshSession.proxyExecute({
        toolkit: 'github', endpoint: 'https://api.github.com/user/repos', method: 'GET',
        parameters: [
          { in: 'query', name: 'per_page', value: REPO_LIMIT },
          { in: 'query', name: 'sort', value: 'updated' },
          { in: 'header', name: 'accept', value: 'application/vnd.github+json' },
        ],
      }, { signal, maxRetries: 0 });
      if (disconnected.aborted) return;
      if (result?.resultType !== 'completed' || result.status !== 200 || !Array.isArray(result.data) ||
          result.data.length > REPO_LIMIT || result.data.some(repo =>
            typeof repo?.full_name !== 'string' || !REPO_FULL_NAME.test(repo.full_name) ||
            ['.', '..'].includes(repo.full_name.split('/')[1]) || typeof repo.private !== 'boolean')) {
        return reply.code(502).send({ error: 'GitHub did not confirm a repository summary.', code: 'COMPOSIO_ERROR' });
      }
      const repositories = result.data.map(repo => ({
        name: repo.full_name, private: repo.private, url: 'https://github.com/' + repo.full_name,
      }));
      const links = result.headers?.link ?? result.headers?.Link;
      return { resultType: 'completed', data: {
        repositories, limit: REPO_LIMIT, coverage: 'first_page',
        hasMore: typeof links === 'string' ? /;\s*rel="next"/i.test(links) : repositories.length < REPO_LIMIT ? false : null,
      } };
    });
  });

  // Account routing is a server authorization decision, never a model/tool
  // argument. Direct app arguments may legitimately identify resources such
  // as Stripe account IDs; don't confuse those with Composio credentials.
  // Reject credential selectors at any depth and obvious Composio/Instant
  // account IDs under generic account fields.
  function containsAccountOverride(value) {
    const stack = [value];
    let checked = 0;
    while (stack.length) {
      const current = stack.pop();
      if (current === null || typeof current !== 'object') continue;
      if (++checked > 10_000) return true;
      for (const [key, child] of Object.entries(current)) {
        const normalized = key.replaceAll('_', '').replaceAll('-', '').toLowerCase();
        if (['connectedaccountid', 'connectedaccount', 'composioaccountid', 'composioaccount', 'sessionid'].includes(normalized)) return true;
        if (['accountid', 'account'].includes(normalized) && typeof child === 'string' &&
            /^(?:ca_|conn_|instant_account$)/i.test(child)) return true;
        if (child !== null && typeof child === 'object') stack.push(child);
      }
    }
    return false;
  }

  fastify.post('/v1/composio/execute', async (request, reply) => {
    const { tool, arguments: args, trustedVersion, readConnectionMarker:expectedReadMarker } = request.body ?? {};
    if (typeof tool !== 'string' || !toolSlug.test(tool) || !args || typeof args !== 'object' || Array.isArray(args))
      return reply.code(400).send({ error: 'Invalid tool request' });
    if (tool.startsWith('COMPOSIO_')) return reply.code(400).send({ error: 'Use the dedicated search and connect endpoints' });
    if(!knownRead(tool))return approvalProtocolRequired(reply);
    if (['account', 'accountId', 'account_id', 'connectedAccountId', 'connected_account_id', 'userId', 'user_id', 'sessionId', 'session_id']
        .some(key => Object.hasOwn(request.body, key)) || containsAccountOverride(args))
      return reply.code(400).send({ error: 'Connected-app account routing is managed by AiMagic.', code: 'COMPOSIO_ACCOUNT_OVERRIDE_FORBIDDEN' });
    const reviewRead=()=>reply.code(409).send({error:'Could not confirm the same verified personal read connection. Review this action manually.',code:'COMPOSIO_REVIEW_REQUIRED'});
    if(expectedReadMarker!==undefined&&(typeof expectedReadMarker!=='string'||!markerPattern.test(expectedReadMarker)||!knownRead(tool)||tool==='GITHUB_GET_REPOSITORY_CONTENT'&&!safeGitHubReadMarkerArgs(args)))return reviewRead();
    if(tool==='GITHUB_GET_REPOSITORY_CONTENT'&&!safeGitHubReadMarkerArgs(args))return reviewRead();
    {
      const stack=[{value:args,root:true}];
      while(stack.length){
        const {value,root}=stack.pop();
        for(const [key,child] of Object.entries(value)){
          const normalized=key.replaceAll('_','').replaceAll('-','').toLowerCase();
          if(normalized==='userid'&&!(root&&tool.startsWith('GMAIL_')&&key==='user_id'&&child==='me'))return reviewRead();
          if(['authconfig','authconfigid','readconnectionmarker','account','accountid'].includes(normalized))return reviewRead();
          if(child!==null&&typeof child==='object')stack.push({value:child,root:false});
        }
      }
    }
    if (trustedVersion !== undefined && (typeof trustedVersion !== 'string' || trustedVersion.length > 80))
      return reply.code(400).send({ error: 'Invalid version' });
    // This SDK session.execute contract cannot pin or attest the executed tool version.
    // A metadata read before or after execution is not proof of the version invoked.
    if (trustedVersion !== undefined)
      return reply.code(409).send({ error: 'The executed action version cannot be guaranteed. Review it before running.', code: 'COMPOSIO_REVIEW_REQUIRED' });
    const signal = watchStreamDisconnect(reply.raw, () => {});
    return withSession(request, reply, async (session, owner) => {
      if (signal.aborted) return;
      try {
        const sdk = injectedClient ?? composio();
        const metadata = await sdk.tools.getRawComposioToolBySlug(tool, undefined, { signal, maxRetries: 0 });
        if (signal.aborted) return;
        const toolkit = metadata?.toolkit?.slug;
        const connectionRequired = () => reply.code(409).send({
          error: 'Could not verify a personal connection for this action. Connect your own app and try again.',
          code: 'COMPOSIO_CONNECTION_REQUIRED',
        });
        if (metadata?.slug !== tool || typeof toolkit !== 'string' || !exactSlug.test(toolkit)) return connectionRequired();
        if(!verifiedLegacyRead({tool,metadata,args}))return approvalProtocolRequired(reply);
        if(expectedReadMarker!==undefined&&(!READ_PROVENANCE_TOOLKITS.has(toolkit)||toolkit!==tool.split('_')[0].toLowerCase()||!readOnlyMetadata(metadata,tool)))return reviewRead();
        const selected=await guardedConnectionProof(await resolveVerifiedConnection({sdk,session,owner,toolkit,signal}));
        if(signal.aborted)return;
        if(selected.status!=='connected')return connectionRequired();
        const freshSession=await refreshReadTarget({request,reply,sdk,session,owner,toolkit,selected,signal});
        if(!freshSession)return;
        let options;
        if(selected.status==='connected'){
          const accountId=selected.accountId;
          if(expectedReadMarker!==undefined){
            const actual=readConnectionMarker(owner,toolkit,accountId);
            if(!timingSafeEqual(Buffer.from(expectedReadMarker,'hex'),Buffer.from(actual,'hex')))return reviewRead();
          }
          // Explicit router account selection is unsupported for this project's
          // single-account sessions. The direct API accepts both the stable owner
          // and the exact independently verified private connected account, plus a
          // concrete toolkit version. It never guesses a default account.
          if (toolkit==='googlecalendar'||useExplicitLegacyExecution(freshSession)) {
            const version = metadata.version;
            if (typeof version !== 'string' || !/^[A-Za-z0-9._:-]{1,80}$/.test(version) || version.toLowerCase() === 'latest' || typeof sdk.tools.execute !== 'function')
              return reply.code(422).send({ error: 'The provider did not supply an executable tool version.', code: 'COMPOSIO_ACTION_REJECTED' });
            if(await authorizeConnected(request,reply)!==true)return;
            signal.throwIfAborted();
            if((await guardedConnectionProof(selected)).status!=='connected')return connectionRequired();
            if(connectionAttemptCapability&&await authorizeConnected(request,reply)!==true)return;
            signal.throwIfAborted();
            const outcome = await sdk.tools.execute(tool, { userId: owner, connectedAccountId: accountId, version, arguments: args, allowTracing: false }, { signal, maxRetries: 0 });
            return normalizedExecutionResult(outcome,{legacy:true,expectedReadMarker});
          }
          options = { account: accountId };
        }
        if(expectedReadMarker!==undefined&&!options)return reviewRead();
        if(await authorizeConnected(request,reply)!==true)return;
        signal.throwIfAborted();
        // Compatibility exception: verified known semantic reads may use the
        // session router, which cannot attest a pinned tool version. Never
        // apply this exception to mutations or claim a reviewed version.
        if((await guardedConnectionProof(selected)).status!=='connected')return connectionRequired();
        if(connectionAttemptCapability&&await authorizeConnected(request,reply)!==true)return;
        signal.throwIfAborted();
        const result = await freshSession.execute(tool, args, options, { signal, maxRetries: 0 });
        return normalizedExecutionResult(result,{expectedReadMarker}); // external data never grants review trust
      } catch (error) {
        if (signal.aborted) return;
        const status = composioStatus(error);
        if ((status === 400 || status === 422) && error?.name === 'ComposioToolExecutionError') {
          // A provider rejection isn't an unavailable gateway. Never forward raw provider
          // messages or arguments, and never retry the action here.
          // Retain only bounded numeric metadata and a closed diagnostic category.
          // Never log the provider message, tool arguments, provider account ID, or credentials.
          const apiErrorCode = Number.isSafeInteger(error?.apiErrorCode) ? error.apiErrorCode : null;
          const detail = typeof error?.cause?.details?.message === 'string' ? error.cause.details.message.slice(0, 2000) : '';
          const rejectedReason = /(?:account|connection|connected_account)/i.test(detail) ? 'account_selection'
            : /(?:argument|parameter|schema|validation|field)/i.test(detail) ? 'input_validation'
            : /(?:permission|scope|unauthorized|forbidden)/i.test(detail) ? 'provider_permission'
            : /(?:tool|version|not supported)/i.test(detail) ? 'tool_configuration' : 'unclassified';
          request.log.warn({ status, tool, apiErrorCode, rejectedReason }, 'Composio rejected action');
          return reply.code(422).send({ error: 'Composio rejected this action', code: 'COMPOSIO_ACTION_REJECTED' });
        }
        throw error;
      }
    });
  });

  // Owner-only, read-only diagnostic endpoint exposing non-secret claim state
  // (never raw claim IDs, candidate session IDs, or provider credentials).
  fastify.get('/v1/composio/admin/session-claim', async (request, reply) => {
    if (!request.user?.email || !request.headers.authorization?.startsWith('Bearer ') || Object.hasOwn(request.query ?? {}, 'token') || request.user?.sessionVersion !== 'v2' || request.user?.product !== 'web' || request.user?.impersonated || request.user?.supportSession || request.user?.sessionClient === 'admin-mobile') {
      return reply.code(403).send({ error: 'Owner web authorization required.', code: 'FORBIDDEN' });
    }
    await requireOwner(request, reply);
    if (reply.sent) return reply;
    const targetEmail = typeof request.query?.email === 'string' ? request.query.email.trim().toLowerCase() : '';
    if (!targetEmail) return reply.code(400).send({ error: 'email query parameter is required.', code: 'INVALID_REQUEST' });
    return withBrokerErrors(request, reply, async () => {
      const target = await accountFor(targetEmail);
      if (!target) return reply.code(404).send({ error: 'Account not found.', code: 'NOT_FOUND' });
      const diagnostic = await diagnoseComposioSessionClaim({
        sessions: target.db.collection('composio_sessions'),
        userId: target.owner,
      });
      return reply.code(200).send(diagnostic);
    });
  });

  // Explicit, owner-only, auditable reconciliation for orphaned setupClaim records.
  // Never clears a claim based on elapsed time alone: `adopt` verifies exact
  // provider ownership and private policy via sdk.use(); `clear` stays fenced without
  // independently verifiable provider proof of absence.
  fastify.post('/v1/composio/admin/reconcile-session', async (request, reply) => {
    if (!request.user?.email || !request.headers.authorization?.startsWith('Bearer ') || Object.hasOwn(request.query ?? {}, 'token') || request.user?.sessionVersion !== 'v2' || request.user?.product !== 'web' || request.user?.impersonated || request.user?.supportSession || request.user?.sessionClient === 'admin-mobile') {
      return reply.code(403).send({ error: 'Owner web authorization required.', code: 'FORBIDDEN' });
    }
    await requireOwner(request, reply);
    if (reply.sent) return reply;
    return approvalProtocolRequired(reply);
  });
}

// A stopped SDK create can still have an ambiguous upstream result. Adoption
// verifies the exact existing private session; absence cannot be established by
// a client-provided boolean or a 404 lookup of an arbitrary identifier.
const RECONCILE_STAGES = new Set(['provider_create', 'missing_session_identifier', 'assert_private_session', 'persist_session']);
const RECONCILE_MIN_AGE_MS = 60_000;
async function reconcileComposioSessionClaim({ sessions, userId, claimId, action, sessionId, reason, actor, sdk, log }) {
  const saved = await sessions.findOne({ _id: userId }, SESSION_READ);
  const claim = saved?.setupClaim;
  if (!claim || claim.id !== claimId) {
    return { ok: false, status: 409, code: 'COMPOSIO_CLAIM_MISMATCH', error: 'No matching setup claim found for this account.' };
  }
  // A stage is written only when setup has stopped making provider calls.
  // Unknown/legacy claims remain fenced pending independent investigation.
  if (!(claim.startedAt instanceof Date) || !Number.isFinite(claim.startedAt.getTime()) ||
      Date.now() - claim.startedAt.getTime() < RECONCILE_MIN_AGE_MS || !RECONCILE_STAGES.has(claim.stage)) {
    return { ok: false, status: 409, code: 'COMPOSIO_CLAIM_NOT_RECONCILABLE', error: 'The setup claim is active or its terminal stage is unverified.' };
  }
  if (action === 'clear') {
    return { ok: false, status: 409, code: 'VERIFICATION_REQUIRED', error: 'Session absence cannot be verified safely. The setup claim remains fenced.' };
  }
  if (action !== 'adopt' || !validProviderSessionId(sessionId) || typeof sdk?.use !== 'function') {
    return { ok: false, status: 400, code: 'INVALID_REQUEST', error: 'A verifiable sessionId is required to adopt a claim.' };
  }
  if (Object.hasOwn(claim,'candidateSessionId') && claim.candidateSessionId!==sessionId) {
    return { ok:false,status:409,code:'COMPOSIO_CLAIM_MISMATCH',error:'The requested session does not match the recorded candidate.' };
  }
  const owned = { _id: userId, 'setupClaim.id': claim.id, 'setupClaim.stage': claim.stage,
    'setupClaim.startedAt': claim.startedAt, sessionId: saved.sessionId ?? null,
    ...(Object.hasOwn(claim,'candidateSessionId')&&{'setupClaim.candidateSessionId':claim.candidateSessionId}) };
  const verified = await sdk.use(sessionId, undefined, { signal: AbortSignal.timeout(SETUP_TIMEOUT_MS), maxRetries: 0 });
  // Do not migrate or otherwise mutate the provider while reconciling: a
  // restrictive migration can be considered separately if needed.
  assertPrivateSession(verified, userId, sessionId);
  const updatedAt = new Date();
  const write = await sessions.updateOne(owned, { $set: { sessionId, updatedAt,
    lastReconciliation: { action, claimId: claim.id, claimStage: claim.stage, actor, reason, at: updatedAt }
  }, $unset: { setupClaim: '' } }, SESSION_WRITE);
  if (!write?.acknowledged || write.matchedCount !== 1) {
    return { ok: false, status: 409, code: 'COMPOSIO_CLAIM_MISMATCH', error: 'Setup claim changed before reconciliation completed.' };
  }
  // Free-form operator text and identifiers remain in the protected record, not logs.
  log?.info?.({ action: 'adopt', claimStage: claim.stage }, 'Composio setup claim reconciled');
  return { ok: true, action: 'adopt', sessionId, claimStage: claim.stage };
}

async function diagnoseComposioSessionClaim({ sessions, userId, now = Date.now() }) {
  const saved = await sessions.findOne({ _id: userId }, SESSION_READ);
  const claim = saved?.setupClaim;
  if (!claim) return { hasClaim: false };
  const claimRef = claimReference(userId, claim.id);
  return {
    hasClaim: true,
    ...(claimRef ? { claimRef } : {}),
    stage: typeof claim.stage === 'string' && claim.stage ? claim.stage : 'unknown',
    ageMs: claim.startedAt instanceof Date && Number.isFinite(claim.startedAt.getTime()) ? Math.max(0, now - claim.startedAt.getTime()) : null,
    hasCandidateId: validProviderSessionId(claim.candidateSessionId),
    lastErrorReason: CLAIM_ERROR_REASONS.has(claim.lastErrorReason) ? claim.lastErrorReason : null,
  };
}

// Internal, reusable broker policy checks. They expose no HTTP endpoint.
export { composio, assertPrivateSession, exactToolkit, toolkitConnectionState, useExplicitLegacyExecution, readOnlyMetadata, composioStatus, reconcileComposioSessionClaim, diagnoseComposioSessionClaim };
