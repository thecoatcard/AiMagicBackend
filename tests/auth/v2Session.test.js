import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  installations: [],
  refreshTokens: [],
  users: new Map(),
  failRefreshInsert: false,
  sharedRead: vi.fn().mockResolvedValue(null),
}));

function matches(record, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === '$or') return expected.some(clause => matches(record, clause));
    if (expected === null) return record[key] == null;
    if (expected && typeof expected === 'object' && '$gt' in expected) return record[key] > expected.$gt;
    return record[key] === expected;
  });
}

function applySet(record, update) {
  for (const [key, value] of Object.entries(update.$set ?? {})) record[key] = value;
}

const db = vi.hoisted(() => ({
  collection(name) {
    const source = name === 'installations' ? state.installations : state.refreshTokens;
    return {
      insertOne: vi.fn(async record => {
        if (name === 'refresh_tokens' && state.failRefreshInsert) throw new Error('refresh persistence failed');
        source.push({ ...record });
        return { insertedId: record.installation_id ?? record.token_id };
      }),
      findOne: vi.fn(async filter => source.find(record => matches(record, filter)) ?? null),
      find: vi.fn(filter => ({
        sort: () => ({
          toArray: async () => source.filter(record => matches(record, filter)).sort((a, b) => b.created_at - a.created_at),
        }),
      })),
      updateOne: vi.fn(async (filter, update) => {
        const record = source.find(item => matches(item, filter));
        if (!record) return { modifiedCount: 0 };
        applySet(record, update);
        return { modifiedCount: 1 };
      }),
      updateMany: vi.fn(async (filter, update) => {
        const found = source.filter(record => matches(record, filter));
        found.forEach(record => applySet(record, update));
        return { modifiedCount: found.length };
      }),
      findOneAndUpdate: vi.fn(async (filter, update) => {
        const record = source.find(item => matches(item, filter));
        if (!record) return null;
        const before = { ...record };
        applySet(record, update);
        return before;
      }),
      createIndex: vi.fn().mockResolvedValue('ok'),
    };
  },
}));

vi.mock('../../src/db/client.js', () => ({ getDb: vi.fn(async () => db) }));
vi.mock('../../src/redis/client.js', () => ({
  getRedis: () => ({ get: state.sharedRead, set: vi.fn().mockResolvedValue('OK'), del: vi.fn().mockResolvedValue(1) }),
}));
vi.mock('../../src/redis/systemConfig.js', () => ({
  getMaxSessionsUser: vi.fn().mockResolvedValue(1),
  getMaxSessionsAdmin: vi.fn().mockResolvedValue(3),
}));
vi.mock('../../src/config.js', () => ({ config: { jwtSecret: 'v2-test-secret' } }));
vi.mock('../../src/db/users.js', () => ({
  getUser: vi.fn(async (email, { authOnly } = {}) => state.users.get(email) ??
    (authOnly ? [...state.users.values()].find(user => user.email.toLowerCase() === email.toLowerCase()) : null) ?? null),
  getUserForLogin: vi.fn(async email => [...state.users.values()].find(user => user.email.toLowerCase() === email) ?? null),
}));

import { clearInstallationAuthCache, createInstallationSession, logoutInstallationSession, rotateInstallationSession, validateInstallationAccessToken } from '../../src/auth/v2Session.js';
import { config } from '../../src/config.js';
import { revokeInstallation, createInstallation } from '../../src/db/installations.js';
import { issueRefreshToken } from '../../src/db/refreshTokens.js';
import jwt from 'jsonwebtoken';
import { revokeRefreshTokensForInstallation } from '../../src/db/refreshTokens.js';
import { getMaxSessionsUser } from '../../src/redis/systemConfig.js';

beforeEach(() => {
  state.installations.length = 0;
  state.refreshTokens.length = 0;
  state.failRefreshInsert = false;
  state.sharedRead.mockReset().mockResolvedValue(null);
  state.users.clear();
  state.users.set('user@example.test', { email: 'user@example.test', _id:'fixture-account', role: 'user', plan: 'free', status: 'active',has_retirement:false });
});

// Simulate credentials issued before account binding was introduced. These
// legacy rows remain readable/refreshable but new enrollment cannot issue them.
async function seedLegacySession(input){
  const installation=await createInstallation({...input,accountId:undefined});
  const refresh=await issueRefreshToken({accountEmail:input.accountEmail,installationId:installation.installation_id});
  const accessToken=jwt.sign({typ:'gateway_access_v2',email:input.accountEmail,role:input.role,plan:input.plan,product:input.product,installation_id:installation.installation_id},config.jwtSecret,{audience:'gateway',expiresIn:900});
  return {installation,accessToken,refreshToken:refresh.token};
}
describe('v2 installation session lifecycle', () => {
  it('rejects cached old credentials after the same email is assigned to a different account', async () => {
    const email = 'user@example.test';
    const original = state.users.get(email);
    state.users.set(email, { ...original, _id: 'fixture-original' });
    const session = await createInstallationSession({
      accountEmail: email, expectedAccountId:'fixture-original', product: 'web', platform: 'web', version: 'fixture',
    });
    expect((await validateInstallationAccessToken(session.accessToken)).valid).toBe(true);
    state.users.set(email, { ...original, _id: 'fixture-new', has_retirement: true });
    expect(await validateInstallationAccessToken(session.accessToken)).toMatchObject({ valid: false });
    expect(await rotateInstallationSession(session.refreshToken, { web: true })).toEqual({ status: 'revoked' });
    const replacement = await createInstallationSession({
      accountEmail: email, expectedAccountId:'fixture-new', product: 'web', platform: 'web', version: 'fixture',
    });
    expect((await validateInstallationAccessToken(replacement.accessToken)).valid).toBe(true);
  });

  const input = {
    accountEmail: 'user@example.test',
    expectedAccountId:'fixture-account',
    role: 'user',
    plan: 'free',
    product: 'web',
    platform: 'web',
    version: '2026.11.30',
  };

  it('fails closed when the concurrent session limit lookup fails', async () => {
    const first = await createInstallationSession(input);
    getMaxSessionsUser.mockRejectedValueOnce(new Error('limit unavailable'));
    await expect(createInstallationSession(input)).rejects.toThrow('limit unavailable');
    expect(state.installations.find(row => row.installation_id === first.installation.installation_id).revoked_at).toBeFalsy();
    expect(state.refreshTokens.filter(row => !row.revoked_at)).toHaveLength(1);
  });

  it('stores only a refresh-token hash and issues a short access token', async () => {
    const session = await createInstallationSession(input);

    expect(session.accessExpiresIn).toBe(900);
    expect(session.refreshToken).toHaveLength(64);
    expect(state.installations).toHaveLength(1);
    expect(state.refreshTokens).toHaveLength(1);
    expect(state.refreshTokens[0]).toMatchObject({
      account_email: input.accountEmail,
      installation_id: session.installation.installation_id,
      used_at: null,
      revoked_at: null,
    });
    expect(state.refreshTokens[0].token_hash).not.toBe(session.refreshToken);
    expect(JSON.stringify(state.refreshTokens[0])).not.toContain(session.refreshToken);
  });

  it('does not populate the local cache from shared hits when local caching is disabled', async () => {
    const original = config.fastPathFor;
    vi.stubEnv('AUTH_CACHE_TTL_MS', '0');
    config.fastPathFor = () => true;
    clearInstallationAuthCache();
    try {
      const session = await seedLegacySession(input);
      state.sharedRead.mockClear().mockResolvedValue(JSON.stringify({
        valid: true, email: input.accountEmail, role: 'user', plan: 'free', product: 'web',
        installationId: session.installation.installation_id,
      }));
      await expect(validateInstallationAccessToken(session.accessToken)).resolves.toMatchObject({ valid: true });
      await expect(validateInstallationAccessToken(session.accessToken)).resolves.toMatchObject({ valid: true });
      expect(state.sharedRead).toHaveBeenCalledTimes(2);
    } finally {
      if (original === undefined) delete config.fastPathFor;
      else config.fastPathFor = original;
      vi.unstubAllEnvs();
      clearInstallationAuthCache();
    }
  });

  it('uses the current account status and role across local and shared installation caches', async () => {
    const original = config.fastPathFor;
    config.fastPathFor = () => true;
    clearInstallationAuthCache();
    try {
      const session = await seedLegacySession(input);
      state.sharedRead.mockResolvedValue(JSON.stringify({
        valid: true, email: input.accountEmail, role: 'admin', plan: 'premium', product: 'web',
        installationId: session.installation.installation_id,
      }));
      state.users.set(input.accountEmail, { email: input.accountEmail, role: 'user', plan: 'free', status: 'active' });
      await expect(validateInstallationAccessToken(session.accessToken)).resolves.toMatchObject({ valid: true, role: 'user', plan: 'free' });
      state.users.get(input.accountEmail).status = 'blocked';
      await expect(validateInstallationAccessToken(session.accessToken)).resolves.toEqual({ valid: false, reason: 'account_unavailable' });
      clearInstallationAuthCache();
      await expect(validateInstallationAccessToken(session.accessToken)).resolves.toEqual({ valid: false, reason: 'account_unavailable' });
    } finally {
      if (original === undefined) delete config.fastPathFor;
      else config.fastPathFor = original;
      clearInstallationAuthCache();
    }
  });

  it('revokes an installation if creating its refresh-token family fails', async () => {
    state.failRefreshInsert = true;

    await expect(createInstallationSession(input)).rejects.toThrow('refresh persistence failed');

    expect(state.installations).toHaveLength(1);
    expect(state.installations[0]).toMatchObject({ state: 'revoked', revocation_reason: 'refresh_token_issue_failed' });
  });

  it('keeps the stored mixed-case account usable through issuance and refresh', async () => {
    const email = 'Legacy@Example.test';
    state.users.set(email, { email, _id:'fixture-mixed-account',status: 'active', role: 'user' });
    const session = await createInstallationSession({ ...input, accountEmail: email, expectedAccountId:'fixture-mixed-account' });
    expect(await validateInstallationAccessToken(session.accessToken)).toMatchObject({ valid: true, email });
    const second = await rotateInstallationSession(session.refreshToken, { web: true });
    expect(await validateInstallationAccessToken(second.accessToken)).toMatchObject({ valid: true, email });
  });

  it('advises recovery only for a confirmed revoked Coatcard installation and its bound active account', async () => {
    const session = await createInstallationSession({ ...input, product: 'coatcard', platform: 'windows' });
    const id = session.installation.installation_id;
    const binding = { web: false, installationId: id };
    await revokeInstallation(id, 'operator');
    await revokeRefreshTokensForInstallation(id, 'operator');
    expect(await rotateInstallationSession(session.refreshToken, binding)).toEqual({ status: 'installation_revoked' });
    expect(await validateInstallationAccessToken(session.accessToken)).toEqual({ valid: false, reason: 'installation_revoked' });
    expect(state.refreshTokens).toHaveLength(1);
    expect(state.refreshTokens[0].used_at).toBeNull();

    state.users.get(input.accountEmail).status = 'blocked';
    expect(await rotateInstallationSession(session.refreshToken, binding)).toEqual({ status: 'invalid' });
    expect(await validateInstallationAccessToken(session.accessToken)).toEqual({ valid: false, reason: 'invalid_token' });
  });

  it.each(['refresh-family-only', 'no-installation-row', 'expired', 'consumed', 'different-product'])(
    'keeps recovery unknown without authoritative proof (%s)',
    async (scenario) => {
      const session = await createInstallationSession({
        ...input, product: scenario === 'different-product' ? 'flow' : 'coatcard', platform: 'windows',
      });
      const id = session.installation.installation_id;
      if (scenario === 'no-installation-row') state.installations.length = 0;
      else if (scenario !== 'refresh-family-only') await revokeInstallation(id, 'operator');
      await revokeRefreshTokensForInstallation(id, 'operator');
      if (scenario === 'expired') state.refreshTokens[0].expires_at = new Date(0);
      if (scenario === 'consumed') state.refreshTokens[0].used_at = new Date();
      expect(await rotateInstallationSession(session.refreshToken, { web: false, installationId: id }))
        .toEqual({ status: 'invalid' });
      if (scenario === 'no-installation-row') {
        expect(await validateInstallationAccessToken(session.accessToken))
          .toEqual({ valid: false, reason: 'invalid_token' });
      }
      expect(state.refreshTokens).toHaveLength(1);
    },
  );

  it('does not consume or revoke a token for another device or another session type', async () => {
    const web = await createInstallationSession(input);
    const native = await createInstallationSession({ ...input, product: 'flow', platform: 'windows' });
    const binding = { web: false, installationId: native.installation.installation_id };
    await logoutInstallationSession('x'.repeat(48), binding);
    await logoutInstallationSession(web.refreshToken, binding);
    await logoutInstallationSession(native.refreshToken, { web: true });
    expect(await rotateInstallationSession(web.refreshToken, binding)).toEqual({ status: 'mismatch' });
    expect(state.refreshTokens.every(token => !token.used_at && !token.revoked_at)).toBe(true);
    expect(state.installations.every(row => row.state === 'active')).toBe(true);
    await logoutInstallationSession(native.refreshToken, { web: false });
    expect((await validateInstallationAccessToken(native.accessToken)).valid).toBe(false);
    expect((await rotateInstallationSession(web.refreshToken, { web: true })).status).toBe('rotated');
  });

  it('rotates a token once and revokes the whole family on replay', async () => {
    const initial = await createInstallationSession(input);
    const refreshed = await rotateInstallationSession(initial.refreshToken);

    expect(refreshed.status).toBe('rotated');
    expect(refreshed.refreshToken).not.toBe(initial.refreshToken);
    expect(state.refreshTokens).toHaveLength(2);
    expect(state.refreshTokens[0].used_at).toBeInstanceOf(Date);
    expect(state.refreshTokens[0].replaced_by).toBe(state.refreshTokens[1].token_id);

    // Past the short retry grace window a reused token is treated as theft.
    state.refreshTokens[0].used_at = new Date(Date.now() - 120_000);
    await expect(rotateInstallationSession(initial.refreshToken)).resolves.toEqual({ status: 'replay' });
    expect(state.refreshTokens.every(record => record.revoked_at instanceof Date)).toBe(true);
  });

  it('rejects a revoked installation and a blocked account on token validation', async () => {
    const session = await createInstallationSession(input);
    expect(await validateInstallationAccessToken(session.accessToken)).toMatchObject({ valid: true, product: 'web' });

    await revokeInstallation(session.installation.installation_id);
    expect(await validateInstallationAccessToken(session.accessToken)).toEqual({ valid: false, reason: 'installation_revoked' });

    const next = await createInstallationSession(input);
    state.users.set(input.accountEmail, { ...state.users.get(input.accountEmail), status: 'blocked' });
    expect(await validateInstallationAccessToken(next.accessToken)).toEqual({ valid: false, reason: 'account_unavailable' });
  });
});

describe('per product session limit', () => {
  const login = (product, email = 'user@example.test') => createInstallationSession({ accountEmail: email, expectedAccountId:'fixture-account', role: 'user', product, platform: product === 'web' ? 'web' : 'windows', version: '1.0.0' });

  it('keeps a new installation usable if a saved session limit is below one', async () => {
    getMaxSessionsUser.mockResolvedValueOnce(-2);
    const session = await login('flow');
    expect(session.superseded).toBe(0);
    expect(state.installations).toHaveLength(1);
    expect(state.installations[0].state).toBe('active');
  });

  it('keeps one active login per product and signs the previous device out', async () => {
    const first = await login('flow');
    // Same millisecond timestamps would make the order ambiguous in the mock.
    state.installations[0].created_at = new Date(Date.now() - 1000);
    const second = await login('flow');
    expect(second.superseded).toBe(1);
    expect(await validateInstallationAccessToken(second.accessToken)).toMatchObject({ valid: true });
    expect(await validateInstallationAccessToken(first.accessToken)).toMatchObject({ valid: false, reason: 'installation_revoked' });
    expect((await rotateInstallationSession(first.refreshToken)).status).not.toBe('rotated');
  });

  it('does not log out other apps when one app signs in', async () => {
    const web = await login('web');
    const flow = await login('flow');
    const dictation = await login('dictation');
    for (const session of [web, flow, dictation]) {
      expect(await validateInstallationAccessToken(session.accessToken)).toMatchObject({ valid: true });
    }
    expect(dictation.superseded).toBe(0);
  });

  it('keeps one usable session when two installations sign in concurrently', async () => {
    const attempts = await Promise.allSettled([login('flow'), login('flow')]);
    expect(state.installations.filter(item => item.state === 'active')).toHaveLength(1);
    const checks = await Promise.all(attempts.filter(a => a.status === 'fulfilled')
      .map(a => validateInstallationAccessToken(a.value.accessToken)));
    expect(checks.filter(check => check.valid)).toHaveLength(1);
  });
});

describe('refresh token retry after a lost response', () => {
  it('keeps the session when the same token is retried right away', async () => {
    const session = await createInstallationSession({ accountEmail: 'user@example.test', expectedAccountId:'fixture-account', role: 'user', product: 'dictation', platform: 'android', version: '1.0.0' });
    expect((await rotateInstallationSession(session.refreshToken)).status).toBe('rotated');
    expect((await rotateInstallationSession(session.refreshToken)).status).toBe('rotated');
  });

  it('still treats a late replay as theft and revokes the family', async () => {
    const session = await createInstallationSession({ accountEmail: 'user@example.test', expectedAccountId:'fixture-account', role: 'user', product: 'dictation', platform: 'android', version: '1.0.0' });
    await rotateInstallationSession(session.refreshToken);
    state.refreshTokens.forEach(record => { if (record.used_at) record.used_at = new Date(Date.now() - 120_000); });
    expect((await rotateInstallationSession(session.refreshToken)).status).toBe('replay');
  });
});


describe('verified immutable account identity contract',()=>{
  const email='user@example.test', first='65c0a10123456789abcdef01', second='65c0a10123456789abcdef02';
  const input={accountEmail:email,role:'user',plan:'free',product:'flow',platform:'windows',version:'fixture'};
  it('returns identical verified accountId on installation login, refresh, and strict fresh access validation',async()=>{
    state.users.set(email,{...state.users.get(email),_id:first,has_retirement:false});
    const login=await createInstallationSession({...input,expectedAccountId:first});
    expect(login.user).toEqual({email,role:'user',plan:'free',accountId:first});
    expect(login.installation.account_id).toBe(first);
    const verified=await validateInstallationAccessToken(login.accessToken,{requireVerifiedIdentity:true});
    expect(verified).toMatchObject({valid:true,accountId:first,verifiedAccountId:first,installationId:login.installation.installation_id});
    const refreshed=await rotateInstallationSession(login.refreshToken,{web:false,installationId:login.installation.installation_id});
    expect(refreshed.user).toEqual(login.user);
    expect(refreshed.installation.installation_id).toBe(login.installation.installation_id);
  });
  it('old unbound v2 credentials preserve legacy reads and refresh but cannot obtain verified immutable identity',async()=>{
    const login=await seedLegacySession(input);
    state.users.set(email,{...state.users.get(email),_id:first,has_retirement:false});
    expect(await validateInstallationAccessToken(login.accessToken)).toMatchObject({valid:true});
    expect((await validateInstallationAccessToken(login.accessToken)).verifiedAccountId).toBeUndefined();
    expect(await validateInstallationAccessToken(login.accessToken,{requireVerifiedIdentity:true})).toEqual({valid:false,reason:'identity_unverified'});
    const refreshed=await rotateInstallationSession(login.refreshToken,{web:false,installationId:login.installation.installation_id});
    expect(refreshed.status).toBe('rotated');
    expect(refreshed.user).toEqual({email,role:'user',plan:'free'});
  });
  it('fails old unbound, stale and malformed enrollment after reusable email retirement, accepts positively bound fresh replacement',async()=>{
    state.users.set(email,{...state.users.get(email),_id:second,has_retirement:true});
    for(const expectedAccountId of [null,undefined,' ',['wrong']]){
      await expect(createInstallationSession({...input,expectedAccountId})).rejects.toThrow('IDENTITY_REAUTH_REQUIRED');
    }
    await expect(createInstallationSession({...input,expectedAccountId:first})).rejects.toThrow('ACCOUNT_UNAVAILABLE');
    expect(state.installations).toHaveLength(0);
    expect((await createInstallationSession({...input,expectedAccountId:second})).user.accountId).toBe(second);
  });
  it('refuses unbound enrollment even for a never-retired or multiply represented email; fresh bound auth works',async()=>{
    state.users.set(email,{...state.users.get(email),_id:first,has_retirement:false});
    await expect(createInstallationSession({...input,expectedAccountId:null})).rejects.toThrow('IDENTITY_REAUTH_REQUIRED');
    state.users.set(email.toUpperCase(),{...state.users.get(email),email:email.toUpperCase(),_id:second});
    await expect(createInstallationSession({...input,expectedAccountId:undefined})).rejects.toThrow('IDENTITY_REAUTH_REQUIRED');
    expect(state.installations).toHaveLength(0);
    expect((await createInstallationSession({...input,expectedAccountId:first})).user.accountId).toBe(first);
  });
  it('strict verified identity bypasses a warmed installation cache and refuses immediate external revocation',async()=>{
    state.users.set(email,{...state.users.get(email),_id:first,has_retirement:false});
    const login=await createInstallationSession({...input,expectedAccountId:first});
    const id=login.installation.installation_id;
    vi.stubEnv('AUTH_CACHE_TTL_MS','15000');clearInstallationAuthCache();
    try {
      expect((await validateInstallationAccessToken(login.accessToken)).valid).toBe(true);
      await revokeInstallation(id,'fixture-other-worker');
      expect((await validateInstallationAccessToken(login.accessToken)).valid).toBe(true);
      expect(await validateInstallationAccessToken(login.accessToken,{requireVerifiedIdentity:true})).toEqual({valid:false,reason:'installation_revoked'});
    } finally {vi.unstubAllEnvs();clearInstallationAuthCache();}
  });
  it('verified account identity from an older session cannot cross replacement account or mismatch installation',async()=>{
    state.users.set(email,{...state.users.get(email),_id:first,has_retirement:false});
    const login=await createInstallationSession({...input,expectedAccountId:first}),id=login.installation.installation_id;
    state.users.set(email,{...state.users.get(email),_id:second,has_retirement:true});
    expect(await validateInstallationAccessToken(login.accessToken,{requireVerifiedIdentity:true})).toMatchObject({valid:false});
    expect(await rotateInstallationSession(login.refreshToken,{web:false,installationId:id})).toEqual({status:'revoked'});
  });
});

it('Android v2 rotation and revocation are isolated from desktop and disabled deployments', async()=>{
  const email='user@example.test', accountId='fixture-account';
  const desktop=await createInstallationSession({accountEmail:email,expectedAccountId:accountId,product:'flow',platform:'windows',version:'fixture'});
  const input={accountEmail:email,expectedAccountId:accountId,product:'flow_android',platform:'android',version:'fixture'};
  config.flowAndroidEnabled=false;
  try {
    await expect(createInstallationSession(input)).rejects.toThrow('ACCOUNT_UNAVAILABLE');
    config.flowAndroidEnabled=true;
    await expect(createInstallationSession({...input,platform:'windows'})).rejects.toThrow('ACCOUNT_UNAVAILABLE');
    const android=await createInstallationSession(input);
    expect(await validateInstallationAccessToken(android.accessToken)).toMatchObject({valid:true,product:'flow_android',accountId,verifiedAccountId:accountId});
    expect(await validateInstallationAccessToken(desktop.accessToken)).toMatchObject({valid:true,product:'flow'});
    expect(await rotateInstallationSession(android.refreshToken,{web:false,installationId:desktop.installation.installation_id})).toMatchObject({status:'mismatch'});
    expect(await rotateInstallationSession(android.refreshToken,{web:true})).toMatchObject({status:'mismatch'});
    const next=await rotateInstallationSession(android.refreshToken,{web:false,installationId:android.installation.installation_id});
    expect(next.status).toBe('rotated');
    config.flowAndroidEnabled=false;
    expect(await validateInstallationAccessToken(next.accessToken)).toMatchObject({valid:false,reason:'product_unavailable'});
    expect(await rotateInstallationSession(next.refreshToken,{web:false,installationId:android.installation.installation_id})).toMatchObject({status:'invalid'});
    expect(await validateInstallationAccessToken(desktop.accessToken)).toMatchObject({valid:true,product:'flow'});
    config.flowAndroidEnabled=true;
    expect(await validateInstallationAccessToken(next.accessToken)).toMatchObject({valid:true,product:'flow_android'});
    await logoutInstallationSession(next.refreshToken,{web:false,installationId:android.installation.installation_id});
    expect(await validateInstallationAccessToken(next.accessToken)).toMatchObject({valid:false});
    expect(await validateInstallationAccessToken(desktop.accessToken)).toMatchObject({valid:true,product:'flow'});
    const replacement=await createInstallationSession(input);
    state.users.set(email,{...state.users.get(email),_id:'different-account',has_retirement:true});
    expect(await validateInstallationAccessToken(replacement.accessToken)).toMatchObject({valid:false});
  } finally {delete config.flowAndroidEnabled;}
});
