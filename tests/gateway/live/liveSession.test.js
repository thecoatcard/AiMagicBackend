import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { createLiveDurability } from '../../../src/gateway/live/liveDurability.js';
import { LIVE_CLOSE, PLACEHOLDER_LIVE_LIMITS } from '../../../src/gateway/live/liveConstants.js';
import { runLiveSession } from '../../../src/gateway/live/liveSession.js';
import { createFakeLiveDeps, createFakeUpstreamLive, FakeSocket, PROVIDER_URL, SECRET } from '../../helpers/fakeLive.js';

const credentialId = 'dcb3fcb8-6dfa-4b5e-abe0-2c9b358dba9b';
const reservation = {
  limits: { requests: 10, tokens: 1000, concurrent: 2 }, units: { requests: 1, tokens: 1, concurrent: 1 },
  quotaTtlSeconds: 3600, leaseTtlSeconds: 3600,
};

async function waitFor(check, ms = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 3));
  }
  throw new Error('condition not met in time');
}

async function setup({ limits = {}, upstreamOptions = {}, storeOptions = {}, authExpiresIn = 3_600_000, depsOverride = {}, tools = ['report_question'], hello = true } = {}) {
  const stores = createFakeLiveDeps(storeOptions);
  const durability = createLiveDurability(stores.deps);
  const admitted = await durability.admit({
    user: { email: 'user@test.com', installationId: 'inst-1', product: 'web' },
    operation: 'live_transcribe', model: 'live', tools, idempotencyKey: 'k1',
    prepared: { reservation, credentialId, limits: PLACEHOLDER_LIVE_LIMITS },
  });
  const handle = { ...admitted.handle, limits: { ...PLACEHOLDER_LIVE_LIMITS, ...limits } };
  const socket = new FakeSocket();
  const upstream = createFakeUpstreamLive(upstreamOptions);
  const deps = {
    now: Date.now,
    checkAuthorization: async () => true,
    validateAccessToken: async () => ({ valid: false }),
    ...depsOverride,
  };
  const session = runLiveSession({ socket, handle, authExpiresAt: Date.now() + authExpiresIn, upstream, durability, deps });
  if (hello) {
    socket.receiveJson({ type: 'hello', session_id: handle.sessionId, installation_id: 'inst-1' });
    await waitFor(() => socket.frames().some(frame => frame.type === 'ready'));
  }
  return { ...stores, durability, handle, socket, upstream, session, hello: () => socket.receiveJson({ type: 'hello', session_id: handle.sessionId, installation_id: 'inst-1' }) };
}

const pcm = bytes => Buffer.alloc(bytes, 1);
const closing = socket => socket.frames().find(frame => frame.type === 'closing');

describe('live session', () => {
  it('relays a normal session and records one SUCCEEDED event with measured usage', async () => {
    const t = await setup();
    expect(t.socket.frames().find(frame => frame.type === 'ready')).toMatchObject({ session_id: t.handle.sessionId });
    t.socket.receiveBinary(pcm(3200));
    await waitFor(() => t.upstream.sent.length === 1);
    t.upstream.emit({ type: 'audio', data: Buffer.alloc(4800, 2) });
    t.upstream.emit({ type: 'transcript', role: 'output', text: 'hello', final: true });
    await waitFor(() => t.socket.sent.length >= 3);
    t.socket.receiveJson({ type: 'close' });
    const result = await t.session.done;
    expect(result).toMatchObject({ status: 'SUCCEEDED', reason: 'client_close' });
    expect(t.state.events).toHaveLength(1);
    expect(t.state.events[0].usage).toMatchObject({ source: 'estimated', audioInputBytes: 3200, audioOutputBytes: 4800 });
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });
    expect(t.upstream.close).toHaveBeenCalledTimes(1);
    expect(t.socket.closeCode).toBe(LIVE_CLOSE.NORMAL);
  });

  it('LIVE-17 warns once without terminating or dropping ordinary audio; an abnormal end remains failed', async () => {
    const t = await setup();
    t.upstream.emit({ type: 'provider_going_away', privateDetail: 'synthetic provider-only detail' });
    t.upstream.emit({ type: 'provider_going_away' });
    t.upstream.emit({ type: 'audio', data: Buffer.from([1, 2]) });
    await waitFor(() => t.socket.sent.length >= 3);
    expect(t.socket.frames().filter(frame => frame.type === 'warning')).toEqual([{ type: 'warning', code: 'PROVIDER_GOING_AWAY' }]);
    expect(t.upstream.close).not.toHaveBeenCalled();
    t.upstream.emit({ type: 'end', clean: false });
    expect(await t.session.done).toMatchObject({ status: 'FAILED', reason: 'upstream_failed' });
  });

  it('LIVE-18 refuses one excess allowed call upstream and preserves pending work', async () => {
    const t = await setup();
    const tool = call_id => ({ type: 'tool_call', call_id, name: 'report_question', args: {} });
    for (let i = 0; i < 64; i++) t.upstream.emit(tool('fixture-' + i));
    t.upstream.emit(tool('fixture-0')); // a provider duplicate is not a second client action
    t.upstream.emit(tool('fixture-excess'));
    t.upstream.emit(tool('fixture-excess'));
    await waitFor(() => t.socket.frames().filter(frame => frame.type === 'tool_call').length >= 64);
    expect(t.socket.frames().filter(frame => frame.type === 'tool_call')).toHaveLength(64);
    expect(t.socket.frames().filter(frame => frame.type === 'warning')).toEqual([{ type: 'warning', code: 'TOOL_BUSY' }]);
    expect(t.upstream.sent).toEqual([{
      type: 'tool_result', call_id: 'fixture-excess', name: 'report_question',
      response: { error: 'Live tool capacity is busy. This request was not run.' },
    }]);
    t.socket.receiveJson({ type: 'tool_result', call_id: 'fixture-0', name: 'report_question', response: { ok: true } });
    await waitFor(() => t.upstream.sent.some(frame => frame.call_id === 'fixture-0'));
    t.upstream.emit(tool('fixture-next'));
    await waitFor(() => t.socket.frames().some(frame => frame.call_id === 'fixture-next'));
    t.socket.receiveJson({ type: 'close' });
    expect(await t.session.done).toMatchObject({ status: 'SUCCEEDED' });
  });

  it('LIVE-18 bounds refusal work instead of accepting indefinite extra calls', async () => {
    const t = await setup();
    const tool = call_id => ({ type: 'tool_call', call_id, name: 'report_question', args: {} });
    for (let i = 0; i < 64; i++) t.upstream.emit(tool('fixture-' + i));
    for (let i = 0; i < 9; i++) t.upstream.emit(tool('fixture-excess-' + i));
    expect(await t.session.done).toMatchObject({ status: 'FAILED', reason: 'tool_capacity_exceeded' });
    expect(t.upstream.sent).toHaveLength(8);
    expect(new Set(t.upstream.sent.map(frame => frame.call_id)).size).toBe(8);
  });

  it('LIVE-18 does not retry an upstream refusal send that rejected', async () => {
    const t = await setup({ upstreamOptions: { failSend: true } });
    for (let i = 0; i < 65; i++) t.upstream.emit({ type: 'tool_call', call_id: 'fixture-' + i, name: 'report_question', args: {} });
    expect(await t.session.done).toMatchObject({ status: 'FAILED', reason: 'tool_refusal_send_failed' });
    expect(t.upstream.sendFrame).toHaveBeenCalledOnce();
  });

  it('finalizes only once when drain, close and socket loss race', async () => {
    const t = await setup();
    const first = t.session.drain();
    t.socket.receiveJson({ type: 'close' });
    t.socket.emit('close');
    await first;
    await t.session.done;
    expect(t.state.events).toHaveLength(1);
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });
    expect(t.deps.finishLiveSessionRecord).toHaveBeenCalledTimes(1);
  });

  it('recovers a post-event persistence failure through WebSocket close without replaying the provider', async () => {
    const t = await setup();
    let stored;
    t.deps.appendGatewayUsageEvent.mockImplementation(async event => {
      if (stored) return { status: isDeepStrictEqual(stored, event) ? 'replayed' : 'conflict' };
      stored = structuredClone(event);
      t.state.events.push(stored);
      return { status: 'created' };
    });
    t.deps.finishLiveSessionRecord.mockRejectedValueOnce(new Error('temporary write failure after usage save'));
    t.socket.receiveJson({ type: 'close' });
    await expect(t.session.done).resolves.toMatchObject({ status: 'SUCCEEDED', reason: 'client_close' });
    expect(t.state.events).toHaveLength(1);
    expect(t.deps.appendGatewayUsageEvent.mock.calls.map(([event]) => event)).toEqual([stored, stored]);
    expect(t.deps.finishProviderAttempt).toHaveBeenCalledOnce();
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });
    expect(t.upstream.connect).toHaveBeenCalledOnce();
    expect(t.upstream.close).toHaveBeenCalledOnce();
  });

  it('does not retry a confirmed live usage conflict', async () => {
    const t = await setup();
    t.deps.appendGatewayUsageEvent.mockResolvedValue({ status: 'conflict' });
    t.socket.receiveJson({ type: 'close' });
    await expect(t.session.done).resolves.toMatchObject({ status: 'UNRESOLVED', reason: 'finalize_failed' });
    expect(t.deps.appendGatewayUsageEvent).toHaveBeenCalledOnce();
    expect(t.state.releases).toEqual({ reservation: 0, credential: 0 });
    expect(t.upstream.close).toHaveBeenCalledOnce();
  });

  it('does not keep a live close waiting on a stalled additional persistence attempt', async () => {
    const t = await setup();
    t.deps.finishLiveSessionRecord.mockRejectedValueOnce(new Error('temporary write failure'))
      .mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      t.socket.receiveJson({ type: 'close' });
      await vi.advanceTimersByTimeAsync(1000);
      await expect(t.session.done).resolves.toMatchObject({ status: 'UNRESOLVED', reason: 'finalize_failed' });
      expect(t.deps.finishLiveSessionRecord).toHaveBeenCalledTimes(2);
      expect(t.upstream.close).toHaveBeenCalledOnce();
      expect(t.state.releases).toEqual({ reservation: 0, credential: 0 });
    } finally { vi.useRealTimers(); }
  });

  it('requires hello first and rejects a wrong installation', async () => {
    const a = await setup({ hello: false });
    a.socket.receiveBinary(pcm(64));
    expect((await a.session.done).status).toBe('CANCELLED');
    expect(a.socket.closeCode).toBe(LIVE_CLOSE.INVALID_FRAME);
    expect(a.upstream.connect).not.toHaveBeenCalled();

    const b = await setup({ hello: false });
    b.socket.receiveJson({ type: 'hello', session_id: b.handle.sessionId, installation_id: 'other-install' });
    await b.session.done;
    expect(b.socket.closeCode).toBe(LIVE_CLOSE.FORBIDDEN);
    expect(b.upstream.connect).not.toHaveBeenCalled();
    expect(b.state.events[0].status).toBe('CANCELLED');
  });

  it('closes on invalid, out-of-order, odd-sized and oversized frames', async () => {
    const cases = [
      [t => t.socket.emit('message', Buffer.from('{"type":"nope"}'), false), LIVE_CLOSE.INVALID_FRAME],
      [t => t.socket.receiveJson({ type: 'hello', session_id: 'x', installation_id: 'y' }), LIVE_CLOSE.INVALID_FRAME],
      [t => t.socket.receiveBinary(pcm(3)), LIVE_CLOSE.INVALID_FRAME],
      [t => t.socket.receiveBinary(pcm(PLACEHOLDER_LIVE_LIMITS.maxAudioFrameBytes + 2)), LIVE_CLOSE.TOO_BIG],
      [t => t.socket.receiveJson({ type: 'text', text: 'a'.repeat(PLACEHOLDER_LIVE_LIMITS.maxMessageBytes + 1) }), LIVE_CLOSE.TOO_BIG],
    ];
    for (const [act, code] of cases) {
      const t = await setup();
      act(t);
      expect((await t.session.done).status).toBe('CANCELLED');
      expect(t.socket.closeCode).toBe(code);
    }
  });

  it('rate limits frames', async () => {
    const t = await setup({ limits: { maxFramesPerSecond: 5 } });
    for (let i = 0; i < 10; i++) t.socket.receiveJson({ type: 'ping' });
    await t.session.done;
    expect(t.socket.closeCode).toBe(LIVE_CLOSE.RATE_LIMITED);
  });

  it('enforces the total input budget', async () => {
    const t = await setup({ limits: { maxInputBytesTotal: 100 } });
    t.socket.receiveBinary(pcm(64));
    t.socket.receiveBinary(pcm(64));
    const result = await t.session.done;
    expect(t.socket.closeCode).toBe(LIVE_CLOSE.SESSION_LIMIT);
    expect(result.status).toBe('CANCELLED');
    expect(t.state.events[0].usage.audio_input_bytes ?? t.state.events[0].usage.audioInputBytes).toBe(64);
  });

  it('closes a slow consumer whose socket buffer stays full', async () => {
    const t = await setup({ limits: { highWaterBytes: 100, slowConsumerMs: 40 } });
    t.socket.bufferedAmount = 10_000;
    t.upstream.emit({ type: 'transcript', role: 'output', text: 'a', final: false });
    t.upstream.emit({ type: 'transcript', role: 'output', text: 'b', final: false });
    const result = await t.session.done;
    expect(t.socket.closeCode).toBe(LIVE_CLOSE.SLOW_CONSUMER);
    expect(result).toMatchObject({ status: 'CANCELLED', reason: 'slow_consumer' });
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });
  });

  it('bounds queued memory and closes when the queue overflows', async () => {
    const t = await setup({ limits: { maxQueueFrames: 3, highWaterBytes: 100, slowConsumerMs: 5000 } });
    t.socket.bufferedAmount = 10_000;
    for (let i = 0; i < 20; i++) t.upstream.emit({ type: 'transcript', role: 'output', text: String(i), final: false });
    await t.session.done;
    expect(t.socket.closeCode).toBe(LIVE_CLOSE.SLOW_CONSUMER);
    expect(t.socket.sent.length).toBeLessThan(5);
  });

  it('drains with a going-away close and a CANCELLED terminal event', async () => {
    const t = await setup();
    await t.session.drain();
    expect(closing(t.socket)).toMatchObject({ code: 'DRAINING', close_code: LIVE_CLOSE.GOING_AWAY });
    expect(t.socket.closeCode).toBe(LIVE_CLOSE.GOING_AWAY);
    expect(t.state.events[0].status).toBe('CANCELLED');
    expect([...t.state.sessions.values()][0]).toMatchObject({ state: 'CANCELLED', reason: 'drained' });
  });

  it('terminates when the installation is revoked, and fails closed if checks keep failing', async () => {
    const revoked = await setup({ limits: { revocationCheckMs: 20 }, depsOverride: { checkAuthorization: async () => false } });
    await revoked.session.done;
    expect(revoked.socket.closeCode).toBe(LIVE_CLOSE.REVOKED);
    expect(revoked.state.events[0].status).toBe('CANCELLED');

    const broken = await setup({ limits: { revocationCheckMs: 20 }, depsOverride: { checkAuthorization: async () => { throw new Error('mongo'); } } });
    await broken.session.done;
    expect(broken.socket.closeCode).toBe(LIVE_CLOSE.UNAVAILABLE);
  });

  it('warns before expiry, closes after the grace, and accepts a reauthorization', async () => {
    const expired = await setup({ authExpiresIn: 150, limits: { reauthWarnMs: 100, reauthGraceMs: 60 } });
    await expired.session.done;
    expect(expired.socket.frames().some(frame => frame.type === 'auth_expiring')).toBe(true);
    expect(expired.socket.closeCode).toBe(LIVE_CLOSE.TOKEN_EXPIRED);
    expect(expired.state.events[0].status).toBe('CANCELLED');

    let newExpiry;
    const extended = await setup({
      authExpiresIn: 150, limits: { reauthWarnMs: 100, reauthGraceMs: 60 },
      depsOverride: { validateAccessToken: async () => ({ valid: true, email: 'user@test.com', installationId: 'inst-1', product: 'web', expiresAt: newExpiry }) },
    });
    newExpiry = Date.now() + 3_600_000;
    extended.socket.receiveJson({ type: 'reauth', access_token: 'fresh-token' });
    await waitFor(() => extended.socket.frames().some(frame => frame.type === 'auth_extended'));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(extended.socket.closeCode).toBeNull();
    extended.socket.receiveJson({ type: 'close' });
    await extended.session.done;
  });

  it('refuses a reauthorization token for another installation', async () => {
    const t = await setup({ depsOverride: { validateAccessToken: async () => ({ valid: true, email: 'user@test.com', installationId: 'other', product: 'web', expiresAt: Date.now() + 9e6 }) } });
    t.socket.receiveJson({ type: 'reauth', access_token: 'x' });
    await t.session.done;
    expect(t.socket.closeCode).toBe(LIVE_CLOSE.FORBIDDEN);
  });

  it.each([
    { type: 'transcript', role: 'output', text: 'Synthetic reply', final: true },
    { type: 'text', text: 'Synthetic reply' },
    { type: 'audio', data: pcm(16) },
  ])('refreshes conversational idle for valid provider $type and then closes on silence', async (frame) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let time = Date.now();
      const t = await setup({ limits: { idleTimeoutMs: 60 }, depsOverride: { now: () => time } });
      time += 45;
      t.upstream.emit(frame);
      await waitFor(() => t.socket.sent.length === 2);
      time += 15;
      await vi.advanceTimersByTimeAsync(60);
      expect(t.socket.closeCode).toBeNull();
      time += 45;
      await vi.advanceTimersByTimeAsync(60);
      expect(await t.session.done).toMatchObject({ status: 'CANCELLED', reason: 'idle_timeout' });
    } finally { vi.useRealTimers(); }
  });

  it('answers live keepalives but they do not refresh conversational idle', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let time = Date.now();
      const t = await setup({ limits: { idleTimeoutMs: 60 }, depsOverride: { now: () => time } });
      time += 45;
      t.socket.receiveJson({ type: 'ping', id: 'heartbeat' });
      await waitFor(() => t.socket.frames().some(frame => frame.type === 'pong'));
      t.upstream.emit({ type: 'transcript', role: 'input', text: '', final: true, finished: true });
      t.upstream.emit({ type: 'usage', counters: { outputTokens: 0 } });
      time += 15;
      await vi.advanceTimersByTimeAsync(60);
      expect(await t.session.done).toMatchObject({ reason: 'idle_timeout' });
    } finally { vi.useRealTimers(); }
  });

  it('a pending provider send does not refresh conversational idle', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let finishSend;
    try {
      let time = Date.now();
      const t = await setup({
        limits: { idleTimeoutMs: 60 },
        depsOverride: { now: () => time },
        upstreamOptions: { onSend: () => new Promise(resolve => { finishSend = resolve; }) },
      });
      time += 45;
      t.socket.receiveJson({ type: 'text', text: 'Synthetic request' });
      await waitFor(() => Boolean(finishSend));
      time += 15;
      await vi.advanceTimersByTimeAsync(60);
      expect(await t.session.done).toMatchObject({ reason: 'idle_timeout' });
    } finally { finishSend?.(); vi.useRealTimers(); }
  });

  it('keeps the absolute live cap during ongoing provider output', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let time = Date.now();
      const t = await setup({ limits: { idleTimeoutMs: 60, maxSessionMs: 100 }, depsOverride: { now: () => time } });
      time += 45;
      t.upstream.emit({ type: 'text', text: 'Synthetic first reply' });
      time += 45;
      t.upstream.emit({ type: 'audio', data: pcm(16) });
      await vi.advanceTimersByTimeAsync(60);
      expect(t.socket.closeCode).toBeNull();
      time += 10;
      await vi.advanceTimersByTimeAsync(60);
      expect(await t.session.done).toMatchObject({ reason: 'max_duration' });
    } finally { vi.useRealTimers(); }
  });

  it('times out an idle session and a missing hello', async () => {
    const idle = await setup({ limits: { idleTimeoutMs: 60 } });
    await idle.session.done;
    expect(idle.socket.closeCode).toBe(LIVE_CLOSE.IDLE_TIMEOUT);
    const noHello = await setup({ hello: false, limits: { helloTimeoutMs: 40 } });
    await noHello.session.done;
    expect(noHello.socket.closeCode).toBe(LIVE_CLOSE.IDLE_TIMEOUT);
    expect(noHello.upstream.connect).not.toHaveBeenCalled();
  });

  it('ends a session whose peer stops answering heartbeats', async () => {
    const t = await setup({ limits: { heartbeatMs: 20 } });
    const result = await t.session.done;
    expect(result.reason).toBe('heartbeat_lost');
    expect(t.state.events[0].status).toBe('CANCELLED');
  });

  it('ends at the maximum session duration as a normal completion', async () => {
    const t = await setup({ limits: { maxSessionMs: 80, idleTimeoutMs: 5000 } });
    const result = await t.session.done;
    expect(result).toMatchObject({ status: 'SUCCEEDED', reason: 'max_duration' });
    expect(t.socket.closeCode).toBe(LIVE_CLOSE.SESSION_LIMIT);
  });

  it('records a cancelled session when the client drops, and stops the upstream', async () => {
    const t = await setup();
    t.socket.receiveBinary(pcm(64));
    await waitFor(() => t.upstream.sent.length === 1);
    t.socket.readyState = 3;
    t.socket.emit('close', 1006);
    const result = await t.session.done;
    expect(result).toMatchObject({ status: 'CANCELLED', reason: 'client_disconnected' });
    expect(t.upstream.close).toHaveBeenCalledTimes(1);
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });
  });

  it('cancels cleanly when the client drops during upstream connect', async () => {
    const t = await setup({ hello: false, upstreamOptions: { connectDelayMs: 10_000 } });
    t.hello();
    await waitFor(() => t.upstream.connect.mock.calls.length === 1);
    t.socket.readyState = 3;
    t.socket.emit('close', 1006);
    const result = await t.session.done;
    expect(t.upstream.abort).toHaveBeenCalled();
    expect(result.status).toBe('CANCELLED');
  });

  it('maps upstream failures to FAILED without leaking provider text', async () => {
    const connect = await setup({ hello: false, upstreamOptions: { failConnect: true } });
    connect.hello();
    const connectResult = await connect.session.done;
    expect(connectResult).toMatchObject({ status: 'FAILED', reason: 'upstream_connect_failed' });
    expect(connect.socket.closeCode).toBe(LIVE_CLOSE.UPSTREAM_FAILED);
    expect(connect.state.events[0].status).toBe('FAILED');

    const mid = await setup();
    mid.upstream.emit({ type: 'end', clean: false, error: `${SECRET} ${PROVIDER_URL}` });
    expect((await mid.session.done).status).toBe('FAILED');

    const send = await setup({ upstreamOptions: { failSend: true } });
    send.socket.receiveBinary(pcm(64));
    expect((await send.session.done).status).toBe('FAILED');

    for (const t of [connect, mid, send]) {
      const wire = JSON.stringify(t.socket.sent.map(item => (item.binary ? '' : item.data)));
      expect(wire).not.toContain(SECRET);
      expect(wire).not.toContain('googleapis');
    }
  });

  it('treats a clean provider end as SUCCEEDED', async () => {
    const t = await setup();
    t.upstream.emit({ type: 'end', clean: true });
    expect(await t.session.done).toMatchObject({ status: 'SUCCEEDED', reason: 'upstream_closed' });
  });

  it('drains every transcript and terminal event even on an immediate provider close', async () => {
    const t = await setup();
    const send = t.socket.send.bind(t.socket);
    t.socket.send = (data, options, cb) => send(data, options, () => setImmediate(cb));
    for (const text of ['hello', ' world']) t.upstream.emit({ type: 'transcript', role: 'input', text, final: true });
    t.upstream.emit({ type: 'turn_complete' });
    t.upstream.emit({ type: 'end', clean: true });
    t.upstream.emit({ type: 'transcript', role: 'input', text: 'stale', final: true });
    expect(await t.session.done).toMatchObject({ status: 'SUCCEEDED' });
    expect(t.socket.frames().map(f => f.text ?? f.type)).toEqual(['ready', 'hello', ' world', 'turn_complete']);
    expect(t.state.events).toHaveLength(1);
  });

  it('aborts a stalled setup before the first heartbeat and releases its admission once', async () => {
    const t = await setup({ hello: false, limits: { maxSessionMs: 60 }, upstreamOptions: { connectDelayMs: 10000 } });
    t.hello();
    expect(await t.session.done).toMatchObject({ status: 'FAILED', reason: 'upstream_connect_timeout' });
    expect(t.upstream.connect.mock.calls[0][0].signal.aborted).toBe(true);
    expect(t.socket.closeCode).toBe(LIVE_CLOSE.UPSTREAM_FAILED);
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });
  });

  it('bounds a provider send stall without replaying queued audio or audio_end', async () => {
    const t = await setup({ limits: { slowConsumerMs: 35 }, upstreamOptions: { onSend: () => new Promise(() => {}) } });
    t.socket.receiveBinary(pcm(1600));
    t.socket.receiveBinary(pcm(1600));
    t.socket.receiveJson({ type: 'audio_end' });
    expect(await t.session.done).toMatchObject({ status: 'FAILED', reason: 'upstream_send_timeout' });
    expect(t.upstream.sent.map(f => f.type)).toEqual(['audio']);
    expect(t.state.events).toHaveLength(1);
    expect(t.state.releases).toEqual({ reservation: 1, credential: 1 });
  });

  it('detects a stalled downstream write even if bufferedAmount is zero', async () => {
    const t = await setup({ limits: { slowConsumerMs: 35 } });
    const send = t.socket.send.bind(t.socket);
    t.socket.send = (data, options, cb) => {
      if (JSON.parse(data).type === 'closing') send(data, options, cb);
    };
    t.upstream.emit({ type: 'transcript', role: 'input', text: 'late', final: true });
    expect(await t.session.done).toMatchObject({ status: 'CANCELLED', reason: 'slow_consumer' });
    expect(t.socket.closeCode).toBe(LIVE_CLOSE.SLOW_CONSUMER);
    expect(t.state.events).toHaveLength(1);
  });

  it('records UNRESOLVED and keeps leases when the upstream cannot be confirmed stopped', async () => {
    const t = await setup({ limits: { upstreamCloseTimeoutMs: 40 }, upstreamOptions: { hangClose: true } });
    t.socket.receiveJson({ type: 'close' });
    const result = await t.session.done;
    expect(result.status).toBe('UNRESOLVED');
    expect(t.state.events[0].status).toBe('UNRESOLVED');
    expect(t.upstream.abort).toHaveBeenCalled();
    expect(t.state.releases).toEqual({ reservation: 0, credential: 0 });
  });

  it('writes checkpoints and tells the client, and stops if accounting keeps failing', async () => {
    const t = await setup({ limits: { checkpointIntervalMs: 25 } });
    t.socket.receiveBinary(pcm(640));
    await waitFor(() => t.socket.frames().some(frame => frame.type === 'usage_checkpoint'));
    const frame = t.socket.frames().find(item => item.type === 'usage_checkpoint');
    expect(frame.usage).toMatchObject({ source: 'estimated', audio_source: 'estimated', audio_input_bytes: 640 });
    expect(t.state.checkpoints[0]).toMatchObject({ sequence: 1 });
    t.socket.receiveJson({ type: 'close' });
    await t.session.done;

    const failing = await setup({ limits: { checkpointIntervalMs: 20 }, storeOptions: { failCheckpoint: true } });
    failing.socket.receiveBinary(pcm(640));
    const result = await failing.session.done;
    expect(result.reason).toBe('accounting_unavailable');
    expect(failing.socket.closeCode).toBe(LIVE_CLOSE.UNAVAILABLE);
  });

  it('keeps provider tokens observed and marks relay PCM estimated on mixed checkpoints', async () => {
    const t = await setup({ limits: { checkpointIntervalMs: 25 } });
    t.socket.receiveBinary(pcm(640));
    t.upstream.emit({ type: 'usage', counters: { inputTokens: 0, totalTokens: 7 } });
    const observedFrame = () => t.socket.frames().find(frame => frame.type === 'usage_checkpoint' && frame.usage.source === 'observed');
    await waitFor(() => observedFrame());
    expect(observedFrame().usage).toMatchObject({
      source: 'observed', input_tokens: 0, total_tokens: 7, audio_source: 'estimated',
      audio_input_bytes: 640, audio_output_bytes: 0,
    });
    expect(observedFrame().usage).not.toHaveProperty('output_tokens');
    t.socket.receiveJson({ type: 'close' });
    await t.session.done;
  });

  it('reports observed usage when the provider supplies counters', async () => {
    const t = await setup();
    t.upstream.emit({ type: 'usage', counters: { inputTokens: 10, outputTokens: 20 } });
    t.socket.receiveJson({ type: 'close' });
    await t.session.done;
    expect(t.state.events[0].usage).toMatchObject({ source: 'observed', inputTokens: 10, outputTokens: 20 });
  });

  it('ignores a racing cancelled Maya result and still completes the next call', async () => {
    const t = await setup({ tools: ['maya_chat'] });
    const call = id => ({ type: 'tool_call', call_id: id, name: 'maya_chat', args: { request: 'lookup' } });
    const result = id => ({ type: 'tool_result', call_id: id, name: 'maya_chat', response: { result: 'Z41' } });
    t.upstream.emit(call('first'));
    t.upstream.emit({ type: 'tool_cancel', call_ids: ['first'] });
    t.upstream.emit(call('first'));
    t.upstream.emit(call('second'));
    await waitFor(() => t.socket.frames().some(f => f.call_id === 'second'));
    expect(t.socket.frames().filter(f => f.type === 'tool_call')).toEqual([call('first'), call('second')]);
    t.socket.receiveJson(result('first'));
    t.socket.receiveJson(result('second'));
    await waitFor(() => t.upstream.sent.length > 0);
    expect(t.upstream.sent).toEqual([result('second')]);
    t.socket.receiveJson({ type: 'close' });
    expect(await t.session.done).toMatchObject({ status: 'SUCCEEDED' });
  });

  it('relays tool calls only for allowlisted tools and ties results to open calls', async () => {
    const t = await setup();
    t.upstream.emit({ type: 'tool_call', call_id: 'c1', name: 'report_question', args: { q: 'x' } });
    t.upstream.emit({ type: 'tool_call', call_id: 'c2', name: 'delete_everything', args: {} });
    await waitFor(() => t.socket.frames().some(frame => frame.type === 'warning'));
    const frames = t.socket.frames();
    expect(frames.find(frame => frame.type === 'tool_call')).toMatchObject({ call_id: 'c1' });
    expect(frames.some(frame => frame.name === 'delete_everything')).toBe(false);
    expect(frames.find(frame => frame.type === 'warning').code).toBe('TOOL_NOT_ALLOWED');
    t.socket.receiveJson({ type: 'tool_result', call_id: 'c1', name: 'report_question', response: { ok: true } });
    await waitFor(() => t.upstream.sent.some(frame => frame.type === 'tool_result'));

    const unknown = await setup();
    unknown.socket.receiveJson({ type: 'tool_result', call_id: 'never-issued', name: 'report_question', response: {} });
    await unknown.session.done;
    expect(unknown.socket.closeCode).toBe(LIVE_CLOSE.INVALID_FRAME);
  });

  it('forwards video, text and audio_end to the upstream in order', async () => {
    const t = await setup();
    t.socket.receiveBinary(pcm(64));
    t.socket.receiveJson({ type: 'video', mime: 'image/jpeg', data: 'QUJD' });
    t.socket.receiveJson({ type: 'text', text: 'hi' });
    t.socket.receiveJson({ type: 'audio_end' });
    await waitFor(() => t.upstream.sent.length === 4);
    expect(t.upstream.sent.map(frame => frame.type)).toEqual(['audio', 'video', 'text', 'audio_end']);
  });

  describe('transcript cleanup', () => {
    const cleanupDeps = run => ({ cleanup: { supports: () => true, run } });
    const say = (t, text) => t.upstream.emit({ type: 'transcript', role: 'input', text, final: true });

    it('announces cleanup ahead of turn_complete when the last final preceded audio_end', async () => {
      const run = vi.fn(async () => ({ text: 'Done.' }));
      const t = await setup({ depsOverride: cleanupDeps(run) });
      say(t, 'done');
      t.socket.receiveJson({ type: 'audio_end', cleanup: { system: 'Fix.' } });
      await waitFor(() => t.upstream.sent.length > 0);
      t.upstream.emit({ type: 'turn_complete' });
      await waitFor(() => t.socket.frames().some(f => f.type === 'cleaned'));
      expect(t.socket.frames().map(f => f.type)).toEqual(['ready', 'transcript', 'cleanup_started', 'turn_complete', 'cleaned']);
      await t.session.cancel();
    });

    it('avoids cleaning an unfinished interim and waits for the late final', async () => {
      const run = vi.fn(async ({ transcript }) => ({ text: transcript }));
      const t = await setup({ depsOverride: cleanupDeps(run) });
      say(t, 'one');
      t.upstream.emit({ type: 'transcript', role: 'input', text: ' tw', final: false });
      t.socket.receiveJson({ type: 'audio_end', cleanup: { system: 'Fix.' } });
      await waitFor(() => t.upstream.sent.length > 0);
      t.upstream.emit({ type: 'turn_complete' });
      await new Promise(resolve => setTimeout(resolve, 450));
      expect(run).not.toHaveBeenCalled();
      t.upstream.emit({ type: 'transcript', role: 'input', text: ' two', final: true, finished: true });
      await waitFor(() => t.socket.frames().some(f => f.type === 'cleaned'));
      expect(t.socket.frames().slice(-3)).toMatchObject([
        { type: 'cleanup_started' }, { type: 'transcript', finished: true }, { type: 'cleaned', source: 'one two', text: 'one two' },
      ]);
      await t.session.cancel();
    });

    it.each(['disconnect', 'late final', 'deadline'])('aborts outstanding cleanup on %s and ignores stale results', async trigger => {
      let release;
      const run = vi.fn(() => new Promise(resolve => { release = resolve; }));
      const t = await setup({ depsOverride: cleanupDeps(run) });
      t.socket.receiveJson({ type: 'audio_end', cleanup: { system: 'Fix.' } });
      await waitFor(() => t.upstream.sent.length > 0);
      vi.useFakeTimers();
      try {
        say(t, 'one');
        t.upstream.emit({ type: 'turn_complete' });
        await vi.advanceTimersByTimeAsync(0);
        const { signal } = run.mock.calls[0][0];
        expect(signal.aborted).toBe(false);
        if (trigger === 'disconnect') {
          t.socket.readyState = 3;
          t.socket.emit('close', 1006);
        } else if (trigger === 'late final') say(t, ' two');
        else await vi.advanceTimersByTimeAsync(8001);
        expect(signal.aborted).toBe(true);
        release({ text: 'stale' });
        await vi.advanceTimersByTimeAsync(1);
        const cleaned = t.socket.frames().filter(f => f.type === 'cleaned');
        expect(cleaned).toEqual(trigger === 'disconnect' ? [] : [{ type: 'cleaned', source: 'one', text: null }]);
        await t.session.cancel();
        expect(t.state.events).toHaveLength(1);
      } finally { vi.useRealTimers(); }
    });

    it('cleans the final transcript at turn complete and sends it as one cleaned frame', async () => {
      const run = vi.fn(async ({ transcript }) => ({ text: `Clean: ${transcript}`, usage: { source: 'observed', input_tokens: 12, output_tokens: 5 } }));
      const t = await setup({ depsOverride: cleanupDeps(run) });
      expect(t.socket.frames().find(frame => frame.type === 'ready').features).toEqual(['cleanup']);
      say(t, 'um hello there');
      t.socket.receiveJson({ type: 'audio_end', cleanup: { system: 'Fix it.' } });
      say(t, ' world');
      t.upstream.emit({ type: 'turn_complete' });
      await waitFor(() => t.socket.frames().some(frame => frame.type === 'cleaned'));
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0][0]).toMatchObject({ system: 'Fix it.', transcript: 'um hello there world' });
      expect(t.socket.frames().filter(frame => frame.type === 'cleanup_started')).toHaveLength(1);
      expect(t.socket.frames().find(frame => frame.type === 'cleaned')).toEqual({ type: 'cleaned', source: 'um hello there world', text: 'Clean: um hello there world', usage: { input_tokens: 12, output_tokens: 5 } });
    });

    it('starts after a quiet period when the provider sends no turn complete', async () => {
      const run = vi.fn(async () => ({ text: 'Hello.', usage: null }));
      const t = await setup({ depsOverride: cleanupDeps(run) });
      t.socket.receiveJson({ type: 'audio_end', cleanup: { system: 'Fix it.' } });
      say(t, 'hello');
      await waitFor(() => t.socket.frames().some(frame => frame.type === 'cleaned'), 2500);
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('tells the client to clean it itself when the cleanup fails', async () => {
      const t = await setup({ depsOverride: cleanupDeps(async () => { throw new Error('provider down'); }) });
      say(t, 'hello');
      t.socket.receiveJson({ type: 'audio_end', cleanup: { system: 'Fix it.' } });
      t.upstream.emit({ type: 'turn_complete' });
      await waitFor(() => t.socket.frames().some(frame => frame.type === 'cleaned'));
      expect(t.socket.frames().find(frame => frame.type === 'cleaned')).toEqual({ type: 'cleaned', source: 'hello', text: null });
    });

    it('does nothing without a cleanup request or when the operation does not support it', async () => {
      const run = vi.fn(async () => ({ text: 'x', usage: null }));
      const plain = await setup({ depsOverride: cleanupDeps(run) });
      say(plain, 'hello');
      plain.socket.receiveJson({ type: 'audio_end' });
      plain.upstream.emit({ type: 'turn_complete' });
      await new Promise(resolve => setTimeout(resolve, 50));
      const unsupported = await setup({ depsOverride: { cleanup: { supports: () => false, run } } });
      expect(unsupported.socket.frames().find(frame => frame.type === 'ready').features).toEqual([]);
      say(unsupported, 'hello');
      unsupported.socket.receiveJson({ type: 'audio_end', cleanup: { system: 'Fix it.' } });
      unsupported.upstream.emit({ type: 'turn_complete' });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(run).not.toHaveBeenCalled();
    });
  });

  it('drops unknown upstream frames instead of forwarding them', async () => {
    const t = await setup();
    t.upstream.emit({ type: 'serverContent', raw: { apiKey: SECRET } });
    t.upstream.emit('raw');
    t.socket.receiveJson({ type: 'close' });
    await t.session.done;
    expect(JSON.stringify(t.socket.sent.map(item => item.data))).not.toContain(SECRET);
  });
});
