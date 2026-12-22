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

it('returns verified terminal durable receipt while Redis is stalled or later fails', async()=>{
  let rejectFast;
  const stalled=new Promise((_,reject)=>{rejectFast=reject;});
  stores.fast.mockReturnValueOnce(stalled);
  stores.durable.mockResolvedValueOnce({request_id:requestId,state:'UNRESOLVED',usage:null});
  let result;
  const response=Promise.resolve(app.inject(url)).then(value=>{result=value;return value;});
  try {
    await vi.waitFor(()=>expect(result?.statusCode).toBe(200),{timeout:1000,interval:5});
    expect(result.json()).toMatchObject({state:'UNRESOLVED',usage:null});
    expect(stores.fast).toHaveBeenCalledOnce();
  } finally { rejectFast(Error('late Redis failure'));await response; }
});

it('still waits for Redis on pending or missing durable receipts',async()=>{
  let finishFast;
  stores.fast.mockReturnValueOnce(new Promise(resolve=>{finishFast=resolve;}));
  stores.durable.mockResolvedValueOnce({request_id:requestId,state:'DISPATCHING'});
  let completed=false;
  const response=Promise.resolve(app.inject(url)).then(value=>{completed=true;return value;});
  await vi.waitFor(()=>expect(stores.fast).toHaveBeenCalledOnce(),{timeout:1000});
  await new Promise(resolve=>setImmediate(resolve));
  expect(completed).toBe(false);
  finishFast({request_id:requestId,state:'FAILED'});
  expect((await response).json().state).toBe('FAILED');
});

it('concurrent terminal requests complete without waiting for unrelated transient results', async()=>{
  const finish=[];
  stores.fast.mockImplementation(()=>new Promise(resolve=>finish.push(resolve)));
  stores.durable.mockResolvedValueOnce({request_id:requestId,state:'SUCCEEDED',usage:null})
    .mockResolvedValueOnce({request_id:requestId,state:'CANCELLED',usage:null});
  let results;
  const requests=Promise.all([app.inject(url),app.inject(url)]).then(value=>{results=value;return value;});
  try {
    await vi.waitFor(()=>expect(results?.length).toBe(2),{timeout:1000});
    expect(results.map(r=>r.json().state).sort()).toEqual(['CANCELLED','SUCCEEDED']);
    expect(stores.fast).toHaveBeenCalledTimes(2);
  } finally {
    finish.forEach(resolve=>resolve({request_id:requestId,state:'FAILED'}));
    await requests;
  }
});

it('durable failure plus terminal Redis returns the same authoritative fallback; two misses remain 404',async()=>{
  stores.durable.mockRejectedValueOnce(Error('Mongo unavailable'));
  stores.fast.mockResolvedValueOnce({request_id:requestId,state:'FAILED'});
  expect((await app.inject(url)).json().state).toBe('FAILED');
  expect((await app.inject(url)).statusCode).toBe(404);
});
