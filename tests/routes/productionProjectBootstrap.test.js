
import { describe, it, expect, vi } from 'vitest';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import Fastify from 'fastify';
import { productionDescriptorBytes, verifyProductionProjectBootstrap, isProductionProjectBootstrap,
  readProductionProjectBootstrap } from '../../src/services/productionProjectBootstrap.js';
import { createProductionNativeVerifierBindings } from '../../src/services/productionNativeVerifierBindings.js';
import { projectVerifierCapabilityRoutes } from '../../src/routes/composioProjectVerifierRoutes.js';

const sha = v => createHash('sha256').update(v).digest('hex');
const fp = k => sha(k.export({ format: 'der', type: 'spki' }));
const pub = k => k.export({ format: 'pem', type: 'spki' });
const origin = 'https://aimagicbackend.onrender.com';
const projectId = 'pr_4l40cjUfzENv';
const accountId = '123456789012345678901234';
const principal = Object.freeze({ owner: 'aimagic_' + accountId, accountId, installationId: 'install-1', sessionEpoch: 'install-1', product: 'flow' });

function fixture() {
  const root = generateKeyPairSync('ed25519');
  const provider = generateKeyPairSync('ed25519');
  const authority = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  // Ephemeral keys, local-only proof checks. Never used to contact an issuer
  // or production provider. This issuer value is illustrative, not selected
  // or provisioned by the owner.
  let clock = Date.now();
  const d = { v: 1, realm: 'production', projectId, reviewOrigin: origin, rpId: new URL(origin).hostname,
    authorityIssuer: 'https://review.service-domain-not-configured.com', authorityAudience: 'flow-review',
    authorityKeySha256: fp(authority.publicKey), providerKeySha256: fp(provider.publicKey),
    releaseSha: 'b'.repeat(40), holderDirectoryDigest: sha('synthetic-holder-document'),
    ingressPolicyDigest: sha('synthetic-ingress-document'), issuedAtMs: clock - 100,
    expiresAtMs: clock + 60_000, toolkits: [{ toolkit: 'gmail', authConfigId: 'ac_PmehsxyHcRps', policyDigest: sha('policy'), profile: null }] };
  const signed = (descriptor = d) => ({
    descriptor, signature: sign(null, productionDescriptorBytes(descriptor), root.privateKey).toString('base64url'),
    rootPublicKeyPem: pub(root.publicKey), providerPublicKeyPem: pub(provider.publicKey),
    authorityPublicKeyPem: pub(authority.publicKey), expectedRootSha256: fp(root.publicKey),
    expectedReleaseSha: d.releaseSha, expectedAuthorityIssuer: d.authorityIssuer, now: () => clock });
  return { d, signed, root, provider, authority, setClock: v => { clock = v; } };
}

describe('independently signed production bootstrap proof (not an activation grant)', () => {
  it('requires exact signed descriptor, three distinct public keys, release, project, issuer and managed config', () => {
    const f = fixture(), proof = verifyProductionProjectBootstrap(f.signed());
    expect(isProductionProjectBootstrap(proof)).toBe(true);
    expect(proof.authority.issuer).toBe(f.d.authorityIssuer);
    expect(proof.authority.publicKeyFingerprint).toBe(f.d.authorityKeySha256);
    expect(Object.isFrozen(proof.descriptor.toolkits[0])).toBe(true);
    expect(proof.descriptor.toolkits[0].authConfigId).toBe('ac_PmehsxyHcRps');
    expect(isProductionProjectBootstrap({ ...proof })).toBe(false);
    f.setClock(f.d.expiresAtMs);
    expect(isProductionProjectBootstrap(proof)).toBe(false);
  });

  it('rejects tamper, unrelated keys, wrong release, malformed issuer, or fixture realm even if signed', () => {
    const f = fixture();
    for (const delta of [
      { realm: 'local-fixture' }, { reviewOrigin: 'https://review.fixture.invalid' }, { authorityIssuer: 'https://issuer.invalid' },
      { authorityIssuer: origin }, { authorityIssuer: 'https://127.0.0.1' }, { projectId: 'other' },
      { releaseSha: 'f'.repeat(40) }, { holderDirectoryDigest: f.d.ingressPolicyDigest },
      { toolkits: [{ ...f.d.toolkits[0], authConfigId: 'foreign-config' }] },
      { toolkits: [{ ...f.d.toolkits[0], toolkit: 'docnify', authConfigId: 'ac_oc_o3mkx17Rx' }] },
      { toolkits: [{ ...f.d.toolkits[0], profile: { tool: 'GMAIL_FIXTURE_PROFILE', version: 'fixture-v1', inputSchemaSha256: sha('i'), outputSchemaSha256: sha('o') } }] },
    ]) {
      expect(verifyProductionProjectBootstrap(f.signed({ ...f.d, ...delta }))).toBeNull();
    }
    expect(verifyProductionProjectBootstrap({ ...f.signed(), expectedRootSha256: sha('wrong-root') })).toBeNull();
    expect(verifyProductionProjectBootstrap({ ...f.signed(), providerPublicKeyPem: pub(f.root.publicKey) })).toBeNull();
    const altered = { ...f.signed(), descriptor: { ...f.d, holderDirectoryDigest: sha('other') } };
    expect(verifyProductionProjectBootstrap(altered)).toBeNull();
    expect(verifyProductionProjectBootstrap({ ...f.signed(), descriptor: { ...f.d, extra: 'unexpected' } })).toBeNull();
  });

  it('secret-store startup flags alone never establish trust; all exact public proof inputs are required', () => {
    const f = fixture(), input = f.signed(), env = {
      COMPOSIO_PROJECT_VERIFIER_ENABLED: 'true', EXTERNAL_REVIEW_SETUP_ENABLED: 'true',
      COMPOSIO_PROJECT_VERIFIER_PROJECT_ID: projectId, COMPOSIO_PROJECT_VERIFIER_ORIGIN: origin,
      COMPOSIO_PROJECT_VERIFIER_RELEASE_SHA: f.d.releaseSha, RENDER_GIT_COMMIT: f.d.releaseSha,
    };
    expect(readProductionProjectBootstrap(env)).toBeNull();
    Object.assign(env, {
      COMPOSIO_PROJECT_VERIFIER_DESCRIPTOR: JSON.stringify(f.d),
      COMPOSIO_PROJECT_VERIFIER_SIGNATURE: input.signature,
      COMPOSIO_PROJECT_VERIFIER_ROOT_PUBLIC_KEY: input.rootPublicKeyPem,
      COMPOSIO_PROJECT_VERIFIER_AUTHORITY_PUBLIC_KEY: input.authorityPublicKeyPem,
      COMPOSIO_PROJECT_VERIFIER_PROVIDER_PUBLIC_KEY: input.providerPublicKeyPem,
      COMPOSIO_PROJECT_VERIFIER_ROOT_SHA256: input.expectedRootSha256,
      COMPOSIO_PROJECT_VERIFIER_AUTHORITY_ISSUER: input.expectedAuthorityIssuer,
    });
    expect(isProductionProjectBootstrap(readProductionProjectBootstrap(env))).toBe(true);
    expect(readProductionProjectBootstrap({ ...env, EXTERNAL_REVIEW_SETUP_ENABLED: 'false' })).toBeNull();
    expect(readProductionProjectBootstrap({ ...env, RENDER_GIT_COMMIT: 'a'.repeat(40) })).toBeNull();
  });

  it('never enables a production route from a valid-shaped preflight proof without a production capability', async () => {
    const f = fixture(), bootstrap = verifyProductionProjectBootstrap(f.signed());
    const app = Fastify({ disableRequestLogging: true });
    const callback = vi.fn(async () => true);
    await app.register(projectVerifierCapabilityRoutes, { enabled: true, bootstrap, expectedOrigin: origin,
      expectedProjectId: projectId, trustProxyTls: true, capability: { trust: bootstrap },
      authorizeNative: callback, resolveNativeSession: callback, verifyExternalReviewAuthority: callback });
    try {
      const r = await app.inject({ url: '/v3/composio/project-verifier/callback?session_uri=local-canary',
        headers: { host: new URL(origin).host, 'x-forwarded-proto': 'https' } });
      expect(r.statusCode).toBe(503);
      expect(r.headers['cache-control']).toBe('private, no-store');
      expect(callback).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});

describe('production native verifier bindings', () => {
  function nativeFixture() {
    const bootstrap = verifyProductionProjectBootstrap(fixture().signed());
    const identity = { valid: true, verifiedAccountId: accountId, accountId, installationId: principal.installationId, product: 'flow' };
    const installation = { installation_id: principal.installationId, account_id: accountId, account_email: 'fixture@synthetic.invalid',
      product: 'flow', state: 'active', revoked_at: null };
    const user = { _id: accountId, email: installation.account_email, status: 'active' };
    const saved = { _id: principal.owner, sessionId: 'existing-session' };
    const session = { sessionId: saved.sessionId, configVersion: 1, config: { user_id: principal.owner, instant: false,
      auth_configs: { gmail: 'ac_PmehsxyHcRps' } }, toolkits: vi.fn(async () => ({ items: [{ slug: 'gmail', isNoAuth: false,
        connection: { isActive: false, connectedAccount: null } }] })) };
    const validateIdentity = vi.fn(async () => identity), lookupInstallation = vi.fn(async () => installation);
    const lookupUser = vi.fn(async () => user), findOne = vi.fn(async () => saved);
    const sdk = { use: vi.fn(async () => session), connectedAccounts: { completeAuth: vi.fn(), list: vi.fn() } };
    const maintenance = vi.fn(async () => false);
    const bindings = createProductionNativeVerifierBindings({ bootstrap, validateIdentity, lookupInstallation, lookupUser,
      dbLookup: async () => ({ collection: name => { expect(name).toBe('composio_sessions'); return { findOne }; } }),
      sdkLookup: () => sdk, maintenance });
    return { bindings, identity, installation, user, saved, session, sdk, validateIdentity, lookupInstallation, lookupUser, findOne, maintenance };
  }

  it('uses only verified immutable native identity and authoritative private-session readback', async () => {
    const f = nativeFixture();
    expect(await f.bindings.authorizeNative({ headers: { authorization: 'Bearer native-fixture' } })).toEqual(principal);
    expect(f.validateIdentity).toHaveBeenCalledWith('native-fixture');
    const receipt = await f.bindings.resolveNativeSession(principal, 'gmail');
    expect(receipt).toEqual({ sessionId: 'existing-session', sessionPolicyFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(f.findOne).toHaveBeenCalledWith({ _id: principal.owner }, expect.objectContaining({ readConcern: { level: 'majority' } }));
    expect(f.sdk.use).toHaveBeenCalledWith('existing-session', undefined, expect.objectContaining({ maxRetries: 0 }));
    expect(f.sdk.connectedAccounts.completeAuth).not.toHaveBeenCalled();
  });

  it('denies cookies, query auth, stale installer/account, pending claim and provider policy drift', async () => {
    const f = nativeFixture();
    expect(await f.bindings.authorizeNative({ headers: { authorization: 'Bearer x', cookie: 'hidden' } })).toBeNull();
    expect(await f.bindings.authorizeNative({ headers: { authorization: 'Bearer x' }, query: { token: 'x' } })).toBeNull();
    f.identity.verifiedAccountId = 'f'.repeat(24);
    expect(await f.bindings.authorizeNative({ headers: { authorization: 'Bearer x' } })).toBeNull();
    f.identity.verifiedAccountId = accountId;
    f.installation.revoked_at = new Date();
    expect(await f.bindings.resolveNativeSession(principal, 'gmail')).toBeNull();
    f.installation.revoked_at = null;
    f.user._id = 'f'.repeat(24);
    expect(await f.bindings.resolveNativeSession(principal, 'gmail')).toBeNull();
    f.user._id = accountId;
    expect(await f.bindings.resolveNativeSession(principal, 'github')).toBeNull();
    f.saved.setupClaim = { id: 'pending' };
    expect(await f.bindings.resolveNativeSession(principal, 'gmail')).toBeNull();
    delete f.saved.setupClaim;
    f.session.config.auth_configs.gmail = 'foreign-config';
    expect(await f.bindings.resolveNativeSession(principal, 'gmail')).toBeNull();
    f.session.config.auth_configs.gmail = 'ac_PmehsxyHcRps';
    f.session.config.user_id = 'other-owner';
    expect(await f.bindings.resolveNativeSession(principal, 'gmail')).toBeNull();
    expect(f.sdk.connectedAccounts.completeAuth).not.toHaveBeenCalled();
    f.maintenance.mockResolvedValue(true);
    expect(await f.bindings.authorizeNative({ headers: { authorization: 'Bearer x' } })).toBeNull();
  });

  it('denies a changed provider-session checkpoint between readback and receipt', async () => {
    const f = nativeFixture();
    f.findOne.mockResolvedValueOnce(f.saved).mockResolvedValueOnce({ ...f.saved, sessionId: 'changed-session' });
    expect(await f.bindings.resolveNativeSession(principal, 'gmail')).toBeNull();
  });
});

describe('ordinary server actual entrypoint',()=>{
  it('reserves production verifier route with deny response and no cross-origin permission',async()=>{
    const {buildServer}=await import('../../src/server.js');
    const app=buildServer();
    try{
      const r=await app.inject({url:'/v3/composio/project-verifier/callback?session_uri=local-canary',
        headers:{origin:'http://localhost:3000'}});
      expect(r.statusCode).toBe(503);
      expect(r.json()).toEqual({state:'unavailable'});
      expect(r.headers['access-control-allow-origin']).toBeUndefined();
      expect(r.headers['referrer-policy']).toBe('no-referrer');
    }finally{await app.close();}
  },30000);
});