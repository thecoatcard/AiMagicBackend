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

async function setup({ limits = {}, upstreamOptions = {}, storeOptions = {}, authExpiresIn = 3_600_000, depsOverride = {}, tools = ['report_question'], hello = true, product = 'web', operation = 'live_transcribe', log=()=>{} } = {}) {
  const stores = createFakeLiveDeps(storeOptions);
  const durability = createLiveDurability(stores.deps);
  const admitted = await durability.admit({
    user: { email: 'user@test.com', installationId: 'inst-1', product },
    operation, model: 'live', tools, idempotencyKey: 'k1',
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
  const session = runLiveSession({ socket, handle, authExpiresAt: Date.now() + authExpiresIn, upstream, durability, deps, log });
  if (hello) {
    socket.receiveJson({ type: 'hello', session_id: handle.sessionId, installation_id: 'inst-1' });
    await waitFor(() => socket.frames().some(frame => frame.type === 'ready'));
  }
  return { ...stores, durability, handle, socket, upstream, session, hello: () => socket.receiveJson({ type: 'hello', session_id: handle.sessionId, installation_id: 'inst-1' }) };
}

const pcm = bytes => Buffer.alloc(bytes, 1);
const closing = socket => socket.frames().find(frame => frame.type === 'closing');

describe('live session', () => {
  it('separates the wait for hello from provider setup in ready timing', async () => {
    let clock = Date.now();
    const log = vi.fn();
    const t = await setup({ log, hello: false, depsOverride: { now: () => clock } });
    clock += 70;
    const connect = t.upstream.connect.getMockImplementation();
    t.upstream.connect.mockImplementationOnce(options => {
      clock += 30;
      return connect(options);
    });
    t.hello();
    await waitFor(() => t.socket.frames().some(frame => frame.type === 'ready'));
    expect(log.mock.calls).toEqual([['live_ready', { session_id: t.handle.sessionId, readyMs: 100, connectMs: 30 }]]);
    await t.session.drain();
  });

  it('counts confirmed long PCM dictation cutoffs without changing the socket result', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let clock = Date.now();
      const dictationLimitShadow = { observe: vi.fn() };
      const t = await setup({ product: 'flow', operation: 'flow_live', depsOverride: { now: () => clock, dictationLimitShadow },
        limits: { maxSessionMs: 100, idleTimeoutMs: 15000, maxBytesPerSecond: 1_000_000,
          maxAudioFrameBytes: 500000, maxMessageBytes: 500000, maxInputBytesTotal: 500000 } });
      t.socket.receiveBinary(pcm(480000));
      await waitFor(() => t.upstream.sent.length === 1);
      clock += 110;
      await vi.advanceTimersByTimeAsync(60);
      expect(await t.session.done).toMatchObject({ status: 'SUCCEEDED', reason: 'max_duration' });
      expect(dictationLimitShadow.observe).toHaveBeenCalledExactlyOnceWith({ product: 'flow', bucket: 'long', limit: true });
    } finally { vi.useRealTimers(); }
  });

  it('observes Coatcard setup success and failure but not cancellation or another product', async () => {
    const stageShadow = { observe: vi.fn() };
    const ok = await setup({ product: 'coatcard', depsOverride: { stageShadow } });
    await ok.session.cancel();
    const bad = await setup({ product: 'coatcard', hello: false, upstreamOptions: { failConnect: true }, depsOverride: { stageShadow } });
    bad.hello();
    expect(await bad.session.done).toMatchObject({ reason: 'upstream_connect_failed' });
    const cancelled = await setup({ product: 'coatcard', hello: false, upstreamOptions: { connectDelayMs: 1000 }, depsOverride: { stageShadow } });
    cancelled.hello();
    await waitFor(() => cancelled.upstream.connect.mock.calls.length === 1);
    await cancelled.session.cancel();
    const unrelated = await setup({ depsOverride: { stageShadow } });
    await unrelated.session.cancel();
    expect(stageShadow.observe.mock.calls).toEqual([['setup_ok'], ['setup_failed']]);
  });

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

  it('finishes draining with an unconfirmed receipt if the first accounting write is still pending', async () => {
    const t = await setup({ product: 'flow', operation: 'flow_live' });
    t.deps.appendGatewayUsageEvent.mockReturnValueOnce(new Promise(() => {}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const draining = t.session.drain();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(draining).resolves.toMatchObject({ status: 'UNRESOLVED', reason: 'finalize_timeout' });
      expect(t.socket.frames().some(frame => frame.type === 'released')).toBe(false);
      expect(t.deps.appendGatewayUsageEvent).toHaveBeenCalledOnce();
      expect(t.state.releases).toEqual({ reservation: 0, credential: 0 });
    } finally { vi.useRealTimers(); }
  });

  it('delivers ready before valid setup-adjacent provider text and audio', async () => {
    const t = await setup({ hello: false });
    const opening = Promise.withResolvers();
    t.upstream.connect.mockReturnValueOnce(opening.promise);
    try {
      t.hello();
      await waitFor(() => t.upstream.connect.mock.calls.length === 1);
      t.upstream.emit({ type: 'text', text: 'first words' });
      t.upstream.emit({ type: 'audio', data: pcm(16) });
      expect(t.socket.sent).toHaveLength(0);
      opening.resolve();
      await waitFor(() => t.socket.sent.length === 3);
      expect(t.socket.frames().map(frame => frame.type)).toEqual(['ready', 'text']);
      expect(t.socket.sent[2].binary).toBe(true);
      expect(t.socket.sent[2].data).toEqual(pcm(16));
    } finally {
      opening.resolve();
      await t.session.cancel();
    }
  });

  it('retries a failed checkpoint with the same counters and timestamp, then records newer usage separately', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const t = await setup({ limits: { checkpointIntervalMs: 20 } });
      t.deps.appendLiveCheckpoint.mockRejectedValueOnce(new Error('fixture acknowledgment lost'));
      t.upstream.emit({ type: 'audio', data: pcm(4_800) });
      await waitFor(() => t.socket.sent.length === 2);
      await vi.advanceTimersByTimeAsync(20);
      expect(t.socket.frames().some(frame => frame.type === 'usage_checkpoint')).toBe(false);
      t.upstream.emit({ type: 'audio', data: pcm(4_800) });
      await waitFor(() => t.socket.sent.length === 3);
      await vi.advanceTimersByTimeAsync(20);
      expect(t.deps.appendLiveCheckpoint.mock.calls[1][0]).toEqual(t.deps.appendLiveCheckpoint.mock.calls[0][0]);
      await vi.advanceTimersByTimeAsync(20);
      expect(t.socket.frames().filter(frame => frame.type === 'usage_checkpoint')).toMatchObject([
        { sequence: 1, usage: { audio_output_bytes: 4_800 } },
        { sequence: 2, usage: { audio_output_bytes: 9_600 } },
      ]);
      await t.session.cancel();
    } finally { vi.useRealTimers(); }
  });

  it('drops incomplete provider samples before delivery or usage accounting', async () => {
    const t = await setup();
    t.upstream.emit({ type: 'audio', data: Buffer.from([1, 2, 3]) });
    t.upstream.emit({ type: 'audio', data: Buffer.from([4, 5]) });
    await waitFor(() => t.socket.sent.length >= 2);
    t.socket.receiveJson({ type: 'close' });
    await t.session.done;
    expect(t.state.events[0].usage).toMatchObject({ audioOutputBytes: 2 });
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

  it('ends the session when successive authorization lookups never settle', async () => {
    const checkAuthorization = vi.fn(() => new Promise(() => {}));
    const t = await setup({ limits: { revocationCheckMs: 20 }, depsOverride: { checkAuthorization } });
    await expect(t.session.done).resolves.toMatchObject({ status: 'CANCELLED', reason: 'auth_unavailable' });
    expect(t.socket.closeCode).toBe(LIVE_CLOSE.UNAVAILABLE);
    expect(checkAuthorization).toHaveBeenCalledTimes(2);
  });

  it('cancels a session with a stuck checkpoint without issuing duplicate writes', async () => {
    const t = await setup({ limits: { checkpointIntervalMs: 20 } });
    t.deps.appendLiveCheckpoint.mockImplementation(() => new Promise(() => {}));
    t.socket.receiveBinary(pcm(64));
    await expect(t.session.done).resolves.toMatchObject({ status: 'CANCELLED', reason: 'accounting_unavailable' });
    expect(t.socket.closeCode).toBe(LIVE_CLOSE.UNAVAILABLE);
    expect(t.deps.appendLiveCheckpoint).toHaveBeenCalledTimes(1);
    expect(t.socket.frames().some(frame => frame.type === 'usage_checkpoint')).toBe(false);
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

  it('keeps Stop responsive during a pending renewal and ignores a late result after close', async () => {
    const check = Promise.withResolvers();
    const validateAccessToken = vi.fn(() => check.promise);
    const t = await setup({ depsOverride: { validateAccessToken } });
    try {
      t.socket.receiveJson({ type: 'reauth', access_token: 'fixture' });
      await waitFor(() => validateAccessToken.mock.calls.length === 1);
      t.socket.receiveJson({ type: 'reauth', access_token: 'duplicate' });
      t.socket.receiveJson({ type: 'close' });
      await expect(t.session.done).resolves.toMatchObject({ reason: 'client_close' });
      check.resolve({ valid: true, email: 'user@test.com', installationId: 'inst-1', product: 'web', expiresAt: Date.now() + 9e6 });
      await new Promise(resolve => setImmediate(resolve));
      expect(validateAccessToken).toHaveBeenCalledOnce();
      expect(t.socket.frames().some(frame => frame.type === 'auth_extended')).toBe(false);
    } finally { check.resolve({ valid: false }); }
  });

  it('does not grant renewal when authorization storage remains unavailable', async () => {
    const validateAccessToken = vi.fn(() => new Promise(() => {}));
    const t = await setup({ depsOverride: { validateAccessToken } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      t.socket.receiveJson({ type: 'reauth', access_token: 'fixture' });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(t.session.done).resolves.toMatchObject({ status: 'CANCELLED', reason: 'reauth_unavailable' });
      expect(t.socket.frames().some(frame => frame.type === 'auth_extended')).toBe(false);
    } finally { vi.useRealTimers(); }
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

  it('lets a negotiated desktop action finish after the ordinary audio idle limit', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let time = Date.now();
      const t = await setup({ limits: { idleTimeoutMs: 60 }, depsOverride: { now: () => time } });
      t.upstream.emit({ type: 'tool_call', call_id: 'work', name: 'report_question', args: { fixture: true } });
      await waitFor(() => t.socket.frames().some(frame => frame.type === 'tool_call'));
      time += 65;
      await vi.advanceTimersByTimeAsync(60);
      expect(t.socket.closeCode).toBeNull();
      t.socket.receiveJson({ type: 'tool_result', call_id: 'work', name: 'report_question', response: { ok: true } });
      await waitFor(() => t.upstream.sent.some(frame => frame.type === 'tool_result'));
      time += 60;
      await vi.advanceTimersByTimeAsync(60);
      expect(await t.session.done).toMatchObject({ reason: 'idle_timeout' });
    } finally { vi.useRealTimers(); }
  });

  it('does not let repeated tool IDs extend the original action deadline', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let time = Date.now();
      const t = await setup({ limits: { idleTimeoutMs: 60, maxSessionMs: 180_000 }, depsOverride: { now: () => time } });
      const call = { type: 'tool_call', call_id: 'work', name: 'report_question', args: {} };
      t.upstream.emit(call);
      await waitFor(() => t.socket.frames().some(frame => frame.type === 'tool_call'));
      time += 119_999;
      t.upstream.emit(call);
      await vi.advanceTimersByTimeAsync(60);
      expect(t.socket.closeCode).toBeNull();
      expect(t.socket.frames().filter(frame => frame.type === 'tool_call')).toHaveLength(1);
      time++;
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
    expect(frame.usage).toMatchObject({ source: 'estimated', audio_input_bytes: 640 });
    expect(t.state.checkpoints[0]).toMatchObject({ sequence: 1 });
    t.socket.receiveJson({ type: 'close' });
    await t.session.done;

    const failing = await setup({ limits: { checkpointIntervalMs: 20 }, storeOptions: { failCheckpoint: true } });
    failing.socket.receiveBinary(pcm(640));
    const result = await failing.session.done;
    expect(result.reason).toBe('accounting_unavailable');
    expect(failing.socket.closeCode).toBe(LIVE_CLOSE.UNAVAILABLE);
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

  it('native cancellation tombstone suppresses a provider call delivered after the cancellation and preserves the other pending call',async()=>{
    const t=await setup({product:'flow',operation:'flow_voice',tools:['composio_search','composio_propose_action']});
    t.upstream.emit({type:'tool_cancel',call_ids:['cancel-before']});
    t.upstream.emit({type:'tool_call',call_id:'cancel-before',name:'composio_propose_action',args:{tool:'GMAIL_REPLY_TO_THREAD',arguments:{message_body:'fixture'}}});
    t.upstream.emit({type:'tool_call',call_id:'live-id',name:'composio_search',args:{query:'Gmail'}});
    await waitFor(()=>t.socket.frames().some(f=>f.type==='tool_call'));
    expect(t.socket.frames().filter(f=>f.type==='tool_call').map(f=>f.call_id)).toEqual(['live-id']);
    t.socket.receiveJson({type:'tool_result',call_id:'live-id',name:'composio_search',response:{status:'ok',tools:[]}});
    await waitFor(()=>t.upstream.sent.some(f=>f.type==='tool_result'));expect(t.upstream.sent.map(f=>f.call_id)).toEqual(['live-id']);
    t.socket.receiveJson({type:'close'});expect(await t.session.done).toMatchObject({status:'SUCCEEDED'});
  });

  it('relays a direct native tool result once even when provider repeats the same completed call ID', async () => {
    const t = await setup({ product:'flow', operation:'flow_voice', tools:['composio_search','composio_propose_action','web_search','control_start'] });
    const search={type:'tool_call',call_id:'discover-gmail',name:'composio_search',args:{query:'read Gmail'}};
    t.upstream.emit(search);
    await waitFor(()=>t.socket.frames().filter(f=>f.type==='tool_call').length===1);
    const result={type:'tool_result',call_id:search.call_id,name:search.name,response:{status:'ok',tools:[{tool:'GMAIL_FETCH_EMAILS',inputSchema:{type:'object',properties:{query:{type:'string'}}}}]}};
    t.socket.receiveJson(result);
    await waitFor(()=>t.upstream.sent.some(f=>f.type==='tool_result'));
    t.upstream.emit(search);
    t.socket.receiveJson(result);
    const fetch={type:'tool_call',call_id:'read-gmail',name:'composio_propose_action',args:{tool:'GMAIL_FETCH_EMAILS',arguments:{query:'is:unread'}}};
    t.upstream.emit(fetch);
    await waitFor(()=>t.socket.frames().filter(f=>f.type==='tool_call').length===2);
    t.socket.receiveJson({type:'tool_result',call_id:fetch.call_id,name:fetch.name,response:{status:'done',result:{messages:[{sender:'Alice',body:'Review the report by Friday.'}]}}});
    await waitFor(()=>t.upstream.sent.filter(f=>f.type==='tool_result').length===2);
    expect(t.socket.frames().filter(f=>f.type==='tool_call').map(f=>f.call_id)).toEqual(['discover-gmail','read-gmail']);
    expect(t.upstream.sent.filter(f=>f.type==='tool_result').map(f=>f.call_id)).toEqual(['discover-gmail','read-gmail']);
    t.socket.receiveJson({type:'close'});
    expect(await t.session.done).toMatchObject({status:'SUCCEEDED'});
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

  it('settles an unnegotiated provider tool once without exposing its arguments to the client', async () => {
    const t = await setup({ tools: [] });
    try {
      const call = { type: 'tool_call', call_id: 'not-enabled', name: 'report_question', args: { q: 'fixture text' } };
      t.upstream.emit(call);
      t.upstream.emit(call);
      await waitFor(() => t.upstream.sent.length > 0);
      expect(t.upstream.sent).toEqual([{
        type: 'tool_result', call_id: 'not-enabled', name: 'report_question',
        response: { error: 'This tool was not negotiated for the Live session.' },
      }]);
      expect(t.socket.frames().some(frame => frame.type === 'tool_call')).toBe(false);
    } finally { await t.session.cancel(); }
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

    it('keeps the raw transcript and does not call cleanup when the localized instruction is too large', async () => {
      const run = vi.fn(async () => ({ text: 'Do not use' }));
      const t = await setup({ depsOverride: { cleanup: { supports: () => true, maxSystemBytes: () => 8, run } } });
      try {
        t.socket.receiveJson({ type: 'audio_end', cleanup: { system: '\u00e9'.repeat(5) } });
        await waitFor(() => t.upstream.sent.some(f => f.type === 'audio_end'));
        say(t, 'original words');
        t.upstream.emit({ type: 'turn_complete' });
        await waitFor(() => t.socket.frames().some(f => f.type === 'cleaned'));
        expect(t.socket.frames()).toContainEqual({ type: 'cleaned', source: 'original words', text: null });
        expect(t.socket.frames().some(f => f.type === 'error')).toBe(false);
        expect(run).not.toHaveBeenCalled();
      } finally {
        await t.session.cancel();
      }
    });

    it('drops only the optional cleanup cache when individually valid transcript frames exceed its total byte budget', async () => {
      const run = vi.fn(async () => ({ text: 'must not be a clipped cleanup' }));
      const t = await setup({ depsOverride: cleanupDeps(run) });
      const parts = ['a'.repeat(17_000), 'b'.repeat(17_000)];
      try {
        for (const text of parts) say(t, text);
        t.socket.receiveJson({ type: 'audio_end', cleanup: { system: 'Fix.' } });
        await waitFor(() => t.upstream.sent.some(frame => frame.type === 'audio_end'));
        t.upstream.emit({ type: 'turn_complete' });
        await waitFor(() => t.socket.frames().some(frame => frame.type === 'turn_complete'));
        expect(t.socket.frames().filter(frame => frame.type === 'transcript').map(frame => frame.text)).toEqual(parts);
        expect(t.socket.frames().some(frame => frame.type === 'cleanup_started')).toBe(false);
        expect(run).not.toHaveBeenCalled();
      } finally {
        await t.session.cancel();
      }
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


it('negotiates file attachment only for flow_voice and refuses provider tools for its private segment',async()=>{
 const t=await setup({product:'flow',operation:'flow_voice',tools:['composio_search']});
 try{
  expect(t.socket.frames().find(x=>x.type==='ready').features).toContain('file_attachment_v1');
  const frame={type:'attachment',id:'test-file',mime:'text/plain',data:Buffer.from('Fixture document').toString('base64')};
  t.socket.receiveJson(frame);await waitFor(()=>t.socket.frames().some(x=>x.type==='attachment_result'));
  expect(t.socket.frames().find(x=>x.type==='attachment_result')).toEqual({type:'attachment_result',id:'test-file',status:'sent'});
  expect(t.upstream.sent).toContainEqual(frame);
  t.upstream.emit({type:'tool_call',call_id:'blocked',name:'composio_search',args:{query:'Gmail'}});
  await waitFor(()=>t.upstream.sent.some(x=>x.type==='tool_result'));
  expect(t.socket.frames().some(x=>x.type==='tool_call')).toBe(false);
  expect(t.upstream.sent.find(x=>x.type==='tool_result').response.error).toMatch(/disabled/);
  t.socket.receiveJson(frame);await new Promise(r=>setTimeout(r,15));
  expect(t.upstream.sent.filter(x=>x.type==='attachment')).toHaveLength(1);
 }finally{await t.session.cancel();}
 const old=await setup({product:'flow',operation:'flow_live'});expect(old.socket.frames().find(x=>x.type==='ready').features).not.toContain('file_attachment_v1');
 old.socket.receiveJson({type:'attachment',id:'test-file',mime:'text/plain',data:'QUJD'});expect(await old.session.done).toMatchObject({reason:'attachment_not_allowed'});
});

for(const [label,firstAudio,explicitEnds,expected] of [
 ['muted before any audio',false,2,['attachment']],
 ['muted after audio with duplicate terminator',true,2,['audio','audio_end','attachment']],
 ['legacy attachment with unended audio',true,0,['audio','audio_end','attachment']]
])it('flow_voice preserves a valid private file session and terminates active audio once: '+label,async()=>{
 let open=false;const log=vi.fn();
 const t=await setup({product:'flow',operation:'flow_voice',log,upstreamOptions:{onSend(frame){if(frame.type==='audio')open=true;if(frame.type==='audio_end'){if(!open)throw Error('Mock provider rejected duplicate terminator');open=false;}}}});
 try{
  if(firstAudio)t.socket.receiveBinary(pcm(640));
  for(let i=0;i<explicitEnds;i++)t.socket.receiveJson({type:'audio_end'});
  const frame={type:'attachment',id:'private-id-fixture',mime:'text/plain',data:Buffer.from('Private fixture bytes').toString('base64')};
  t.socket.receiveJson(frame);await waitFor(()=>t.socket.frames().some(f=>f.type==='attachment_result'));
  expect(t.upstream.sent.map(x=>x.type)).toEqual(expected);expect(t.socket.frames().find(f=>f.type==='attachment_result').status).toBe('sent');
  t.socket.receiveBinary(pcm(640));t.socket.receiveJson({type:'audio_end'});t.socket.receiveJson({type:'close'});
  expect(await t.session.done).toMatchObject({status:'SUCCEEDED',reason:'client_close'});
  expect(t.upstream.sent.map(x=>x.type)).toEqual([...expected,'audio','audio_end']);
  expect(log.mock.calls).toContainEqual(['live_attachment_forwarded',{operation:'flow_voice',forwarded:1}]);
  expect(log.mock.calls).toContainEqual(['live_attachment_terminal',{operation:'flow_voice',status:'SUCCEEDED',reason:'client_close',close_code:1000,forwarded:1}]);
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-id-fixture|Private fixture bytes/);expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
 }finally{await t.session.cancel();}
});
it('flow_voice attachment provider failure retains no receipt and logs only static stage outcome',async()=>{
 const log=vi.fn();const t=await setup({product:'flow',operation:'flow_voice',log,upstreamOptions:{onSend(frame){if(frame.type==='attachment')throw Error('Private fixture provider message');}}});
 t.socket.receiveJson({type:'attachment',id:'private-id-fixture',mime:'text/plain',data:Buffer.from('Private fixture bytes').toString('base64')});
 expect(await t.session.done).toMatchObject({status:'FAILED',reason:'upstream_send_failed'});
 expect(t.socket.frames().some(x=>x.type==='attachment_result')).toBe(false);
 expect(log.mock.calls).toContainEqual(['live_attachment_terminal',{operation:'flow_voice',status:'FAILED',reason:'upstream_send_failed',close_code:LIVE_CLOSE.UPSTREAM_FAILED,forwarded:0}]);
 expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-id-fixture|Private fixture/);
});


describe('negotiated workflow-only Flow voice relay', () => {
  const fixtureCall={type:'tool_call',call_id:'workflow',name:'flow_workflow',args:{}};
  const fixtureResult={type:'tool_result',call_id:'workflow',name:'flow_workflow',response:{status:'started'}};
  it('relays one valid workflow signal/result per provider ID, blocks native calls and cancels stale results', async () => {
    const t=await setup({product:'flow',operation:'flow_voice',tools:['flow_workflow']});
    try{
      t.upstream.emit({...fixtureCall,call_id:'invalid',args:{request:'invented authority'}});
      t.upstream.emit({...fixtureCall,call_id:'legacy',name:'composio_search',args:{query:'fixture'}});
      t.upstream.emit(fixtureCall);
      t.upstream.emit(fixtureCall);
      await waitFor(()=>t.socket.frames().some(f=>f.call_id==='workflow'));
      expect(t.socket.frames().filter(f=>f.type==='tool_call')).toEqual([fixtureCall]);
      t.socket.receiveJson(fixtureResult);
      await waitFor(()=>t.upstream.sent.some(f=>f.call_id==='workflow'));
      t.upstream.emit(fixtureCall);
      t.socket.receiveJson(fixtureResult);
      t.upstream.emit({...fixtureCall,call_id:'cancelled'});
      await waitFor(()=>t.socket.frames().some(f=>f.call_id==='cancelled'));
      t.upstream.emit({type:'tool_cancel',call_ids:['cancelled']});
      await waitFor(()=>t.socket.frames().some(f=>f.type==='tool_cancel'));
      t.socket.receiveJson({...fixtureResult,call_id:'cancelled'});
      t.socket.receiveJson({type:'close'});
      expect(await t.session.done).toMatchObject({status:'SUCCEEDED'});
      expect(t.upstream.sent.filter(f=>f.call_id==='workflow')).toEqual([fixtureResult]);
      expect(t.upstream.sent.some(f=>f.call_id==='cancelled')).toBe(false);
      expect(t.upstream.sent.find(f=>f.call_id==='invalid').response.error).toMatch(/Invalid/);
      expect(t.upstream.sent.find(f=>f.call_id==='legacy').response.error).toMatch(/not negotiated/);
    }finally{await t.session.cancel();}
  });
  it('keeps workflow tools disabled after a private attachment',async()=>{
    const t=await setup({product:'flow',operation:'flow_voice',tools:['flow_workflow']});
    try{
      t.socket.receiveJson({type:'attachment',id:'file-workflow',mime:'text/plain',data:Buffer.from('Fixture private data').toString('base64')});
      await waitFor(()=>t.socket.frames().some(f=>f.type==='attachment_result'&&f.status==='sent'));
      t.upstream.emit(fixtureCall);
      await waitFor(()=>t.upstream.sent.some(f=>f.call_id==='workflow'));
      expect(t.upstream.sent.find(f=>f.call_id==='workflow').response.error).toMatch(/disabled/);
      expect(t.socket.frames().some(f=>f.type==='tool_call')).toBe(false);
    }finally{await t.session.cancel();}
  });
  it('rejects non-status workflow tool results without forwarding their contents',async()=>{
    const t=await setup({product:'flow',operation:'flow_voice',tools:['flow_workflow']});
    try{
      t.upstream.emit(fixtureCall);
      await waitFor(()=>t.socket.frames().some(f=>f.call_id==='workflow'));
      t.socket.receiveJson({...fixtureResult,response:{status:'completed',result:'Private fixture result'}});
      expect(await t.session.done).toMatchObject({status:'CANCELLED'});
      expect(t.upstream.sent.some(f=>f.call_id==='workflow')).toBe(false);
    }finally{await t.session.cancel();}
  });
});

describe('Android Live transport diagnostics and latency', () => {
  const android = { product: 'flow_android', operation: 'android_voice', tools: ['android_workflow'] };

  it('negotiates Android diagnostics and forwards only fixed explanations without a duplicate dispatch',async()=>{
    const t=await setup(android);
    try {
      expect(t.socket.frames().find(f=>f.type==='ready').limits.android_tool_result_reason_v1).toBe(true);
      const call={type:'tool_call',call_id:'android-reason',name:'android_workflow',args:null};
      t.upstream.emit(call);
      await waitFor(()=>t.socket.frames().some(f=>f.call_id===call.call_id));
      expect(t.socket.frames().find(f=>f.call_id===call.call_id)).toEqual({...call,args:{}});
      const result={type:'tool_result',call_id:call.call_id,name:call.name,response:{status:'not_run',reason:'target_not_visible'}};
      t.socket.receiveJson(result);t.socket.receiveJson(result);
      await waitFor(()=>t.upstream.sent.some(f=>f.call_id===call.call_id));
      expect(t.upstream.sent.filter(f=>f.call_id===call.call_id)).toEqual([{...result,response:{...result.response,
        explanation:'The requested target is not visible on the current screen.'}}]);
    }finally{await t.session.cancel();}
    const audio=await setup({...android,tools:[]});
    try { expect(audio.socket.frames().find(f=>f.type==='ready').limits).not.toHaveProperty('android_tool_result_reason_v1'); }
    finally{await audio.session.cancel();}
    const desktop=await setup({product:'flow',operation:'flow_voice',tools:['flow_workflow']});
    try {expect(desktop.socket.frames().find(f=>f.type==='ready').limits).not.toHaveProperty('android_tool_result_reason_v1');}
    finally{await desktop.session.cancel();}
  });
  it('drops only unsent interrupted PCM, including the audio awaiting socket drain, and preserves ordered control output', async () => {
    let clock = Date.now();
    const log = vi.fn();
    const t = await setup({ ...android, log, depsOverride: { now: () => clock },
      limits: { highWaterBytes: 100, slowConsumerMs: 5000 } });
    clock += 20;
    t.socket.receiveBinary(pcm(1600));
    await waitFor(() => t.upstream.sent.some(f => f.type === 'audio'));
    t.socket.bufferedAmount = 10_000;
    t.upstream.emit({ type:'audio', data:Buffer.alloc(480,1) });
    t.upstream.emit({ type:'transcript', role:'output', text:'private fixture transcript', final:true });
    t.upstream.emit({ type:'audio', data:Buffer.alloc(480,2) });
    t.upstream.emit({ type:'audio', data:Buffer.alloc(480,3) });
    t.upstream.emit({ type:'interrupted' });
    t.socket.bufferedAmount = 0;
    await waitFor(() => t.socket.frames().some(f => f.type === 'interrupted'));
    expect(t.socket.sent.filter(f => f.binary)).toHaveLength(0);
    expect(t.socket.frames().slice(-2).map(f => f.type)).toEqual(['transcript','interrupted']);
    // A new explicit provider speech interval has a measurable end-to-audio
    // timing. Old or unmarked intervals never become inferred speech timings.
    t.upstream.emit({ type:'voice_activity', phase:'start', offset_ms:10 });
    clock += 100;
    t.upstream.emit({ type:'voice_activity', phase:'end', offset_ms:110 });
    clock += 35;
    t.upstream.emit({ type:'audio', data:Buffer.alloc(480,9) });
    await waitFor(() => t.socket.sent.some(f => f.binary));
    expect(t.socket.sent.filter(f => f.binary).map(f => f.data)).toEqual([Buffer.alloc(480,9)]);
    t.socket.receiveJson({ type:'close' });
    expect(await t.session.done).toMatchObject({status:'SUCCEEDED'});
    const terminal = log.mock.calls.filter(c => c[0] === 'live_android_terminal');
    expect(terminal).toHaveLength(1);
    expect(terminal[0][1]).toMatchObject({
      product:'flow_android',operation:'android_voice',status:'SUCCEEDED',reason:'client_close',
      inputFrames:1,outputFrames:4,inputBytes:1600,providerOutputBytes:1920,
      discardedOutputFrames:3,discardedOutputBytes:1440,maxBufferedBytes:10000,
      activityEndToAudioCount:1,activityEndToAudioTotalMs:35,activityEndToAudioMaxMs:35,
    });
    expect(JSON.stringify(terminal[0][1])).not.toContain('private fixture transcript');
    expect(terminal[0][1]).not.toHaveProperty('session_id');
    // Provider generated audio still counts for accounting even if not delivered.
    expect(t.state.events[0].usage).toMatchObject({audioOutputBytes:1920});
  });

  it('bounds Android queued inbound bytes while the provider is stalled without silently dropping or replaying speech', async () => {
    const stall = Promise.withResolvers();
    const log = vi.fn();
    const t = await setup({ ...android, log, limits:{maxQueueBytes:3200,slowConsumerMs:5000},
      upstreamOptions:{onSend:()=>stall.promise} });
    try {
      t.socket.receiveBinary(pcm(1600));
      await waitFor(() => t.upstream.sent.length === 1);
      t.socket.receiveBinary(pcm(1600));
      t.socket.receiveBinary(pcm(1600));
      expect(await t.session.done).toMatchObject({status:'CANCELLED',reason:'inbound_byte_backlog',closeCode:LIVE_CLOSE.RATE_LIMITED});
      expect(t.upstream.sent).toHaveLength(1);
      expect(log.mock.calls.find(c=>c[0]==='live_android_terminal')[1]).toMatchObject({
        reason:'inbound_byte_backlog',maxInboundFrames:2,maxInboundBytes:3200,
      });
    } finally {stall.resolve();}
  });

  it('does not discard PCM or add Android logs to existing desktop sessions', async () => {
    const log = vi.fn();
    const t=await setup({product:'flow',operation:'flow_voice',tools:[],log,limits:{highWaterBytes:100,slowConsumerMs:5000}});
    t.socket.bufferedAmount=1000;
    t.upstream.emit({type:'audio',data:pcm(480)});
    t.upstream.emit({type:'interrupted'});
    t.socket.bufferedAmount=0;
    await waitFor(()=>t.socket.frames().some(f=>f.type==='interrupted'));
    expect(t.socket.sent.filter(f=>f.binary)).toHaveLength(1);
    await t.session.cancel();
    expect(log.mock.calls.some(c=>c[0]==='live_android_terminal')).toBe(false);
  });
});

describe('Android Live ingress token-bucket jitter tolerance',()=>{
  const android={product:'flow_android',operation:'android_voice',tools:[]};
  const limits={maxFramesPerSecond:50,maxBytesPerSecond:128*1024,maxAudioFrameBytes:32*1024};
  const terminal=log=>log.mock.calls.find(c=>c[0]==='live_android_terminal')[1];
  it('accepts a 40 fps microphone whose twelve delayed 25ms frames arrive in the following window',async()=>{
    const start=Date.now(); let clock=start;
    const log=vi.fn();
    const t=await setup({...android,limits,log,depsOverride:{now:()=>clock}});
    for(let i=1;i<=28;i++){clock=start+i*25;t.socket.receiveBinary(pcm(800));}
    clock=start+1000;
    for(let i=0;i<12;i++)t.socket.receiveBinary(pcm(800));
    for(let i=1;i<=39;i++){clock=start+1000+i*25;t.socket.receiveBinary(pcm(800));}
    await waitFor(()=>t.upstream.sent.filter(f=>f.type==='audio').length===79);
    t.socket.receiveJson({type:'close'});
    expect(await t.session.done).toMatchObject({status:'SUCCEEDED',reason:'client_close'});
    expect(terminal(log)).toMatchObject({inputFrames:79,inputBytes:79*800,maxArrivalWindowFrames:52});
    expect(terminal(log).maxArrivalWindowBytes).toBeGreaterThanOrEqual(51*800);
    expect(terminal(log).maxInboundBytes).toBeLessThanOrEqual(2*1024*1024);
  });
  it('accepts measured 75-frame Android TCP batching and a 120-frame bounded catch-up burst',async()=>{
    const start=Date.now();let clock=start;
    const log=vi.fn();
    const t=await setup({...android,limits,log,depsOverride:{now:()=>clock}});
    // Real Test04 uses 1024-byte / 32 ms PCM; the OS/network may batch delivery.
    for(let i=1;i<=16;i++){clock=start+i*32;t.socket.receiveBinary(pcm(1024));}
    await waitFor(()=>t.upstream.sent.filter(f=>f.type==='audio').length===16);
    clock=start+3000;
    for(let i=0;i<75;i++)t.socket.receiveBinary(pcm(1024));
    await waitFor(()=>t.upstream.sent.filter(f=>f.type==='audio').length===91);
    // A later three-second stall recovers without raising the byte budget.
    clock=start+7000;
    for(let i=0;i<120;i++)t.socket.receiveBinary(pcm(1024));
    await waitFor(()=>t.upstream.sent.filter(f=>f.type==='audio').length===211);
    t.socket.receiveJson({type:'close'});
    expect(await t.session.done).toMatchObject({status:'SUCCEEDED',reason:'client_close'});
    expect(terminal(log)).toMatchObject({inputFrames:211,inputBytes:211*1024,maxArrivalWindowFrames:121});
    expect(terminal(log).maxArrivalWindowBytes).toBeLessThanOrEqual(128*1024);
  });
  it('does not give Android control messages extra burst credit',async()=>{
    const start=Date.now(),log=vi.fn();
    const t=await setup({...android,limits,log,depsOverride:{now:()=>start}});
    for(let i=0;i<50;i++)t.socket.receiveJson({type:'ping'});
    expect(await t.session.done).toMatchObject({status:'CANCELLED',reason:'frame_rate_limited',closeCode:LIVE_CLOSE.RATE_LIMITED});
    expect(terminal(log).maxArrivalWindowFrames).toBe(51);
  });
  it('rejects sustained 100fps even after a bounded burst credit, with a categorized diagnostic',async()=>{
    const start=Date.now();let clock=start;
    const log=vi.fn();
    const t=await setup({...android,limits,log,depsOverride:{now:()=>clock}});
    // A 100 fps sender consumes the larger burst reservoir and is still
    // rejected at the unchanged 50 fps refill rate. Drain each batch so the
    // separate inbound queue limit cannot mask the rate-limit assertion.
    for(let i=1;i<=350;i++){
      clock=start+i*10;t.socket.receiveBinary(pcm(800));
      if(i%25===0 && i<=275)await waitFor(()=>t.upstream.sent.filter(f=>f.type==='audio').length===i);
    }
    expect(await t.session.done).toMatchObject({status:'CANCELLED',reason:'frame_rate_limited',closeCode:LIVE_CLOSE.RATE_LIMITED});
    expect(terminal(log).reason).toBe('frame_rate_limited');
    expect(terminal(log).maxArrivalWindowFrames).toBeLessThanOrEqual(101);
  });
  it('rejects excessive byte bursts independently of the frame count and retains the exact frame ceiling',async()=>{
    const log=vi.fn(), clock=Date.now();
    const t=await setup({...android,limits,log,depsOverride:{now:()=>clock}});
    for(let i=0;i<9;i++)t.socket.receiveBinary(pcm(16*1024));
    expect(await t.session.done).toMatchObject({status:'CANCELLED',reason:'byte_rate_limited',closeCode:LIVE_CLOSE.RATE_LIMITED});
    expect(terminal(log).maxArrivalWindowFrames).toBeLessThan(50);
    expect(terminal(log).maxArrivalWindowBytes).toBeGreaterThan(128*1024);
    const large=await setup({...android,limits});
    large.socket.receiveBinary(pcm(32*1024+2));
    expect(await large.session.done).toMatchObject({status:'CANCELLED',reason:'frame_too_large',closeCode:LIVE_CLOSE.TOO_BIG});
  });
  it('retains the fixed-window desktop behavior for identical delayed traffic',async()=>{
    const start=Date.now();let clock=start;
    const t=await setup({product:'flow',operation:'flow_voice',tools:[],limits,depsOverride:{now:()=>clock}});
    for(let i=1;i<=28;i++){clock=start+i*25;t.socket.receiveBinary(pcm(800));}
    clock=start+1000;
    for(let i=0;i<12;i++)t.socket.receiveBinary(pcm(800));
    for(let i=1;i<=39;i++){clock=start+1000+i*25;t.socket.receiveBinary(pcm(800));}
    expect(await t.session.done).toMatchObject({status:'CANCELLED',reason:'rate_limited',closeCode:LIVE_CLOSE.RATE_LIMITED});
  });
});
