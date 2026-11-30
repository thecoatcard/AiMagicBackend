import Fastify from 'fastify';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { gatewayLiveRoutes } from '../../src/routes/gatewayLive.js';
import { createLiveDurability } from '../../src/gateway/live/liveDurability.js';
import { createLiveTicketStore, createMemoryTicketBackend } from '../../src/gateway/live/liveTicketStore.js';
import { PLACEHOLDER_LIVE_LIMITS } from '../../src/gateway/live/liveConstants.js';
import { createFakeLiveDeps, createFakeUpstreamLive, PROVIDER_URL, SECRET } from '../helpers/fakeLive.js';

const credentialId = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
const reservation = {
  limits: { requests: 10, tokens: 1000, concurrent: 2 }, units: { requests: 1, tokens: 1, concurrent: 1 },
  quotaTtlSeconds: 3600, leaseTtlSeconds: 3600,
};
const profiles = {
  web: {
    live_transcribe: { kind: 'live', models: ['live'], tools: ['report_question'] },
    chat_text: { models: ['chat'], tools: [] },
  },
};
const body = { operation: 'live_transcribe', model: 'live', tools: ['report_question'] };
const pcm = bytes => Buffer.alloc(bytes, 1);

const running = [];
afterEach(async () => {
  while (running.length) await running.pop()();
});

async function waitFor(check, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('condition not met in time');
}

async function boot({ limits = {}, enabled = true, storeOptions = {}, authTtlMs = 3_600_000, upstreamOptions = {} } = {}) {
  const stores = createFakeLiveDeps(storeOptions);
  const ctx = { ...stores, upstreams: [], authTtlMs, upstreamOptions };
  const memory = createMemoryTicketBackend();
  const options = {
    profiles,
    ticketStore: createLiveTicketStore({ backend: memory }),
    durability: createLiveDurability(stores.deps),
    getLiveSession: async ({ sessionId, accountEmail, installationId, product }) => {
      const record = stores.state.sessions.get(sessionId);
      if (!record || record.accountEmail !== accountEmail.toLowerCase() ||
          record.installationId !== installationId || record.product !== product) return null;
      return { session_id: sessionId, state: record.state, close_reason: record.reason };
    },
    authExpiryMs: () => Date.now() + ctx.authTtlMs,
    checkAuthorization: async () => ctx.authorized !== false,
    validateAccessToken: async token => ctx.tokens?.[token] ?? { valid: false },
    log: () => {},
    onRelay: relay => { ctx.relay = relay; },
    ...(enabled && {
      prepareLive: async () => ({ reservation, credentialId, limits: { ...PLACEHOLDER_LIVE_LIMITS, ...limits } }),
      createUpstream: () => {
        const upstream = createFakeUpstreamLive(ctx.upstreamOptions);
        ctx.upstreams.push(upstream);
        return upstream;
      },
    }),
  };
  const app = Fastify();
  app.register(async scope => {
    scope.addHook('preHandler', async request => {
      const header = request.headers['x-test-user'];
      if (header) request.user = { ...JSON.parse(header), sessionVersion: 'v2' };
    });
    scope.register(gatewayLiveRoutes, options);
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  running.push(() => app.close());
  const port = app.server.address().port;
  return Object.assign(ctx, { app, port, base: `http://127.0.0.1:${port}` });
}

const userA = { email: 'user@test.com', installationId: 'inst-1', product: 'web' };
const userB = { email: 'user@test.com', installationId: 'inst-2', product: 'web' };
let keyCounter = 0;

async function createSession(t, { user = userA, payload = body, key = `key-${++keyCounter}`, headers = {} } = {}) {
  const response = await fetch(`${t.base}/v1/ai/live/sessions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(user && { 'x-test-user': JSON.stringify(user) }),
      ...(key && { 'idempotency-key': key }),
      ...headers,
    },
    body: JSON.stringify(payload),
  });
  return { status: response.status, json: await response.json(), headers: response.headers };
}

/** Real loopback WebSocket client that records everything it receives. */
function connect(t, ticket, { protocols, path = '/v1/ai/live/connect', headers } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${t.port}${path}`, protocols ?? ['aimagic-live.v1', `ticket.${ticket}`], { headers });
  const client = { ws, frames: [], binary: [], closeCode: null, status: null };
  client.closed = new Promise(resolve => ws.once('close', code => { client.closeCode = code; resolve(code); }));
  client.opened = new Promise(resolve => ws.once('open', resolve));
  client.rejected = new Promise(resolve => {
    ws.once('unexpected-response', (_req, res) => { client.status = res.statusCode; res.resume(); resolve(res.statusCode); });
    ws.once('error', () => resolve(client.status));
  });
  ws.on('message', (data, isBinary) => (isBinary ? client.binary.push(data) : client.frames.push(JSON.parse(data.toString()))));
  ws.on('error', () => {});
  running.push(async () => ws.terminate());
  client.send = frame => ws.send(JSON.stringify(frame));
  client.hello = (session, installationId = 'inst-1') => client.send({ type: 'hello', session_id: session, installation_id: installationId });
  client.has = type => client.frames.some(frame => frame.type === type);
  return client;
}

async function openSession(t, options) {
  const created = await createSession(t, options);
  expect(created.status).toBe(201);
  const client = connect(t, created.json.ticket);
  await client.opened;
  client.hello(created.json.session_id);
  await waitFor(() => client.has('ready'));
  return { created: created.json, client, upstream: t.upstreams.at(-1) };
}

describe('live gateway integration', () => {
  it('runs a normal session end to end with a fake upstream', async () => {
    const t = await boot();
    const { created, client, upstream } = await openSession(t);
    expect(created).toMatchObject({ connect_path: '/v1/ai/live/connect', subprotocol: 'aimagic-live.v1' });
    expect(Object.keys(created).sort()).toEqual(['connect_path', 'limits', 'session_id', 'subprotocol', 'ticket', 'ticket_expires_at']);
    expect(t.state.order.slice(0, 3)).toEqual(['admission', 'reserve', 'attempt']);

    client.ws.send(pcm(3200));
    client.send({ type: 'text', text: 'hi' });
    await waitFor(() => upstream.sent.length === 2);
    upstream.emit({ type: 'transcript', role: 'input', text: 'hello', final: true });
    upstream.emit({ type: 'audio', data: Buffer.alloc(960, 3) });
    upstream.emit({ type: 'tool_call', call_id: 'c1', name: 'report_question', args: { q: 'why' } });
    await waitFor(() => client.has('tool_call') && client.binary.length === 1);
    client.send({ type: 'tool_result', call_id: 'c1', name: 'report_question', response: { ok: true } });
    await waitFor(() => upstream.sent.some(frame => frame.type === 'tool_result'));
    client.send({ type: 'close' });
    expect(await client.closed).toBe(1000);

    await waitFor(() => t.state.events.length === 1);
    expect(t.state.events[0]).toMatchObject({ status: 'SUCCEEDED', operation: 'live_transcribe' });
    expect(t.state.events[0].usage).toMatchObject({ source: 'estimated', audioInputBytes: 3200, audioOutputBytes: 960 });
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });
    expect(upstream.close).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(client.frames)).not.toMatch(/googleapis|AIza|api[_-]?key/i);
  });

  it('refuses a wrong ticket, a missing subprotocol and credentials in the URL', async () => {
    const t = await boot();
    expect(await connect(t, 'x'.repeat(43)).rejected).toBe(401);
    const created = await createSession(t);
    expect(await connect(t, null, { protocols: ['ticket.' + created.json.ticket] }).rejected).toBe(401);
    expect(await connect(t, null, { protocols: ['aimagic-live.v1'] }).rejected).toBe(401);
    expect(await connect(t, created.json.ticket, { path: `/v1/ai/live/connect?ticket=${created.json.ticket}` }).rejected).toBe(400);
    expect(await connect(t, created.json.ticket, { path: '/v1/ai/live/connect?token=abc' }).rejected).toBe(400);
    // None of those spent the real ticket, which still works once.
    const ok = connect(t, created.json.ticket);
    await ok.opened;
    ok.ws.close();
  });

  it('allows a ticket to be used once and denies the replay', async () => {
    const t = await boot();
    const created = await createSession(t);
    const first = connect(t, created.json.ticket);
    await first.opened;
    const replay = connect(t, created.json.ticket);
    expect(await replay.rejected).toBe(401);
    first.ws.close();
    await first.closed;
    await waitFor(() => t.state.events.length === 1);
  });

  it('denies another installation, by bearer proof or by hello, and finalizes the session', async () => {
    const t = await boot();
    t.tokens = { 'token-b': { valid: true, email: 'user@test.com', installationId: 'inst-2', product: 'web', expiresAt: Date.now() + 9e6 } };
    const stolen = await createSession(t);
    const viaBearer = connect(t, stolen.json.ticket, { headers: { authorization: 'Bearer token-b' } });
    expect(await viaBearer.rejected).toBe(403);
    await waitFor(() => t.state.events.length === 1);
    expect(t.state.events[0].status).toBe('CANCELLED');
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });
    expect(await connect(t, stolen.json.ticket).rejected).toBe(401);

    const second = await createSession(t);
    const viaHello = connect(t, second.json.ticket);
    await viaHello.opened;
    viaHello.hello(second.json.session_id, 'inst-2');
    expect(await viaHello.closed).toBe(4403);
    expect(t.upstreams).toHaveLength(1);
    expect(t.upstreams[0].connect).not.toHaveBeenCalled();
  });

  it('closes on oversized frames, above and below the transport ceiling', async () => {
    const t = await boot();
    const a = await openSession(t);
    a.client.ws.send(pcm(PLACEHOLDER_LIVE_LIMITS.maxAudioFrameBytes + 2));
    expect(await a.client.closed).toBe(1009);

    const b = await openSession(t);
    b.client.ws.send(pcm(2 * 1024 * 1024));
    expect(await b.client.closed).toBe(1009);
    await waitFor(() => t.state.events.length === 2);
    expect(t.state.events.every(event => event.status === 'CANCELLED')).toBe(true);
  });

  it('closes and finalizes a slow consumer that stops reading', async () => {
    const t = await boot({ limits: { highWaterBytes: 64 * 1024, slowConsumerMs: 200, maxQueueBytes: 256 * 1024, maxQueueFrames: 64 } });
    const { client, upstream } = await openSession(t);
    client.ws._socket.pause();
    const chunk = Buffer.alloc(32 * 1024, 7);
    for (let i = 0; i < 400 && !t.state.events.length; i++) {
      upstream.emit({ type: 'audio', data: chunk });
      if (i % 20 === 0) await new Promise(resolve => setTimeout(resolve, 5));
    }
    await waitFor(() => t.state.events.length === 1);
    expect(t.state.events[0].status).toBe('CANCELLED');
    expect([...t.state.sessions.values()][0].reason).toBe('slow_consumer');
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });
  });

  it('records a cancelled session when the client aborts', async () => {
    const t = await boot();
    const { client, upstream } = await openSession(t);
    client.ws.send(pcm(640));
    await waitFor(() => upstream.sent.length === 1);
    client.ws.terminate();
    await waitFor(() => t.state.events.length === 1);
    expect(t.state.events[0]).toMatchObject({ status: 'CANCELLED' });
    expect(upstream.close).toHaveBeenCalledTimes(1);
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });
  });

  it('maps an upstream failure to a defined close code without provider text', async () => {
    const t = await boot({ upstreamOptions: { failConnect: true } });
    const created = await createSession(t);
    const client = connect(t, created.json.ticket);
    await client.opened;
    client.hello(created.json.session_id);
    expect(await client.closed).toBe(4500);
    expect(client.frames.find(frame => frame.type === 'closing')).toMatchObject({ code: 'UPSTREAM_FAILED', close_code: 4500 });
    const wire = JSON.stringify(client.frames);
    expect(wire).not.toContain(SECRET);
    expect(wire).not.toContain(PROVIDER_URL);
    await waitFor(() => t.state.events.length === 1);
    expect(t.state.events[0].status).toBe('FAILED');
  });

  it('drains active sessions on server shutdown and refuses new ones', async () => {
    const t = await boot();
    const { client } = await openSession(t);
    await t.relay.drain({ graceMs: 0 });
    expect(await client.closed).toBe(1001);
    expect(client.frames.find(frame => frame.type === 'closing')).toMatchObject({ code: 'DRAINING' });
    await waitFor(() => t.state.events.length === 1);
    expect(t.state.events[0].status).toBe('CANCELLED');
    expect([...t.state.sessions.values()][0].reason).toBe('drained');
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });
    expect((await createSession(t)).status).toBe(503);
    expect(await connect(t, 'y'.repeat(43)).rejected).toBe(503);
  });

  it('warns before token expiry and closes the session if it is not reauthorized', async () => {
    const t = await boot({ authTtlMs: 400, limits: { reauthWarnMs: 250, reauthGraceMs: 80, idleTimeoutMs: 5000 } });
    const { client } = await openSession(t);
    expect(await client.closed).toBe(4401);
    expect(client.has('auth_expiring')).toBe(true);
    await waitFor(() => t.state.events.length === 1);
    expect(t.state.events[0].status).toBe('CANCELLED');
    expect((await createSession(Object.assign(t, { authTtlMs: -1 }))).status).toBe(401);
  });

  it('terminates a live session once the installation is revoked', async () => {
    const t = await boot({ limits: { revocationCheckMs: 30 } });
    const { client } = await openSession(t);
    t.authorized = false;
    expect(await client.closed).toBe(4410);
    await waitFor(() => t.state.events.length === 1);
    expect(t.state.events[0].status).toBe('CANCELLED');
  });

  it('finalizes a ticket that is never used', async () => {
    const t = await boot({ limits: { ticketTtlMs: 40 } });
    const created = await createSession(t);
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(await connect(t, created.json.ticket).rejected).toBe(401);
    await waitFor(() => t.state.events.length === 1);
    expect([...t.state.sessions.values()][0].reason).toBe('ticket_expired');
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });
  });

  it('is unavailable by default and validates session requests', async () => {
    const off = await boot({ enabled: false });
    const disabled = await createSession(off);
    expect(disabled).toMatchObject({ status: 503, json: { code: 'GATEWAY_UNAVAILABLE' } });
    expect(await connect(off, 'z'.repeat(43)).rejected).toBe(404);

    const t = await boot();
    expect((await createSession(t, { user: null })).status).toBe(401);
    expect((await createSession(t, { key: null })).status).toBe(400);
    expect((await createSession(t, { payload: { ...body, extra: 1 } })).status).toBe(400);
    expect((await createSession(t, { payload: { ...body, tools: ['delete_all'] } })).status).toBe(403);
    expect((await createSession(t, { payload: { operation: 'chat_text', model: 'chat' } })).status).toBe(403);
    expect((await createSession(t, { payload: { ...body, model: 'nope' } })).status).toBe(403);
  });

  it('replays an idempotent create without a second ticket, and reports a conflict', async () => {
    const t = await boot();
    const first = await createSession(t, { key: 'same' });
    const replay = await createSession(t, { key: 'same' });
    expect(replay.status).toBe(200);
    expect(replay.json).toEqual({ session_id: first.json.session_id, state: 'DISPATCHING' });
    expect(replay.json.ticket).toBeUndefined();
    expect((await createSession(t, { key: 'same', payload: { ...body, tools: [] } })).status).toBe(409);
    expect(first.headers.get('cache-control')).toBe('no-store');
  });

  it('denies a session when the concurrency lease is refused', async () => {
    const t = await boot({ storeOptions: { denyReserve: true } });
    expect((await createSession(t)).status).toBe(429);
    expect(t.upstreams).toHaveLength(0);
  });

  it('allows the owning installation to terminate a live session via DELETE and stays idempotent', async () => {
    const t = await boot();
    const { created, client } = await openSession(t);

    // Different installation cannot see or terminate the session.
    const other = await fetch(`${t.base}/v1/ai/live/sessions/${created.session_id}`, {
      method: 'DELETE',
      headers: { 'x-test-user': JSON.stringify(userB) },
    });
    expect(other.status).toBe(404);
    expect(t.relay.activeCount()).toBe(1);

    // Invalid UUID returns 404.
    const invalid = await fetch(`${t.base}/v1/ai/live/sessions/not-a-uuid`, {
      method: 'DELETE',
      headers: { 'x-test-user': JSON.stringify(userA) },
    });
    expect(invalid.status).toBe(404);

    // Owner terminates the active session cleanly.
    const del = await fetch(`${t.base}/v1/ai/live/sessions/${created.session_id}`, {
      method: 'DELETE',
      headers: { 'x-test-user': JSON.stringify(userA) },
    });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ session_id: created.session_id, state: 'CANCELLED' });
    expect(await client.closed).toBe(1000);
    await waitFor(() => t.state.events.length === 1);
    expect(t.state.events[0].status).toBe('CANCELLED');
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });

    // Second DELETE is idempotent.
    const again = await fetch(`${t.base}/v1/ai/live/sessions/${created.session_id}`, {
      method: 'DELETE',
      headers: { 'x-test-user': JSON.stringify(userA) },
    });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ session_id: created.session_id, state: 'CANCELLED' });
  });
});
