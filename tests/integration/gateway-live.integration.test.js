import Fastify from 'fastify';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { gatewayLiveRoutes } from '../../src/routes/gatewayLive.js';
import { LIVE_CAPABILITY_PROFILES } from '../../src/gateway/liveProfiles.js';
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
  coatcard: { live_transcribe: { kind: 'live', models: ['live'], tools: ['report_question'] } },
  flow: { flow_live: { kind: 'live', models: ['live_stt'], tools: [] } },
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

async function boot({ limits = {}, enabled = true, storeOptions = {}, authTtlMs = 3_600_000, upstreamOptions = {},
  generationAdmissionProblem, override, sharedStores, sharedMemory } = {}) {
  const stores = sharedStores ?? createFakeLiveDeps(storeOptions);
  const ctx = { ...stores, upstreams: [], authTtlMs, upstreamOptions };
  const memory = sharedMemory ?? createMemoryTicketBackend();
  const options = {
    profiles, generationAdmissionProblem,
    ticketStore: createLiveTicketStore({ backend: memory }),
    durability: createLiveDurability(stores.deps),
    getLiveSession: async ({ sessionId, accountEmail, installationId, product }) => {
      const record = stores.state.sessions.get(sessionId);
      if (!record || record.accountEmail !== accountEmail.toLowerCase() ||
          record.installationId !== installationId || record.product !== product) return null;
      return { session_id: sessionId, state: record.state, close_reason: record.reason,
        cancel_requested_at: record.cancel_requested_at };
    },
    requestCancellation: async ({ sessionId, accountEmail, installationId, product }) => {
      const record = stores.state.sessions.get(sessionId);
      if (record?.state !== 'OPEN' || record.accountEmail !== accountEmail.toLowerCase() ||
          record.installationId !== installationId || record.product !== product) return null;
      record.cancel_requested_at ??= new Date();
      return { ...record };
    },
    readCancellations: async ids => ids.filter(id => stores.state.sessions.get(id)?.cancel_requested_at),
    cancellationPollMs: 25,
    authExpiryMs: () => Date.now() + ctx.authTtlMs,
    checkAuthorization: async () => ctx.authorized !== false,
    validateAccessToken: async token => ctx.validate?.(token) ?? ctx.tokens?.[token] ?? { valid: false },
    log: () => {},
    onRelay: relay => { ctx.relay = relay; },
    cleanup: { supports: handle => handle.operation === 'flow_live', run: async ({ transcript }) => ({ text: transcript }) },
    ...(enabled && {
      prepareLive: async () => ({ reservation, credentialId, limits: { ...PLACEHOLDER_LIVE_LIMITS, ...limits } }),
      createUpstream: () => {
        const upstream = createFakeUpstreamLive(ctx.upstreamOptions);
        ctx.upstreams.push(upstream);
        return upstream;
      },
    }),
  };
  Object.assign(options, override?.(options, ctx));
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

it('removes native Live owner product ceilings only after fresh identity verification', async () => {
  const accountId='a'.repeat(24);
  const identity={valid:true,role:'owner',accountId,verifiedAccountId:accountId,
    email:userA.email,installationId:userA.installationId,product:userA.product};
  const claimed={...userA,role:'owner',accountId};
  const t=await boot({override:()=>({validateUsageIdentity:async()=>identity})});
  const invoke=()=>createSession(t,{user:claimed,headers:{authorization:'Bearer fixture-token'}});
  const first=await invoke();
  expect(first.status).toBe(201);
  const ownerReservation=t.deps.reserveGatewayQuota.mock.calls.at(-1)[0];
  expect(ownerReservation.limits).toEqual({requests:0,tokens:0,concurrent:2});
  expect(ownerReservation.units).toEqual(reservation.units);
  identity.role='admin';
  expect((await invoke()).status).toBe(201);
  expect(t.deps.reserveGatewayQuota.mock.calls.at(-1)[0].limits).toEqual(reservation.limits);
  identity.role='owner';identity.valid=false;
  expect((await invoke()).status).toBe(201);
  expect(t.deps.reserveGatewayQuota.mock.calls.at(-1)[0].limits).toEqual(reservation.limits);
});

it('blocks new Live sessions before a ticket or upstream is created when generation is disabled', async () => {
  const t = await boot({ generationAdmissionProblem: async () => ({ code: 'GENERATION_DISABLED', error: 'Disabled' }) });
  const response = await createSession(t);
  expect(response.status).toBe(503);
  expect(response.json.code).toBe('GENERATION_DISABLED');
  expect(t.state.sessions.size).toBe(0);
  expect(t.upstreams).toHaveLength(0);
});

it.each(['flags', 'auth', 'prepare', 'admit', 'ticket'])('bounds Live %s and fences late results before upgrade', async stage => {
  let unblock;
  let entered = false;
  let discarded = false;
  const gate = new Promise(resolve => { unblock = resolve; });
  const hold = async fn => {
    entered = true;
    await gate;
    return fn();
  };
  const t = await boot({ override: ({ authExpiryMs, prepareLive, durability, ticketStore }) => ({
    admissionTimeoutMs: 120,
    ...(stage === 'flags' && { generationAdmissionProblem: () => hold(() => undefined) }),
    ...(stage === 'auth' && { authExpiryMs: request => hold(() => authExpiryMs(request)) }),
    ...(stage === 'prepare' && { prepareLive: input => hold(() => prepareLive(input)) }),
    ...(stage === 'admit' && { durability: { ...durability,
      admit: input => hold(() => durability.admit({ ...input, signal: undefined })) } }),
    ...(stage === 'ticket' && { ticketStore: { ...ticketStore,
      issue: (...args) => hold(() => ticketStore.issue(...args)),
      discard: async id => { discarded = true; return ticketStore.discard(id); },
    } }),
  }) });
  const response = await createSession(t);
  expect(entered).toBe(true);
  expect(response.status).toBe(503);
  expect(response.json).not.toHaveProperty('ticket');
  unblock();
  if (stage === 'admit' || stage === 'ticket') {
    await waitFor(() => t.state.releases.credential === 1 && (stage !== 'ticket' || discarded));
    expect([...t.state.sessions.values()]).toEqual([expect.objectContaining({ state: 'CANCELLED' })]);
  } else {
    await new Promise(resolve => setImmediate(resolve));
    expect(t.state.sessions.size).toBe(0);
  }
  expect(t.upstreams).toHaveLength(0);
});

it('cancels a late quota reservation without beginning Live credential or provider work', async () => {
  let unblock;
  let entered = false;
  const gate = new Promise(resolve => { unblock = resolve; });
  const t = await boot({ override: (_o, { deps }) => {
    const reserve = deps.reserveGatewayQuota.getMockImplementation();
    deps.reserveGatewayQuota.mockImplementation(async scope => {
      entered = true;
      await gate;
      return reserve(scope);
    });
    return { admissionTimeoutMs: 120 };
  } });
  const response = await createSession(t);
  expect(entered).toBe(true);
  expect(response.status).toBe(503);
  unblock();
  await waitFor(() => t.state.releases.reservation === 1);
  expect([...t.state.states.values()]).toEqual(['CANCELLED']);
  expect(t.deps.acquireGatewayCredential).not.toHaveBeenCalled();
  expect(t.upstreams).toHaveLength(0);
});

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
  client.hello(created.json.session_id, created.json.installation_id);
  await waitFor(() => client.has('ready'));
  return { created: created.json, client, upstream: t.upstreams.at(-1) };
}

describe('live gateway integration', () => {
  it('snapshots an installation-scoped Coatcard version, never changes it on replay, and ignores unknown reports', async () => {
    const t = await boot();
    const user = { ...userA, product: 'coatcard' };
    const version = value => ({ 'X-Coatcard-App-Version': value });
    const key = 'coatcard-report-fixture';
    const first = await createSession(t, { user, key, headers: version('1.2.3-beta.1') });
    expect(first.status).toBe(201);
    expect(first.json).not.toHaveProperty('reported_app_version');
    const id = first.json.session_id;
    const replay = await createSession(t, { user, key, headers: version('9.0.0') });
    expect(replay.status).toBe(200);
    expect(replay.json.session_id).toBe(id);
    expect(t.state.sessions.get(id)).toMatchObject({
      accountEmail: user.email, installationId: user.installationId, reportedAppVersion: '1.2.3-beta.1',
    });
    const another = { ...user, installationId: 'inst-2' };
    const separate = await createSession(t, { user: another, key, headers: version('2.0.0') });
    expect(separate.status).toBe(201);
    expect(separate.json.session_id).not.toBe(id);
    for (const entry of [
      await createSession(t, { user, headers: version('1.2.3, 2.0.0') }),
      await createSession(t, { user }),
      await createSession(t, { user: userA, headers: version('1.2.3') }),
    ]) {
      expect(entry.status).toBe(201);
      expect(t.state.sessions.get(entry.json.session_id)).not.toHaveProperty('reportedAppVersion');
    }
    const cancel = await fetch(t.base + '/v1/ai/live/sessions/' + id, {
      method: 'DELETE', headers: { 'x-test-user': JSON.stringify(user) },
    });
    expect(cancel.status).toBe(200);
    expect(t.state.events.find(event => event.requestId === id)).toMatchObject({
      accountEmail: user.email, product: 'coatcard', reportedAppVersion: '1.2.3-beta.1',
    });
  });

  const flow = {
    user: { ...userA, product: 'flow' }, payload: { operation: 'flow_live', model: 'live_stt', tools: [] },
  };

  it('reconnects with a new Flow ticket, drains terminal frames and acknowledges only after both releases', async () => {
    const t = await boot();
    const first = await openSession(t, { ...flow, key: 'flow-reconnect' });
    first.client.ws.send(pcm(3200));
    await waitFor(() => first.upstream.sent.length > 0);
    first.client.ws.terminate();
    await waitFor(() => t.state.releases.credential === 1);
    expect(t.state.events[0].status).toBe('CANCELLED');
    const replay = await createSession(t, { ...flow, key: 'flow-reconnect' });
    expect(replay.status).toBe(200);
    expect(replay.json).toEqual({ session_id: first.created.session_id, state: 'CANCELLED' });
    const second = await openSession(t, flow);
    expect(second.created.session_id).not.toBe(first.created.session_id);
    expect(second.created.limits.max_bytes_per_second).toBe(PLACEHOLDER_LIVE_LIMITS.maxBytesPerSecond);
    first.upstream.emit({ type: 'transcript', role: 'input', text: 'stale', final: true });
    second.client.ws.send(pcm(3200));
    second.client.send({ type: 'audio_end', cleanup: { system: 'Fix.' } });
    await waitFor(() => second.upstream.sent.length === 2);
    second.upstream.emit({ type: 'transcript', role: 'input', text: 'hello', final: true });
    second.upstream.emit({ type: 'turn_complete' });
    await waitFor(() => second.client.has('cleaned'));
    let release;
    t.deps.releaseGatewayCredential.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    second.client.send({ type: 'close' });
    await waitFor(() => !!release);
    expect(second.client.has('released')).toBe(false);
    expect(second.client.closeCode).toBeNull();
    expect(t.state.releases.reservation).toBe(2);
    release(true);
    expect(await second.client.closed).toBe(1000);
    expect(second.client.frames.map(f => f.type)).toEqual([
      'ready', 'transcript', 'cleanup_started', 'turn_complete', 'cleaned', 'released',
    ]);
    expect(second.client.frames.at(-1)).toEqual({ type: 'released', state: 'SUCCEEDED' });
    expect(second.client.frames[1].text).toBe('hello');
    expect(t.state.events.map(e => e.status)).toEqual(['CANCELLED', 'SUCCEEDED']);
    expect(t.relay.activeCount()).toBe(0);
  });

  it.each([['concurrent', 'concurrent'], ['requests', 'quota'], ['tokens', 'quota'], ['fixture-private-internal', undefined]])(
    'LIVE-14/23 preserves legacy 429 and only adds safe admission reason for %s', async (reason, expected) => {
      const t = await boot();
      t.deps.reserveGatewayQuota.mockResolvedValueOnce({ allowed: false, reason });
      const result = await createSession(t);
      expect(result.status).toBe(429);
      expect(result.json).toMatchObject({ code: 'QUOTA_EXCEEDED', error: 'Gateway quota exceeded for this request' });
      if (expected) expect(result.json.limit_reason).toBe(expected);
      else expect(result.json).not.toHaveProperty('limit_reason');
      expect(JSON.stringify(result.json)).not.toContain('fixture-private-internal');
      expect(t.upstreams).toHaveLength(0);
    },
  );

  it('never confirms Flow release if a lease no longer matches', async () => {
    const t = await boot();
    const { client } = await openSession(t, flow);
    t.deps.releaseGatewayCredential.mockResolvedValueOnce(false);
    client.send({ type: 'close' });
    expect(await client.closed).toBe(4503);
    expect(client.has('released')).toBe(false);
    expect(t.state.events).toHaveLength(1);
  });

  it('closes active and unclaimed Flow sessions on Fastify shutdown without waiting for client timeouts', async () => {
    const t = await boot();
    const { client } = await openSession(t, flow);
    const unused = await createSession(t, flow);
    expect(unused.status).toBe(201);
    const closed = t.app.close();
    let shutdownDeadline;
    try {
      const fallback = new Promise(resolve => { shutdownDeadline = setTimeout(() => resolve('stalled'), 1200); });
      expect(await Promise.race([client.closed, fallback])).toBe(1001);
      await closed;
      expect(t.state.events.map(e => e.status)).toEqual(['CANCELLED', 'CANCELLED']);
      expect(t.state.releases).toEqual({ reservation: 2, credential: 2 });
    } finally {
      clearTimeout(shutdownDeadline);
      client.ws.terminate();
      await closed;
    }
  });

  it('reclaims the ticket if an upgrade client vanishes before optional proof validation finishes', async () => {
    const t = await boot();
    const { json } = await createSession(t, flow);
    let respond;
    t.validate = () => new Promise(resolve => { respond = resolve; });
    const client = connect(t, json.ticket, { headers: { Authorization: 'Bearer test-token' } });
    await waitFor(() => !!respond);
    client.ws.terminate();
    await client.closed;
    await new Promise(resolve => setTimeout(resolve, 25));
    respond({ valid: true, ...flow.user });
    await waitFor(() => t.state.events.length === 1);
    expect(t.state.events[0].status).toBe('CANCELLED');
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });
    expect(t.relay.activeCount()).toBe(0);
  });

  it('releases a new admission when the caller drops the POST while the record is being created', async () => {
    const t = await boot();
    let finish;
    t.deps.createLiveSessionRecord.mockImplementationOnce(input => new Promise(resolve => {
      finish = () => { t.state.sessions.set(input.sessionId, { ...input, state: 'OPEN' }); resolve(); };
    }));
    const controller = new AbortController();
    const request = fetch(t.base + '/v1/ai/live/sessions', {
      method: 'POST', signal: controller.signal,
      headers: { 'content-type': 'application/json', 'x-test-user': JSON.stringify(flow.user), 'idempotency-key': 'abort-post' },
      body: JSON.stringify(flow.payload),
    }).catch(() => null);
    await waitFor(() => !!finish);
    controller.abort();
    expect(await request).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 25));
    finish();
    await waitFor(() => t.state.events.length === 1);
    expect(t.state.events[0].status).toBe('CANCELLED');
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });
    expect(t.upstreams).toHaveLength(0);
  });

  it('runs a normal session end to end with a fake upstream', async () => {
    const t = await boot();
    const { created, client, upstream } = await openSession(t);
    expect(created).toMatchObject({ connect_path: '/v1/ai/live/connect', subprotocol: 'aimagic-live.v1' });
    expect(created.installation_id).toBe(userA.installationId);
    expect(Object.keys(created).sort()).toEqual(['connect_path', 'installation_id', 'limits', 'session_id', 'subprotocol', 'ticket', 'ticket_expires_at']);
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

  it.each(['deadline', 'disconnect', 'drain'])('settles a spent Live ticket when optional auth is held: %s', async outcome => {
    let enterAuth;
    let authorize;
    const entered = new Promise(resolve => { enterAuth = resolve; });
    const t = await boot({ override: () => ({ upgradeTimeoutMs: 300 }) });
    t.validate = () => {
      enterAuth();
      return new Promise(resolve => { authorize = resolve; });
    };
    const created = await createSession(t);
    expect(created.status).toBe(201);
    const client = connect(t, created.json.ticket, { headers: { authorization: 'Bearer fixture' } });
    await entered;
    if (outcome === 'disconnect') client.ws.terminate();
    if (outcome === 'drain') await t.relay.drain();
    if (outcome === 'deadline') expect(await client.rejected).toBe(503);
    await waitFor(() => t.state.releases.credential === 1);
    const [session] = t.state.sessions.values();
    expect(session.state).toBe('CANCELLED');
    expect(session.reason).toBe({ deadline: 'upgrade_timeout', disconnect: 'upgrade_disconnected', drain: 'drained' }[outcome]);
    authorize({ valid: true, ...userA });
    await new Promise(resolve => setImmediate(resolve));
    expect(t.upstreams).toHaveLength(0);
    expect(t.state.releases.reservation).toBe(1);
  });

  it('finalizes a ticket consumed after the upgrade deadline without starting a provider', async () => {
    let unblock;
    let entered = false;
    const gate = new Promise(resolve => { unblock = resolve; });
    const t = await boot({ override: ({ ticketStore }) => ({ upgradeTimeoutMs: 300, ticketStore: {
      ...ticketStore,
      consume: async ticket => {
        entered = true;
        await gate;
        return ticketStore.consume(ticket);
      },
    } }) });
    const created = await createSession(t);
    expect(created.status).toBe(201);
    const client = connect(t, created.json.ticket);
    expect(await client.rejected).toBe(503);
    expect(entered).toBe(true);
    expect(t.state.releases.credential).toBe(0);
    unblock();
    await waitFor(() => t.state.releases.credential === 1);
    expect([...t.state.sessions.values()]).toEqual([expect.objectContaining({ state: 'CANCELLED', reason: 'upgrade_timeout' })]);
    expect(t.upstreams).toHaveLength(0);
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

  it('delivers a scoped remote cancellation to the replica owning an active Live session', async () => {
    const shared = { sharedStores: createFakeLiveDeps(), sharedMemory: createMemoryTicketBackend() };
    const ownerReplica = await boot(shared);
    const controlReplica = await boot(shared);
    const { created, client } = await openSession(ownerReplica);
    const cancel = user => fetch(controlReplica.base + '/v1/ai/live/sessions/' + created.session_id, {
      method: 'DELETE', headers: { 'x-test-user': JSON.stringify(user) },
    });
    expect((await cancel(userB)).status).toBe(404);
    expect(ownerReplica.state.sessions.get(created.session_id).cancel_requested_at).toBeUndefined();
    const requested = await cancel(userA);
    expect(requested.status).toBe(202);
    expect(await requested.json()).toEqual({ session_id: created.session_id, state: 'OPEN', cancel_requested: true });
    await waitFor(() => ownerReplica.state.releases.credential === 1);
    expect(await client.closed).not.toBeNull();
    expect(ownerReplica.state.sessions.get(created.session_id).state).toBe('CANCELLED');
    expect(ownerReplica.state.events).toHaveLength(1);
    expect((await cancel(userA)).status).toBe(200);
  });

  it('prevents provider setup after a different replica cancels an unused ticket', async () => {
    const shared = { sharedStores: createFakeLiveDeps(), sharedMemory: createMemoryTicketBackend() };
    const creator = await boot(shared);
    const control = await boot(shared);
    const { json } = await createSession(creator);
    const requested = await fetch(control.base + '/v1/ai/live/sessions/' + json.session_id, {
      method: 'DELETE', headers: { 'x-test-user': JSON.stringify(userA) },
    });
    expect((await requested.json()).cancel_requested).toBe(true);
    const client = connect(control, json.ticket);
    expect([401, 403]).toContain(await client.rejected);
    await waitFor(() => creator.state.releases.credential === 1);
    expect(creator.upstreams).toHaveLength(0);
    expect(control.upstreams).toHaveLength(0);
    expect(creator.state.events).toHaveLength(1);
  });

  it('releases an unused ticket immediately on owner cancellation before upgrade', async () => {
    const t = await boot();
    const { json } = await createSession(t);
    const cancel = user => fetch(t.base + '/v1/ai/live/sessions/' + json.session_id, {
      method: 'DELETE', headers: { 'x-test-user': JSON.stringify(user) },
    });
    expect((await cancel(userB)).status).toBe(404);
    expect(await (await cancel(userA)).json()).toEqual({ session_id: json.session_id, state: 'CANCELLED' });
    expect(await connect(t, json.ticket).rejected).toBe(401);
    expect((await cancel(userA)).status).toBe(200);
    expect(t.state.events).toHaveLength(1);
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });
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


it('negotiates an authenticated workflow-only Flow session through actual HTTP and WebSocket without native tool escalation', async () => {
  const t=await boot({override:()=>({profiles:LIVE_CAPABILITY_PROFILES})});
  const user={...userA,product:'flow'};
  const payload={operation:'flow_voice',model:'live_voice',tools:['flow_workflow']};
  // Typed route admission must reject mixed and cross-product capabilities
  // before reserving work or issuing a ticket.
  const rejected=await createSession(t,{user,payload:{...payload,tools:['flow_workflow','composio_search']}});
  expect(rejected.status).toBe(403);expect(rejected.json.code).toBe('CAPABILITY_DENIED');
  expect((await createSession(t,{user:{...user,product:'dictation'},payload})).status).toBe(403);
  expect((await createSession(t,{user:null,payload})).status).toBe(401);
  expect(t.state.sessions.size).toBe(0);expect(t.upstreams).toHaveLength(0);
  const {client,upstream}=await openSession(t,{user,payload});
  expect(client.has('ready')).toBe(true);
  const call={type:'tool_call',call_id:'wf-live',name:'flow_workflow',args:{}};
  const result={type:'tool_result',call_id:call.call_id,name:call.name,response:{status:'started'}};
  upstream.emit({...call,call_id:'fake-intent',args:{request:'unauthorized action'}});
  upstream.emit({...call,call_id:'native',name:'composio_search',args:{query:'fixture'}});
  upstream.emit(call);upstream.emit(call);
  await waitFor(()=>client.frames.some(f=>f.call_id===call.call_id));
  expect(client.frames.filter(f=>f.type==='tool_call')).toEqual([call]);
  client.send(result);client.send(result);
  await waitFor(()=>upstream.sent.some(f=>f.call_id===call.call_id));
  client.send({type:'close'});await client.closed;
  expect(upstream.sent.filter(f=>f.call_id===call.call_id)).toEqual([result]);
  expect(upstream.sent.find(f=>f.call_id==='fake-intent').response.error).toMatch(/Invalid/);
  expect(upstream.sent.find(f=>f.call_id==='native').response.error).toMatch(/not negotiated/);
  const old=await openSession(t,{user,payload:{...payload,tools:['composio_search']}});
  old.upstream.emit({type:'tool_call',call_id:'legacy-native',name:'composio_search',args:{query:'Gmail'}});
  await waitFor(()=>old.client.frames.some(f=>f.call_id==='legacy-native'));
  expect(old.client.frames.find(f=>f.call_id==='legacy-native')).toMatchObject({name:'composio_search'});
  old.client.send({type:'close'});await old.client.closed;
});

it('binds native live receipt identity only from freshly verified matching owner and discards nominated identity',async()=>{
 const accountId='111111111111111111111111',other='222222222222222222222222',captured=[];
 const t=await boot({override:(options)=>{const admit=options.durability.admit;return {validateUsageIdentity:async token=>({valid:true,verifiedAccountId:token==='verified'?accountId:other,accountId:token==='verified'?accountId:other,installationId:userA.installationId,product:userA.product,email:userA.email}),durability:{...options.durability,admit:input=>{captured.push(input.user);return admit(input);}}};}});
 const user={...userA,accountId,usageAccountId:other};
 const verified=await createSession(t,{user,headers:{authorization:'Bearer verified'}});expect(verified.status).toBe(201);expect(captured.at(-1).usageAccountId).toBe(accountId);
 const foreign=await createSession(t,{user,headers:{authorization:'Bearer foreign'}});expect(foreign.status).toBe(201);expect(captured.at(-1)).not.toHaveProperty('usageAccountId');
 const before=captured.length;const bad=await createSession(t,{user,payload:{...body,usageAccountId:other},headers:{authorization:'Bearer verified'}});expect(bad.status).toBe(400);expect(captured).toHaveLength(before);
});

it('isolates Android Live, accounts for shared quota, and relays only audio and status-only workflow over actual HTTP/WebSocket',async()=>{
  const accountId='a'.repeat(24), user={...userA,product:'flow_android',accountId,role:'owner'};
  const payload={operation:'android_voice',model:'live_voice',tools:['android_workflow']};
  const identity={valid:true,role:'owner',accountId,verifiedAccountId:accountId,email:user.email,installationId:user.installationId,product:user.product};
  const quota={mode:'enforce',requests:600,tokens:2000000};
  const t=await boot({override:()=>({
    profiles:LIVE_CAPABILITY_PROFILES,
    validateUsageIdentity:async token=>token==='verified'?identity:{valid:false},
    readSharedAccountQuota:async()=>quota,
    prepareLive:async ({profile})=>({credentialId,limits:profile.live.limits,reservation:{
      limits:profile.limits,units:{requests:1,tokens:profile.estimatedTokens,concurrent:1},
      quotaTtlSeconds:profile.quotaTtlSeconds,leaseTtlSeconds:profile.leaseTtlSeconds,
    }}),
  })});
  const create={user,payload,headers:{authorization:'Bearer verified'}};
  expect((await createSession(t,{...create,headers:{authorization:'Bearer mismatched'}})).status).toBe(403);
  expect((await createSession(t,{...create,payload:{...payload,tools:['flow_workflow']}})).status).toBe(403);
  expect((await createSession(t,{...create,user:{...user,product:'flow'}})).status).toBe(403);
  expect(t.deps.reserveGatewayQuota).not.toHaveBeenCalled();
  const {client,upstream}=await openSession(t,create);
  expect(t.deps.reserveGatewayQuota.mock.calls.at(-1)[0]).toMatchObject({
    product:'flow_android',limits:{requests:120,tokens:600000,concurrent:2},sharedAccountQuota:quota,
  });
  expect(client.frames.find(f=>f.type==='ready').features).not.toContain('attachments');
  client.ws.send(Buffer.alloc(320,1));
  await waitFor(()=>upstream.sent.some(f=>f.type==='audio'));
  client.send({type:'audio_end'});client.send({type:'audio_end'});
  await waitFor(()=>upstream.sent.some(f=>f.type==='audio_end'));
  upstream.emit({type:'voice_activity',phase:'end',offset_ms:250});
  upstream.emit({type:'transcript',role:'input',text:'Open Gmail',final:true,finished:true,start_ms:10,end_ms:250});
  const call={type:'tool_call',call_id:'android-fixture',name:'android_workflow',args:{}};
  upstream.emit({...call,call_id:'invalid-args',args:{request:'unverified'}});
  upstream.emit({...call,call_id:'desktop',name:'flow_workflow'});
  upstream.emit(call);upstream.emit(call);
  await waitFor(()=>client.frames.some(f=>f.call_id===call.call_id));
  expect(client.frames.filter(f=>f.type==='tool_call')).toEqual([call]);
  expect(client.frames.find(f=>f.type==='transcript')).toMatchObject({text:'Open Gmail',role:'input',finished:true,start_ms:10,end_ms:250});
  expect(client.frames.find(f=>f.type==='voice_activity')).toMatchObject({phase:'end',offset_ms:250});
  const result={type:'tool_result',call_id:call.call_id,name:call.name,response:{status:'requires_review'}};
  client.send(result);client.send(result);
  await waitFor(()=>upstream.sent.some(f=>f.call_id===call.call_id));
  client.send({type:'text',text:'bypass speech'});
  expect(await client.closed).toBe(4400);
  expect(upstream.sent.some(f=>f.type==='text')).toBe(false);
  expect(upstream.sent.filter(f=>f.type==='audio_end')).toHaveLength(1);
  expect(upstream.sent.filter(f=>f.call_id===call.call_id)).toEqual([result]);
  expect(upstream.sent.find(f=>f.call_id==='invalid-args').response.error).toMatch(/Invalid/);
  expect(upstream.sent.find(f=>f.call_id==='desktop').response.error).toMatch(/not negotiated/);
});

it('starts Android read-only preflight operations concurrently, waits for all before durable admission, and logs only timing metadata', async()=>{
  const accountId='a'.repeat(24), user={...userA,product:'flow_android',accountId,role:'user'};
  const payload={operation:'android_voice',model:'live_voice',tools:[]};
  const identity={valid:true,role:'user',accountId,verifiedAccountId:accountId,email:user.email,installationId:user.installationId,product:user.product};
  const gate=Promise.withResolvers(), entered=[], logs=[];
  const wait=async(name,value)=>{entered.push(name);await gate.promise;return value;};
  const quota={mode:'enforce',requests:600,tokens:2000000};
  const t=await boot({override:({prepareLive})=>({
    profiles:LIVE_CAPABILITY_PROFILES,
    validateUsageIdentity:async()=>wait('identity',identity),
    readSharedAccountQuota:async()=>wait('quota',quota),
    prepareLive:async input=>{await wait('prepare');return prepareLive(input);},
    log:(event,fields)=>logs.push({event,fields}),
  })});
  const pending=createSession(t,{user,payload,headers:{authorization:'Bearer fixture-private-token'}});
  try {
    await waitFor(()=>entered.length===3);
    expect([...entered].sort()).toEqual(['identity','prepare','quota']);
    expect(t.deps.reserveGatewayQuota).not.toHaveBeenCalled();
    gate.resolve();
    const response=await pending;
    expect(response.status).toBe(201);
    await waitFor(()=>logs.some(row=>row.event==='live_android_admission'));
    const admission=logs.find(row=>row.event==='live_android_admission').fields;
    expect(admission).toMatchObject({
      product:'flow_android',operation:'android_voice',statusCode:201,
      flagsMs:expect.any(Number),expiryMs:expect.any(Number),preflightMs:expect.any(Number),
      prepareMs:expect.any(Number),verifiedIdentityMs:expect.any(Number),sharedQuotaMs:expect.any(Number),
      durableAdmissionMs:expect.any(Number),ticketIssueMs:expect.any(Number),
      totalMs:expect.any(Number),httpElapsedMs:expect.any(Number),
    });
    expect(JSON.stringify(admission)).not.toContain('fixture-private-token');
    expect(admission).not.toHaveProperty('session_id');
  } finally {gate.resolve();}
});

it('relays a measured 75-frame Android PCM arrival burst through actual HTTP/WebSocket',async()=>{
  const start=Date.now();let clock=start;
  const accountId='a'.repeat(24),user={...userA,product:'flow_android',accountId,role:'user'};
  const identity={valid:true,role:'user',accountId,verifiedAccountId:accountId,email:user.email,installationId:user.installationId,product:user.product};
  const log=[];
  const t=await boot({override:()=>({
    now:()=>clock,profiles:LIVE_CAPABILITY_PROFILES,
    validateUsageIdentity:async()=>identity,readSharedAccountQuota:async()=>null,
    prepareLive:async({profile})=>({credentialId,limits:profile.live.limits,reservation:{
      limits:profile.limits,units:{requests:1,tokens:profile.estimatedTokens,concurrent:1},
      quotaTtlSeconds:profile.quotaTtlSeconds,leaseTtlSeconds:profile.leaseTtlSeconds,
    }}),
    log:(event,fields)=>log.push({event,fields}),
  })});
  const {client,created,upstream}=await openSession(t,{
    user,headers:{authorization:'Bearer fixture'},payload:{operation:'android_voice',model:'live_voice',tools:[]},
  });
  expect(created.limits).toMatchObject({max_frames_per_second:50,max_bytes_per_second:128*1024,max_audio_frame_bytes:32*1024});
  // 32ms / 1024-byte microphone frames, as observed on the physical phone.
  for(let i=1;i<=16;i++){
    clock=start+i*32;client.ws.send(pcm(1024));
    await waitFor(()=>upstream.sent.filter(f=>f.type==='audio').length===i);
  }
  clock=start+3000;
  for(let i=0;i<75;i++)client.ws.send(pcm(1024));
  await waitFor(()=>upstream.sent.filter(f=>f.type==='audio').length===91);
  for(let i=1;i<=20;i++){
    clock=start+3000+i*32;client.ws.send(pcm(1024));
    await waitFor(()=>upstream.sent.filter(f=>f.type==='audio').length===91+i);
  }
  client.send({type:'close'});
  expect(await client.closed).toBe(1000);
  await waitFor(()=>log.some(row=>row.event==='live_android_terminal'));
  expect(log.find(row=>row.event==='live_android_terminal').fields).toMatchObject({
    status:'SUCCEEDED',reason:'client_close',inputFrames:111,inputBytes:111*1024,maxArrivalWindowFrames:96,
  });
});
