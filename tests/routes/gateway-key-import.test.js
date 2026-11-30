import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

vi.mock('../../src/db/client.js', () => ({ getDb: vi.fn() }));
vi.mock('../../src/db/credentials.js', () => ({
  createEncryptedCredential: vi.fn(), ensureCredentialIndexes: vi.fn(),
}));
vi.mock('../../src/services/gemini.js', () => ({ generateContent: vi.fn() }));
vi.mock('../../src/gateway/adminTextModel.js', () => ({ resolveAdminTextModel: vi.fn() }));
vi.mock('../../src/db/auditLog.js', () => ({ writeAuditLog: vi.fn() }));

import { getDb } from '../../src/db/client.js';
import { createEncryptedCredential, ensureCredentialIndexes } from '../../src/db/credentials.js';
import { generateContent } from '../../src/services/gemini.js';
import { resolveAdminTextModel } from '../../src/gateway/adminTextModel.js';
import { keysRoutes } from '../../src/routes/keys.js';

const good = 'AIzaHealthyGatewayKey123';
const restricted = 'AIzaRestrictedGatewayKey456';
const failed = 'AIzaUnavailableGatewayKey789';
let app;
let collection;

beforeEach(async () => {
  vi.clearAllMocks();
  collection = {
    findOne: vi.fn().mockResolvedValue(null),
    find: vi.fn(() => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) })),
  };
  vi.mocked(getDb).mockResolvedValue({ collection: () => collection });
  vi.mocked(ensureCredentialIndexes).mockResolvedValue(undefined);
  vi.mocked(resolveAdminTextModel).mockResolvedValue('gemini-3.5-flash-lite');
  vi.mocked(generateContent).mockImplementation(async key => {
    if (key === restricted) return { status: 403, data: { error: { message: 'Permission denied' } } };
    if (key === failed) throw new Error('provider unavailable');
    return { status: 200, data: {} };
  });
  vi.mocked(createEncryptedCredential).mockResolvedValue({ metadata: { display_hint: 'credential:123456789abc' } });
  app = Fastify();
  app.addHook('preHandler', async request => { request.user = { email: 'owner@example.com' }; });
  await app.register(keysRoutes);
});

afterEach(async () => { await app?.close(); });

describe('gateway bulk key import', () => {
  it('tests the gateway primary and encrypts only keys the provider accepts', async () => {
    const response = await app.inject({
      method: 'POST', url: '/v1/keys/gateway/bulk-add',
      payload: { keys: [good, restricted, failed] },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      model: 'gemini-3.5-flash-lite', saved: 1,
      results: [
        { index: 1, status: 'saved' },
        { index: 2, status: 'rejected', provider_status: 403, reason: 'key_restricted' },
        { index: 3, status: 'failed' },
      ],
    });
    expect(response.body).not.toContain(good);
    expect(response.body).not.toContain(restricted);
    expect(createEncryptedCredential).toHaveBeenCalledExactlyOnceWith({
      material: good, scope: { products: ['web', 'flow', 'dictation', 'interview'] },
    });
    expect(generateContent).toHaveBeenCalledWith(good, 'gemini-3.5-flash-lite', 'Reply OK', { maxOutputTokens: 32 }, 15000);
  });

  it('skips existing fingerprints without re-testing or changing their state', async () => {
    collection.findOne.mockResolvedValueOnce({ state: 'disabled', metadata: { display_hint: 'credential:existing' } });
    const response = await app.inject({ method: 'POST', url: '/v1/keys/gateway/bulk-add', payload: { keys: [good] } });
    expect(response.json().results[0]).toMatchObject({ status: 'already_exists', display_hint: 'credential:existing' });
    expect(generateContent).not.toHaveBeenCalled();
    expect(createEncryptedCredential).not.toHaveBeenCalled();
  });

  it('does not expose credential material in the inventory', async () => {
    collection.find.mockReturnValueOnce({ sort: () => ({ limit: () => ({ toArray: async () => [{
      credential_id: 'credential-id', state: 'active', metadata: { display_hint: 'credential:123456789abc' },
      material: good, created_at: new Date('2026-01-01'),
    }] }) }) });
    const response = await app.inject({ method: 'GET', url: '/v1/keys/gateway' });
    expect(response.statusCode).toBe(200);
    expect(response.json().credentials).toEqual([{
      id: 'credential-id', status: 'active', display_hint: 'credential:123456789abc',
      created_at: '2026-01-01T00:00:00.000Z',
    }]);
    expect(response.body).not.toContain(good);
  });

  it('does not report a key saved when encrypted storage fails', async () => {
    vi.mocked(createEncryptedCredential).mockRejectedValueOnce(new Error('KMS unavailable'));
    const response = await app.inject({ method: 'POST', url: '/v1/keys/gateway/bulk-add', payload: { keys: [good] } });
    expect(response.json()).toMatchObject({ saved: 0, results: [{ index: 1, status: 'failed' }] });
    expect(response.body).not.toContain(good);
  });

  it('rejects oversized and malformed submissions before probing keys', async () => {
    const response = await app.inject({ method: 'POST', url: '/v1/keys/gateway/bulk-add', payload: { keys: ['short'] } });
    expect(response.statusCode).toBe(400);
    expect(generateContent).not.toHaveBeenCalled();
  });
});
