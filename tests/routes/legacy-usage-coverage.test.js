import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
vi.mock('../../src/db/client.js', () => ({getDb:vi.fn()}));
import { getDb } from '../../src/db/client.js';
import { logRequest, logError } from '../../src/db/logger.js';
import { analyticsRoutes } from '../../src/routes/analytics.js';
import { recentLegacyUsageCoverage } from '../../src/db/legacyUsageCoverage.js';

it('reports a bounded local warning for failed successful record writes, without retry or disclosure', async () => {
  const now = Date.UTC(2026,11,17,12,0);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  const marker = 'ordinary mock database error';
  const insert = vi.fn()
    .mockRejectedValueOnce(new Error(marker))
    .mockRejectedValueOnce(new Error('different failed record'))
    .mockRejectedValueOnce(new Error('error-event write failed'));
  const fixtureGroups = [
    {_id:{model:'fixture',status:'success',modality:'audio'},count:2,retries:0,latency:60,samples:2,maximum:35},
    {_id:{model:'fixture',status:'success',modality:'text'},count:1,retries:0,latency:30,samples:1,maximum:30},
    {_id:{model:'fixture',status:'error'},count:1,retries:0,latency:0,samples:0,maximum:null},
  ];
  const aggregate = vi.fn(() => ({toArray: async () => fixtureGroups}));
  vi.mocked(getDb).mockResolvedValue({collection: () => ({ insertOne:insert, aggregate })});
  const app = Fastify();
  let role = 'owner';
  app.addHook('onRequest', async request => { request.user = {role,email:'fixture@example.test'}; });
  await app.register(analyticsRoutes);
  try {
    expect(recentLegacyUsageCoverage()).toMatchObject({state:'unknown',observed_failed_success_writes:0});
    expect(logRequest({request_id:'fixture-private-id', status:'success'})).toBeUndefined();
    expect(logRequest({request_id:'other-fixture', status:'failed'})).toBeUndefined();
    expect(logError({type:'fixture'})).toBeUndefined();
    await vi.waitFor(() => {
      expect(insert).toHaveBeenCalledTimes(3);
      expect(recentLegacyUsageCoverage()).toMatchObject({state:'possibly_incomplete',observed_failed_success_writes:1});
    });
    const owner = await app.inject({url:'/v1/usage'});
    expect(owner.statusCode).toBe(200);
    expect(owner.body).not.toContain(marker);
    expect(owner.body).not.toContain('fixture-private-id');
    expect(owner.json()).toMatchObject({
      overall:{total_requests:4, avg_latency_ms:30, latency_samples:3},
      by_requested_modality:{audio:2,text:1,unclassified:1},
      recent_legacy_log_coverage:{scope:'this_process_only',window_minutes:15,state:'possibly_incomplete',observed_failed_success_writes:1},
    });
    expect(aggregate.mock.calls[0][0][0].$group._id.modality.$cond).toEqual([
      {$in:['$requested_modality',['audio','text']]}, '$requested_modality', 'unclassified',
    ]);
    for (const testRole of ['admin','user']) {
      role=testRole;
      const result = await app.inject({url:'/v1/usage'});
      expect(result.statusCode).toBe(200);
      expect(result.json()).not.toHaveProperty('recent_legacy_log_coverage');
    }
    clock.mockReturnValue(now+15*60_000);
    expect(recentLegacyUsageCoverage()).toMatchObject({state:'unknown',observed_failed_success_writes:0});
    expect(insert).toHaveBeenCalledTimes(3);
  } finally {
    await app.close();
    consoleError.mockRestore();
    clock.mockRestore();
  }
});
