import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ notify: vi.fn(), aggregate: vi.fn(), counts: vi.fn() }));
vi.mock('../../src/config.js', () => ({ config: { ownerEmail: 'owner@example.invalid' } }));
vi.mock('../../src/db/client.js', () => ({
  getDb: async () => ({ collection: () => ({
    aggregate: mock.aggregate, countDocuments: mock.counts,
  }) }),
}));
vi.mock('../../src/db/auditLog.js', () => ({ writeAuditLog: vi.fn() }));
vi.mock('../../src/redis/client.js', () => ({ getRedis: () => ({ llen: async () => 0 }) }));
vi.mock('../../src/services/email.js', () => ({ sendEmail: vi.fn() }));
vi.mock('../../src/services/notifications.js', () => ({ notifyAdminDailySummary: mock.notify }));
vi.mock('../../src/redis/modelHealth.js', () => ({ listAllModels: vi.fn() }));
vi.mock('../../src/redis/keyPool.js', () => ({ getAllKeyStats: vi.fn() }));

import { adminAlertsRoutes } from '../../src/routes/admin/alerts.js';

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it.each([
  ['2027-01-01T00:03:00.000Z', '2026-12-31', '2026-12-30T18:30:00.000Z', '2026-12-31T18:30:00.000Z'],
  ['2026-12-31T18:29:00.000Z', '2026-12-30', '2026-12-29T18:30:00.000Z', '2026-12-30T18:30:00.000Z'],
  ['2026-12-31T18:31:00.000Z', '2026-12-31', '2026-12-30T18:30:00.000Z', '2026-12-31T18:30:00.000Z'],
])('labels the actual aggregated IST day when triggered at %s', async (now, day, start, end) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(now));
  mock.aggregate.mockReturnValue({ toArray: async () => [], next: async () => null });
  mock.counts.mockResolvedValue(0);
  const app = Fastify();
  try {
    app.decorateRequest('user', null);
    app.addHook('onRequest', async (request) => { request.user = { email: 'owner@example.invalid' }; });
    await app.register(adminAlertsRoutes);
    const result = await app.inject({ method: 'POST', url: '/v1/admin/alerts/daily-summary' });
    expect(result.json()).toEqual({ triggered: true });
    await vi.waitFor(() => expect(mock.notify).toHaveBeenCalledWith(expect.objectContaining({ date: day })));
    expect(mock.aggregate).toHaveBeenNthCalledWith(1, expect.arrayContaining([
      { $match: { created_at: { $gte: new Date(start), $lt: new Date(end) } } },
    ]));
  } finally {
    await app.close();
  }
});
