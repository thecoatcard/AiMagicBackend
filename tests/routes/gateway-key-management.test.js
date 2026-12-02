import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

vi.mock('../../src/db/client.js', () => ({ getDb: vi.fn() }));
vi.mock('../../src/db/credentials.js', () => ({
  createEncryptedCredential: vi.fn(),
  createEncryptedLegacyCredential: vi.fn(),
  attachLegacyStateToCredential: vi.fn(),
  promoteStagedCredentialToGateway: vi.fn(),
  ensureCredentialIndexes: vi.fn(),
  getActiveCredentialMaterial: vi.fn(),
  enableGatewayCredential: vi.fn(),
  disableGatewayCredential: vi.fn(),
  removeGatewayCredential: vi.fn(),
  recordGatewayCredentialTest: vi.fn().mockResolvedValue(undefined),
  clearGatewayCooldowns: vi.fn(),
}));
vi.mock('../../src/db/gatewayUsageEvents.js', () => ({
  getGatewayCredentialUsageMap: vi.fn(),
}));
vi.mock('../../src/services/gemini.js', () => ({ generateContent: vi.fn() }));
vi.mock('../../src/gateway/adminTextModel.js', () => ({ resolveAdminTextModel: vi.fn() }));
vi.mock('../../src/redis/modelConfig.js', () => ({ getActiveFallbackModels: vi.fn() }));
vi.mock('../../src/db/auditLog.js', () => ({ writeAuditLog: vi.fn() }));

import { getDb } from '../../src/db/client.js';
import {
  enableGatewayCredential,
  disableGatewayCredential,
  removeGatewayCredential,
  clearGatewayCooldowns,
} from '../../src/db/credentials.js';
import { getGatewayCredentialUsageMap } from '../../src/db/gatewayUsageEvents.js';
import { keysRoutes } from '../../src/routes/keys.js';

const firstId = '11111111-1111-4111-8111-111111111111';
const secondId = '22222222-2222-4222-8222-222222222222';
let app;
let credentialsCol;

beforeEach(async () => {
  vi.clearAllMocks();
  credentialsCol = {
    findOne: vi.fn(),
    find: vi.fn(() => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) })),
  };
  vi.mocked(getDb).mockResolvedValue({ collection: () => credentialsCol });
  vi.mocked(getGatewayCredentialUsageMap).mockResolvedValue(new Map());

  app = Fastify();
  app.addHook('onRequest', async request => { request.user = { email: 'owner@test.com', role: 'owner' }; });
  await app.register(keysRoutes);
});

afterEach(async () => { await app?.close(); });

describe('gateway credential management routes', () => {
  it('enriches gateway inventory with mapped status, lastTest, cooldown, and usage stats', async () => {
    const future = new Date(Date.now() + 30_000);
    credentialsCol.find.mockReturnValueOnce({
      sort: () => ({
        limit: () => ({
          toArray: async () => [
            {
              credential_id: firstId,
              state: 'active',
              gateway_cooldown_until: future,
              gateway_last_test: {
                ok: true,
                status: 200,
                category: 'healthy',
                reason: null,
                model: 'gemini-2.5-flash',
                latency_ms: 42,
                tested_at: new Date('2026-12-01T10:00:00.000Z'),
              },
              metadata: { display_hint: 'credential:first' },
              created_at: new Date('2026-11-01T00:00:00.000Z'),
            },
            {
              credential_id: secondId,
              state: 'active',
              quarantined: true,
              quarantine_reason: 'sweep_key_permission',
              metadata: { display_hint: 'credential:second' },
              created_at: new Date('2026-11-02T00:00:00.000Z'),
            },
          ],
        }),
      }),
    });
    vi.mocked(getGatewayCredentialUsageMap).mockResolvedValueOnce(new Map([
      [firstId, { calls: 20, success: 19, fail: 1, avg_latency_ms: 110, last_used: '2026-12-01T11:00:00.000Z' }],
    ]));

    const res = await app.inject({ method: 'GET', url: '/v1/keys/gateway' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.credentials[0]).toMatchObject({
      id: firstId,
      display_hint: 'credential:first',
      status: 'cooldown',
      reason: '429_rate_limit',
      stats: { calls: 20, success: 19, fail: 1 },
      lastTest: { ok: true, status: 200, category: 'healthy', model: 'gemini-2.5-flash', latency_ms: 42 },
    });
    expect(body.credentials[0].cooldownRemainingMs).toBeGreaterThan(0);
    expect(body.credentials[1]).toMatchObject({
      id: secondId,
      status: 'restricted',
      reason: 'sweep_key_permission',
    });
  });

  it('enables, disables, bulk-mutates, deletes, clears cooldowns, and serves per-credential stats', async () => {
    vi.mocked(enableGatewayCredential).mockResolvedValueOnce({ enabled: true }).mockResolvedValueOnce({ enabled: false, reason: 'quarantined' });
    const okEnable = await app.inject({ method: 'PATCH', url: `/v1/keys/gateway/${firstId}/enable` });
    expect(okEnable.statusCode).toBe(200);
    expect(okEnable.json()).toEqual({ id: firstId, status: 'enabled' });

    const blockedEnable = await app.inject({ method: 'PATCH', url: `/v1/keys/gateway/${secondId}/enable` });
    expect(blockedEnable.statusCode).toBe(409);
    expect(blockedEnable.json().code).toBe('KEY_QUARANTINED');

    vi.mocked(disableGatewayCredential).mockResolvedValueOnce({ disabled: true });
    const dis = await app.inject({ method: 'PATCH', url: `/v1/keys/gateway/${firstId}/disable` });
    expect(dis.statusCode).toBe(200);
    expect(dis.json()).toEqual({ id: firstId, status: 'disabled' });

    vi.mocked(removeGatewayCredential).mockResolvedValueOnce({ removed: true });
    const del = await app.inject({ method: 'POST', url: '/v1/keys/gateway/bulk-delete', payload: { credential_ids: [firstId] } });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ results: [{ id: firstId, removed: true }] });

    vi.mocked(clearGatewayCooldowns).mockResolvedValueOnce({ cleared: 2 });
    const clr = await app.inject({ method: 'POST', url: '/v1/keys/gateway/clear-cooldowns' });
    expect(clr.statusCode).toBe(200);
    expect(clr.json()).toEqual({ status: 'cooldowns_cleared', cleared: 2 });

    credentialsCol.findOne.mockResolvedValueOnce({ credential_id: firstId, metadata: { display_hint: 'credential:first' } });
    vi.mocked(getGatewayCredentialUsageMap).mockResolvedValueOnce(new Map([
      [firstId, { calls: 10, success: 9, fail: 1, avg_latency_ms: 88, last_used: '2026-12-01T11:00:00.000Z' }],
    ]));
    const stats = await app.inject({ method: 'GET', url: `/v1/keys/gateway/${firstId}/stats` });
    expect(stats.statusCode).toBe(200);
    expect(stats.json()).toEqual({
      id: firstId,
      display_hint: 'credential:first',
      total_requests: 10,
      success_count: 9,
      failure_count: 1,
      avg_latency_ms: 88,
      last_used: '2026-12-01T11:00:00.000Z',
    });
  });
});
