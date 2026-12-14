import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

const mockConfig = vi.hoisted(() => ({
  legacyCredentialMode: 'encrypted',
  defaultModel: 'gemini-2.5-flash',
}));

vi.mock('../../src/config.js', () => ({ config: mockConfig }));
vi.mock('../../src/db/client.js', () => ({ getDb: vi.fn() }));
vi.mock('../../src/db/credentials.js', () => ({
  createEncryptedCredential: vi.fn(),
  createEncryptedLegacyCredential: vi.fn(),
  attachLegacyStateToCredential: vi.fn(),
  promoteStagedCredentialToGateway: vi.fn(),
  ensureCredentialIndexes: vi.fn(),
  getActiveCredentialMaterial: vi.fn(),
  recordGatewayCredentialTest: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/db/apiKeys.js', () => ({
  recordKeyTest: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/redis/keyPool.js', async importOriginal => ({
  ...(await importOriginal()),
  addKey: vi.fn(),
  addLegacyCredentialId: vi.fn(),
  isKeyInPool: vi.fn(),
}));
vi.mock('../../src/services/gemini.js', () => ({ generateContent: vi.fn() }));
vi.mock('../../src/gateway/adminTextModel.js', () => ({ resolveAdminTextModel: vi.fn() }));
vi.mock('../../src/redis/modelConfig.js', () => ({ getActiveFallbackModels: vi.fn() }));
vi.mock('../../src/db/auditLog.js', () => ({ writeAuditLog: vi.fn() }));

import { getDb } from '../../src/db/client.js';
import {
  createEncryptedCredential,
  createEncryptedLegacyCredential,
  attachLegacyStateToCredential,
  promoteStagedCredentialToGateway,
  ensureCredentialIndexes,
} from '../../src/db/credentials.js';
import { recordKeyTest } from '../../src/db/apiKeys.js';
import { addKey, addLegacyCredentialId, isKeyInPool } from '../../src/redis/keyPool.js';
import { generateContent } from '../../src/services/gemini.js';
import { resolveAdminTextModel } from '../../src/gateway/adminTextModel.js';
import { keysRoutes } from '../../src/routes/keys.js';

const good = 'AIzaHealthyLegacyKey1234';
const restricted = 'AIzaRestrictedLegacyKey456';
const failed = 'AIzaUnavailableLegacyKey789';
const credId = '11111111-1111-4111-8111-111111111111';

let app;
let collection;

beforeEach(async () => {
  vi.clearAllMocks();
  mockConfig.legacyCredentialMode = 'encrypted';
  collection = {
    findOne: vi.fn().mockResolvedValue(null),
    find: vi.fn(() => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) })),
  };
  vi.mocked(getDb).mockResolvedValue({ collection: () => collection });
  vi.mocked(ensureCredentialIndexes).mockResolvedValue(undefined);
  vi.mocked(resolveAdminTextModel).mockResolvedValue('gemini-3.5-flash-lite');
  vi.mocked(addKey).mockResolvedValue({ added: true });
  vi.mocked(isKeyInPool).mockResolvedValue(false);
  vi.mocked(addLegacyCredentialId).mockResolvedValue({ added: true });
  vi.mocked(attachLegacyStateToCredential).mockResolvedValue(true);
  vi.mocked(promoteStagedCredentialToGateway).mockResolvedValue(true);
  vi.mocked(generateContent).mockImplementation(async key => {
    if (key === restricted) return { status: 403, data: { error: { message: 'Permission denied' } } };
    if (key === failed) throw new Error('network down');
    return { status: 200 };
  });
  vi.mocked(createEncryptedLegacyCredential).mockResolvedValue({
    credential_id: credId,
    metadata: { display_hint: 'credential:legacy123456' },
  });
  vi.mocked(createEncryptedCredential).mockResolvedValue({
    credential_id: credId,
    metadata: { display_hint: 'credential:gateway12345' },
  });

  app = Fastify();
  app.addHook('onRequest', async request => { request.user = { email: 'owner@test.com', role: 'owner' }; });
  await app.register(keysRoutes);
});

afterEach(async () => { await app?.close(); });

describe('legacy key bulk import routes', () => {
  it('tests submitted keys in encrypted mode, saves staged legacy credentials, and never echoes raw keys', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/keys/legacy/bulk-add',
      payload: { keys: [good, restricted, failed] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      model: 'gemini-3.5-flash-lite',
      saved: 1,
      results: [
        { index: 1, status: 'saved', display_hint: 'credential:legacy123456' },
        { index: 2, status: 'rejected', provider_status: 403, reason: 'permission_unclassified' },
        { index: 3, status: 'failed' },
      ],
    });
    expect(response.body).not.toContain(good);
    expect(response.body).not.toContain(restricted);
    expect(response.body).not.toContain(failed);
    expect(createEncryptedLegacyCredential).toHaveBeenCalledWith({
      material: good,
      lastTest: expect.objectContaining({ ok: true, status: 200, model: 'gemini-3.5-flash-lite' }),
    });
    expect(addLegacyCredentialId).toHaveBeenCalledWith(credId);
    expect(addKey).not.toHaveBeenCalled();
  });

  it('skips keys already active in the encrypted legacy pool', async () => {
    collection.findOne.mockResolvedValueOnce({
      credential_id: credId,
      state: 'staged',
      legacy_state: { status: 'active' },
      metadata: { display_hint: 'credential:existing' },
    });
    const response = await app.inject({
      method: 'POST',
      url: '/v1/keys/legacy/bulk-add',
      payload: { keys: [good] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().results[0]).toEqual({
      index: 1,
      status: 'already_exists',
      display_hint: 'credential:existing',
    });
    expect(generateContent).not.toHaveBeenCalled();
    expect(createEncryptedLegacyCredential).not.toHaveBeenCalled();
  });

  it('attaches legacy_state when a key already exists as a shared gateway credential', async () => {
    collection.findOne.mockResolvedValueOnce({
      credential_id: credId,
      state: 'active',
      quarantined: false,
      metadata: { display_hint: 'credential:shared' },
    });
    const response = await app.inject({
      method: 'POST',
      url: '/v1/keys/legacy/bulk-add',
      payload: { keys: [good] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      model: 'gemini-3.5-flash-lite',
      saved: 1,
      results: [{ index: 1, status: 'saved', display_hint: 'credential:shared' }],
    });
    expect(attachLegacyStateToCredential).toHaveBeenCalledWith({
      credentialId: credId,
      lastTest: expect.objectContaining({ ok: true, status: 200, model: 'gemini-3.5-flash-lite' }),
    });
    expect(addLegacyCredentialId).toHaveBeenCalledWith(credId);
    expect(createEncryptedLegacyCredential).not.toHaveBeenCalled();
  });

  it('promotes a staged legacy-only credential when later added to shared gateway credentials', async () => {
    collection.findOne.mockResolvedValueOnce({
      credential_id: credId,
      state: 'staged',
      quarantined: false,
      metadata: { display_hint: 'credential:staged' },
    });
    const response = await app.inject({
      method: 'POST',
      url: '/v1/keys/gateway/bulk-add',
      payload: { keys: [good] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      model: 'gemini-3.5-flash-lite',
      saved: 1,
      results: [{ index: 1, status: 'saved', display_hint: 'credential:staged' }],
    });
    expect(promoteStagedCredentialToGateway).toHaveBeenCalledWith({
      credentialId: credId,
      products: ['web', 'flow', 'dictation', 'interview', 'api', 'coatcard'],
    });
    expect(createEncryptedCredential).not.toHaveBeenCalled();
  });

  it('supports plaintext legacy pool imports when legacyCredentialMode is plaintext', async () => {
    mockConfig.legacyCredentialMode = 'plaintext';
    vi.mocked(isKeyInPool).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/keys/legacy/bulk-add',
      payload: { keys: [good, restricted] },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.saved).toBe(1);
    expect(body.results[0]).toMatchObject({ index: 1, status: 'saved' });
    expect(body.results[0].display_hint).toContain('…');
    expect(body.results[1]).toMatchObject({ index: 2, status: 'already_exists' });
    expect(response.body).not.toContain(good);
    expect(response.body).not.toContain(restricted);
    expect(addKey).toHaveBeenCalledWith(good);
    expect(recordKeyTest).toHaveBeenCalledWith(good, expect.objectContaining({
      ok: true,
      status: 200,
      model: 'gemini-3.5-flash-lite',
    }));
  });

  it('returns 503 without probing when encrypted credential storage is unavailable', async () => {
    vi.mocked(ensureCredentialIndexes).mockRejectedValueOnce(new Error('mongo down'));
    const response = await app.inject({
      method: 'POST',
      url: '/v1/keys/legacy/bulk-add',
      payload: { keys: [good] },
    });
    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe('CREDENTIAL_STORE_UNAVAILABLE');
    expect(generateContent).not.toHaveBeenCalled();
  });

  it('rejects malformed or oversized key lists before testing any key', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/keys/legacy/bulk-add',
      payload: { keys: ['short'] },
    });
    expect(response.statusCode).toBe(400);
    expect(generateContent).not.toHaveBeenCalled();
  });
});
