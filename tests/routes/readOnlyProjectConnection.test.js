import { describe, it, expect, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  readReadOnlyConnectionConfig,
  verifyReadOnlyConnectIngress,
  readOnlyConnectionProofAllowed,
} from '../../src/services/readOnlyProjectConnection.js';
import { COMPOSIO_PROJECT_METADATA, COMPOSIO_VERIFIED_MANAGED_OAUTH2_CONFIGS } from '../../src/routes/composioProviderRegistry.js';
import { resolveVerifiedConnection } from '../../src/routes/composioConnectionProof.js';

const secret = () => randomBytes(32).toString('base64url');
const validEnv = (overrides = {}) => ({
  COMPOSIO_READONLY_CONNECT_ENABLED: 'true',
  COMPOSIO_READONLY_CONNECT_PROJECT_ID: COMPOSIO_PROJECT_METADATA.projectId,
  COMPOSIO_READONLY_CONNECT_ORIGIN: new URL(COMPOSIO_PROJECT_METADATA.targetCallbackUrl).origin,
  COMPOSIO_READONLY_CONNECT_LOG_POLICY_VERIFIED: 'true',
  COMPOSIO_READONLY_CONNECT_INGRESS: 'render-local-proxy',
  RENDER: 'true',
  COMPOSIO_READONLY_CONNECT_SECRET: secret(),
  COMPOSIO_READONLY_CONNECT_TOOLKITS: 'gmail,github,notion,googlesheets,googledrive',
  ...overrides,
});

describe('read-only connection config & ingress (B01/B08)', () => {
  it('accepts five managed OAuth2 toolkits with reviewed read contracts and pins exact authConfigIds', () => {
    const cfg = readReadOnlyConnectionConfig(validEnv());
    expect(cfg).not.toBeNull();
    expect(Object.keys(cfg.pins)).toEqual([
      'gmail',
      'github',
      'notion',
      'googlesheets',
      'googledrive',
    ]);
    for (const [slug, authConfigId] of Object.entries(cfg.pins)) {
      expect(authConfigId).toBe(COMPOSIO_VERIFIED_MANAGED_OAUTH2_CONFIGS[slug]);
    }
  });

  it('fails closed when any prerequisite env var is missing, conflicting, or unsupported', () => {
    expect(readReadOnlyConnectionConfig(validEnv({ COMPOSIO_READONLY_CONNECT_ENABLED: 'false' }))).toBeNull();
    expect(readReadOnlyConnectionConfig(validEnv({ COMPOSIO_PROJECT_VERIFIER_ENABLED: 'true' }))).toBeNull();
    expect(readReadOnlyConnectionConfig(validEnv({ EXTERNAL_REVIEW_SETUP_ENABLED: 'true' }))).toBeNull();
    expect(readReadOnlyConnectionConfig(validEnv({ COMPOSIO_READONLY_CONNECT_LOG_POLICY_VERIFIED: 'false' }))).toBeNull();
    expect(readReadOnlyConnectionConfig(validEnv({ COMPOSIO_READONLY_CONNECT_PROJECT_ID: 'pr_wrong' }))).toBeNull();
    expect(readReadOnlyConnectionConfig(validEnv({ COMPOSIO_READONLY_CONNECT_ORIGIN: 'https://evil.example' }))).toBeNull();
    expect(readReadOnlyConnectionConfig(validEnv({ COMPOSIO_READONLY_CONNECT_INGRESS: 'render-local-proxy', RENDER: 'false' }))).toBeNull();
    expect(readReadOnlyConnectionConfig(validEnv({ COMPOSIO_READONLY_CONNECT_SECRET: 'too-short' }))).toBeNull();
    expect(readReadOnlyConnectionConfig(validEnv({ COMPOSIO_READONLY_CONNECT_TOOLKITS: 'gmail,unsupported_app' }))).toBeNull();
    for(const toolkit of ['googledocs','outlook'])expect(readReadOnlyConnectionConfig(validEnv({COMPOSIO_READONLY_CONNECT_TOOLKITS:toolkit}))).toBeNull();
    expect(readReadOnlyConnectionConfig(validEnv({COMPOSIO_READONLY_CONNECT_TOOLKITS:'googlecalendar'})).pins.googlecalendar).toBe(COMPOSIO_VERIFIED_MANAGED_OAUTH2_CONFIGS.googlecalendar);
    expect(readReadOnlyConnectionConfig(validEnv({ COMPOSIO_READONLY_CONNECT_TOOLKITS: 'gmail,gmail' }))).toBeNull();
    expect(readReadOnlyConnectionConfig(validEnv({ COMPOSIO_READONLY_CONNECT_TOOLKITS: '' }))).toBeNull();
  });

  it('verifies ingress strictly and rejects spoofed proxy/forwarding headers', () => {
    const proxyCfg = readReadOnlyConnectionConfig(validEnv({ COMPOSIO_READONLY_CONNECT_INGRESS: 'render-local-proxy', RENDER: 'true' }));
    const directCfg = readReadOnlyConnectionConfig(validEnv({ COMPOSIO_READONLY_CONNECT_INGRESS: 'direct-tls' }));
    const host = new URL(proxyCfg.origin).host;

    expect(verifyReadOnlyConnectIngress({
      headers: { host, 'x-forwarded-proto': 'https' },
      raw: { socket: { remoteAddress: '127.0.0.1' } },
    }, proxyCfg)).toBe(true);

    // Non-loopback remote socket rejected even with x-forwarded-proto: https
    expect(verifyReadOnlyConnectIngress({
      headers: { host, 'x-forwarded-proto': 'https' },
      raw: { socket: { remoteAddress: '203.0.113.10' } },
    }, proxyCfg)).toBe(false);

    // Spoofed forwarding headers rejected
    for (const bad of ['forwarded', 'x-forwarded-host', 'x-original-url', 'x-rewrite-url']) {
      expect(verifyReadOnlyConnectIngress({
        headers: { host, 'x-forwarded-proto': 'https', [bad]: 'evil' },
        raw: { socket: { remoteAddress: '127.0.0.1' } },
      }, proxyCfg)).toBe(false);
    }

    // Wrong host rejected
    expect(verifyReadOnlyConnectIngress({
      headers: { host: 'attacker.example', 'x-forwarded-proto': 'https' },
      raw: { socket: { remoteAddress: '127.0.0.1' } },
    }, proxyCfg)).toBe(false);

    // direct-tls requires encrypted socket and no x-forwarded-proto
    expect(verifyReadOnlyConnectIngress({
      headers: { host },
      protocol: 'https',
      raw: { socket: { encrypted: true } },
    }, directCfg)).toBe(true);
    expect(verifyReadOnlyConnectIngress({
      headers: { host, 'x-forwarded-proto': 'https' },
      protocol: 'https',
      raw: { socket: { encrypted: true } },
    }, directCfg)).toBe(false);
  });
});

describe('multi-account connection proof fence & isolation (B02/B10)', () => {
  const proofA = {
    status: 'connected',
    owner: 'aimagic_aaaaaaaaaaaaaaaaaaaaaaaa',
    toolkit: 'gmail',
    accountId: 'ca_acct_a',
    sessionId: 'trs_acct_a',
  };
  const proofB = {
    status: 'connected',
    owner: 'aimagic_bbbbbbbbbbbbbbbbbbbbbbbb',
    toolkit: 'gmail',
    accountId: 'ca_acct_b',
    sessionId: 'trs_acct_b',
  };

  function makeFenceDb(records) {
    return {
      collection: name => ({
        findOne: vi.fn(async query => {
          if (name !== 'composio_readonly_connection_attempts') return null;
          const matches = records.filter(r =>
            r.projectId === query.projectId &&
            r.owner === query.owner &&
            (r.unresolved === true &&
              (r.toolkit === query.$or[0].$or[0].toolkit ||
               !query.$or[0].$or[1].state.$nin.includes(r.state)) ||
             r.toolkit === query.$or[1].toolkit && r.state === 'verified_active'),
          );
          matches.sort((a, b) => (b.unresolved ? 1 : 0) - (a.unresolved ? 1 : 0) || b.createdAtMs - a.createdAtMs);
          return matches[0] ?? null;
        }),
      }),
    };
  }

  it('isolates unresolved and verified attempts by exact owner and toolkit', async () => {
    const db = makeFenceDb([
      {
        projectId: COMPOSIO_PROJECT_METADATA.projectId,
        owner: proofA.owner,
        toolkit: 'gmail',
        unresolved: true,
        state: 'link_issued',
        createdAtMs: 1000,
      },
    ]);
    // Account A gmail is fenced while unresolved
    expect(await readOnlyConnectionProofAllowed(db, proofA)).toBe(false);
    // Account B gmail is strictly isolated and unaffected
    expect(await readOnlyConnectionProofAllowed(db, proofB)).toBe(true);
    // Once a provider link can exist, a swapped callback may affect another toolkit.
    expect(await readOnlyConnectionProofAllowed(db, { ...proofA, toolkit: 'github' })).toBe(false);
    for(const state of ['prepared','setup_bound']){
      const local=makeFenceDb([{projectId:COMPOSIO_PROJECT_METADATA.projectId,owner:proofA.owner,
        toolkit:'gmail',unresolved:true,state,createdAtMs:1000}]);
      expect(await readOnlyConnectionProofAllowed(local,proofA)).toBe(false);
      expect(await readOnlyConnectionProofAllowed(local,{...proofA,toolkit:'github'})).toBe(true);
    }
  });

  it('requires exact matching accountId and sessionId after verified_active', async () => {
    const db = makeFenceDb([
      {
        projectId: COMPOSIO_PROJECT_METADATA.projectId,
        owner: proofA.owner,
        toolkit: 'gmail',
        unresolved: false,
        state: 'verified_active',
        expectedAccountId: 'ca_acct_a',
        sessionId: 'trs_acct_a',
        createdAtMs: 2000,
      },
    ]);
    expect(await readOnlyConnectionProofAllowed(db, proofA)).toBe(true);
    expect(await readOnlyConnectionProofAllowed(db, { ...proofA, accountId: 'ca_swapped' })).toBe(false);
    expect(await readOnlyConnectionProofAllowed(db, { ...proofA, sessionId: 'trs_swapped' })).toBe(false);
    expect(await readOnlyConnectionProofAllowed(db, proofB)).toBe(true);
  });

  it('fails closed when db is absent or query throws', async () => {
    expect(await readOnlyConnectionProofAllowed(null, proofA)).toBe(false);
    const brokenDb = { collection: () => ({ findOne: async () => { throw new Error('db down'); } }) };
    expect(await readOnlyConnectionProofAllowed(brokenDb, proofA)).toBe(false);
  });

  it('isolates resolveVerifiedConnection across two distinct accounts', async () => {
    const makeFixture = (owner, accountId, sessionId, returnedOwner = owner) => ({
      owner,
      toolkit: 'gmail',
      session: {
        sessionId,
        config: { user_id: returnedOwner, instant: false },
        configVersion: 1,
        toolkits: vi.fn(async () => ({
          items: [{ slug: 'gmail', isNoAuth: false, connection: { isActive: true, connectedAccount: { id: accountId, status: 'ACTIVE' } } }],
        })),
      },
      sdk: {
        connectedAccounts: {
          list: vi.fn(async query => {
            if (!query.userIds.includes(owner)) return { items: [] };
            return {
              items: [{
                id: accountId,
                toolkit: { slug: 'gmail' },
                user_id: returnedOwner,
                status: 'ACTIVE',
                isDisabled: false,
                experimental: { accountType: 'PRIVATE' },
                updatedAt: '2026-12-26T00:00:00Z',
              }],
            };
          }),
        },
      },
    });

    const a = await resolveVerifiedConnection(makeFixture(proofA.owner, proofA.accountId, proofA.sessionId));
    const b = await resolveVerifiedConnection(makeFixture(proofB.owner, proofB.accountId, proofB.sessionId));
    expect(a.status).toBe('connected');
    expect(b.status).toBe('connected');
    expect(a.owner).toBe(proofA.owner);
    expect(b.owner).toBe(proofB.owner);
    expect(a.accountId).not.toBe(b.accountId);

    // Cross-account contamination fails closed
    const cross = await resolveVerifiedConnection(makeFixture(proofA.owner, proofB.accountId, proofA.sessionId, proofB.owner));
    expect(cross.status).toBe('unknown');

    // Mismatched expectedAccountId fails closed
    const wrongExpected = await resolveVerifiedConnection({
      ...makeFixture(proofA.owner, proofA.accountId, proofA.sessionId),
      expectedAccountId: proofB.accountId,
    });
    expect(wrongExpected.status).toBe('unknown');
  });
});
