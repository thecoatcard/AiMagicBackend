import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { createReadinessGate } from '../../src/middleware/readiness.js';
import { buildServer } from '../../src/server.js';

let app;
afterEach(async () => { await app?.close(); });

async function build(isReady) {
  app = Fastify();
  app.addHook('onRequest', createReadinessGate(isReady));
  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/v1/ping', async () => ({ pong: true }));
  app.get('/auth/x', async () => ({ ok: true }));
  await app.ready();
  return app;
}

describe('startup readiness gate', () => {
  it('answers 503 with Retry-After and a stable code for /v1/* before ready', async () => {
    let ready = false;
    await build(() => ready);
    const res = await app.inject({ method: 'GET', url: '/v1/ping' });
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.json()).toMatchObject({ code: 'SERVICE_STARTING' });

    ready = true;
    expect((await app.inject({ method: 'GET', url: '/v1/ping' })).statusCode).toBe(200);
  });

  it('wires deployment readiness and guarded routes to the same gate without affecting liveness', async () => {
    let ready = false;
    app = buildServer({ isReady: () => ready, gateway: {} });
    app.get('/v1/readiness-test', async () => ({ status: 'ok' }));

    const probe = () => app.inject({ method: 'GET', url: '/health/ready' });
    const liveness = () => app.inject({ method: 'GET', url: '/health' });
    const guarded = () => app.inject({ method: 'GET', url: '/v1/readiness-test' });
    const unready = await probe();
    expect(unready.statusCode).toBe(503);
    expect(unready.json()).toEqual({ status: 'unavailable',release_identity:{status:'unverified'} });
    expect(unready.headers['cache-control']).toBe('no-store');
    expect((await liveness()).statusCode).toBe(200);
    expect((await guarded()).statusCode).toBe(503);

    ready = true;
    expect((await probe()).json()).toEqual({ status: 'ready',release_identity:{status:'unverified'} });
    expect((await probe()).statusCode).toBe(200);
    expect((await guarded()).statusCode).toBe(200);

    ready = false;
    expect((await probe()).statusCode).toBe(503);
    expect((await liveness()).statusCode).toBe(200);
  });

  it('keeps /health and non-v1 routes open while starting', async () => {
    await build(() => false);
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/auth/x' })).statusCode).toBe(200);
  });
});
