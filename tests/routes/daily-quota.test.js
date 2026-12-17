import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

vi.mock('../../src/db/client.js', () => ({ getDb: vi.fn() }));
vi.mock('../../src/db/users.js', () => ({ getUser: vi.fn() }));
vi.mock('../../src/middleware/rateLimiter.js', () => ({ getDailyUsage: vi.fn() }));
vi.mock('../../src/redis/systemConfig.js', () => ({ getPlanDailyLimit: vi.fn(), getGatewayTokenLimits: vi.fn() }));

import { getUser } from '../../src/db/users.js';
import { getDailyUsage } from '../../src/middleware/rateLimiter.js';
import { analyticsRoutes } from '../../src/routes/analytics.js';

let app;
let role;
beforeEach(async () => {
  vi.clearAllMocks();
  role = 'user';
  app = Fastify();
  app.addHook('onRequest', async request => { request.user = { email:'fixture@example.test', role }; });
  await app.register(analyticsRoutes);
});
afterEach(async () => await app.close());

it.each(['owner','admin'])('keeps legacy zero compatible but explicitly reports %s bypass as unmeasured', async (staff) => {
  role = staff;
  vi.mocked(getDailyUsage).mockResolvedValue({ used:19, reset_in_seconds:321 });
  const result = await app.inject({url:'/v1/quota'});
  expect(result.statusCode).toBe(200);
  expect(result.json()).toEqual({
    plan:staff, used_today:0, usage_measured:false, limit:null, remaining:null, reset_in_seconds:null,
  });
  expect(getDailyUsage).not.toHaveBeenCalled();
  expect(getUser).not.toHaveBeenCalled();
});

it.each([[0,null],[0,0],[4,47]])('preserves measured usage %s and exact reset %s', async (used, reset_in_seconds) => {
  vi.mocked(getUser).mockResolvedValue({plan:'free',limits:{max_requests_per_day:10}});
  vi.mocked(getDailyUsage).mockResolvedValue({used,reset_in_seconds});
  const result = await app.inject({url:'/v1/quota'});
  expect(result.statusCode).toBe(200);
  expect(result.json()).toMatchObject({plan:'free',limit:10,used_today:used,remaining:10-used,usage_measured:true,reset_in_seconds});
});
