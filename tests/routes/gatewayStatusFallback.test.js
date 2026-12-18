import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const stores = vi.hoisted(() => ({ fast: vi.fn(), durable: vi.fn() }));
vi.mock('../../src/config.js', () => ({ config: { fastPathFor: () => true } }));
vi.mock('../../src/gateway/fast/fastStore.js', () => ({ fastReadStatus: stores.fast }));
vi.mock('../../src/db/gatewayRequestStatus.js', () => ({ getGatewayRequestStatus: stores.durable }));
import { gatewayStatusRoutes } from '../../src/routes/gatewayStatus.js';

const requestId = '7eb7fae2-ad22-4106-831a-8a4945814aa2';
const url = '/v1/ai/requests/' + requestId;
let app;

beforeEach(async () => {
  stores.fast.mockReset().mockResolvedValue(null);
  stores.durable.mockReset().mockResolvedValue(null);
  app = Fastify();
  app.decorateRequest('user', null);
  app.addHook('onRequest', async request => {
    request.user = { sessionVersion: 'v2', email: 'fixture@example.invalid', installationId: 'fixture', product: 'web' };
  });
  await app.register(gatewayStatusRoutes, { now: () => 1_000_000 });
});

afterEach(async () => { await app.close(); });

it('reports an unavailable fast store plus a durable miss as retryable status unavailability', async () => {
  stores.fast.mockRejectedValueOnce(new Error('fixture Redis unavailable'));
  const result = await app.inject(url);
  expect(result.statusCode).toBe(503);
  expect(result.json().code).toBe('GATEWAY_UNAVAILABLE');
  expect(result.headers['cache-control']).toBe('no-store');
  expect(stores.durable).toHaveBeenCalledOnce();
});

it('uses a verified durable result when the fast store is unavailable', async () => {
  stores.fast.mockRejectedValueOnce(new Error('fixture Redis unavailable'));
  stores.durable.mockResolvedValueOnce({ request_id: requestId, state: 'SUCCEEDED' });
  const result = await app.inject(url);
  expect(result.statusCode).toBe(200);
  expect(result.json().state).toBe('SUCCEEDED');
});

it('does not regress stale status when the route falls back to the durable store', async () => {
  const status = { request_id: requestId, operation: 'web_generate', state: 'DISPATCHING', created_at: new Date(750_000) };
  stores.fast.mockResolvedValueOnce(status).mockRejectedValueOnce(new Error('fixture Redis unavailable'));
  stores.durable.mockResolvedValueOnce(null).mockResolvedValueOnce(status);
  const fast = await app.inject(url);
  const fallback = await app.inject(url);
  expect(fast.statusCode).toBe(200);
  expect(fallback.json()).toEqual(fast.json());
  expect(fallback.json().state).toBe('UNRESOLVED');
  expect(status.state).toBe('DISPATCHING');
});

it('uses the operation deadline and preserves terminal or still-recent statuses', async () => {
  stores.fast.mockResolvedValueOnce({ request_id: requestId, operation: 'web_embed',
    state: 'DISPATCHING', created_at: new Date(910_000) });
  stores.durable.mockResolvedValueOnce(null).mockResolvedValueOnce({ request_id: requestId, operation: 'web_embed',
    state: 'DISPATCHING', created_at: new Date(909_999) });
  stores.durable.mockResolvedValueOnce({ request_id: requestId, operation: 'web_embed',
    state: 'SUCCEEDED', created_at: new Date(0) });
  expect((await app.inject(url)).json().state).toBe('DISPATCHING');
  expect((await app.inject(url)).json().state).toBe('UNRESOLVED');
  expect((await app.inject(url)).json().state).toBe('SUCCEEDED');
});

it('prefers a verified terminal Redis receipt over an unfinished durable projection', async () => {
  stores.fast.mockResolvedValueOnce({ request_id: requestId, state: 'SUCCEEDED' });
  stores.durable.mockResolvedValueOnce({ request_id: requestId, state: 'DISPATCHING', created_at: new Date(0) });
  expect((await app.inject(url)).json().state).toBe('SUCCEEDED');
  expect(stores.fast).toHaveBeenCalledExactlyOnceWith({
    requestId, accountEmail: 'fixture@example.invalid', installationId: 'fixture', product: 'web',
  });
});

it('returns not found only when the inspected stores completed without a hit', async () => {
  const result = await app.inject(url);
  expect(result.statusCode).toBe(404);
  expect(result.json().code).toBe('NOT_FOUND');
});
