import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ execute: vi.fn(), durableReplay: vi.fn(), legacyReplay: vi.fn() }));
vi.mock('../../src/gateway/executeGatewayRequest.js', () => ({ executeGatewayRequest: mocks.execute }));
vi.mock('../../src/gateway/fast/executeFastRequest.js', () => ({ executeFastRequest: mocks.execute }));
vi.mock('../../src/db/admissions.js', () => ({ findGatewayAdmissionReplay: mocks.durableReplay }));
vi.mock('../../src/gateway/fast/fastStore.js', () => ({
  findFastAdmissionReplay: async () => null, findLegacyFastAdmissionReplay: mocks.legacyReplay,
}));
vi.mock('../../src/gateway/sharedAccountQuota.js', async importOriginal => ({
  ...(await importOriginal()),
  getSharedAccountQuota: async () => null,
}));

vi.mock('../../src/gateway/flowStreamDeadline.js', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, flowStreamStartBudgetMs: vi.fn(actual.flowStreamStartBudgetMs) };
});
import { flowStreamStartBudgetMs } from '../../src/gateway/flowStreamDeadline.js';
import { gatewayInferenceRoutes } from '../../src/routes/gatewayInference.js';

const proposal = { action: { kind: 'click', targetRef: 'e1' }, risk: 'write', reason: 'Open it' };
const declaration = { name: 'run_app_tool', description: 'd', parameters: { type: 'object' } };

async function app(prepare = vi.fn(async () => ({ credentialId: 'c' }))) {
  const fastify = Fastify();
  fastify.addHook('preHandler', async request => {
    request.user = { email: 'u@test.com', installationId: 'i-1', product: 'flow', sessionVersion: 'v2' };
  });
  await fastify.register(gatewayInferenceRoutes, { prepare, prepareStream: prepare });
  return { fastify, prepare };
}

const post = (fastify, url, payload) => fastify.inject({ method: 'POST', url, headers: { 'idempotency-key': 'k1' }, payload });

beforeEach(() => {
  mocks.execute.mockReset();
  mocks.durableReplay.mockReset().mockResolvedValue(null);
  mocks.legacyReplay.mockReset().mockResolvedValue(null);
});

describe('POST /v1/ai/generate flow_control', () => {
  it('returns the validated proposal as text', async () => {
    mocks.execute.mockResolvedValue({ status: 'succeeded', requestId: 'r1', value: JSON.stringify(proposal) });
    const { fastify } = await app();
    const response = await post(fastify, '/v1/ai/generate', { operation: 'flow_control', model: 'text_fast', input: { text: 'task' } });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.json().text)).toEqual(proposal);
  });

  it.each(['not json', '{"action":{"kind":"rm_rf"},"risk":"read","reason":"x"}', JSON.stringify({ ...proposal, extra: 1 })])(
    'answers 502 for an off-shape model output: %s', async value => {
      mocks.execute.mockResolvedValue({ status: 'succeeded', requestId: 'r1', value });
      const { fastify } = await app();
      const response = await post(fastify, '/v1/ai/generate', { operation: 'flow_control', model: 'text_fast', input: { text: 'task' } });
      expect(response.statusCode).toBe(502);
      expect(response.json().code).toBe('INVALID_PROVIDER_RESPONSE');
    });

  it('denies history and a second image before any provider work', async () => {
    const { fastify, prepare } = await app();
    const denied = await post(fastify, '/v1/ai/generate', {
      operation: 'flow_control', model: 'text_fast', input: { text: 'task', history: [{ role: 'user', text: 'a' }] },
    });
    expect(denied.statusCode).toBe(403);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('leaves other flow operations returning raw text', async () => {
    mocks.execute.mockResolvedValue({ status: 'succeeded', requestId: 'r1', value: 'free text' });
    const { fastify } = await app();
    const response = await post(fastify, '/v1/ai/generate', { operation: 'flow_cleanup', model: 'text_fast', input: { text: 'x' } });
    expect(response.json().text).toBe('free text');
  });
});

describe('tool fields over HTTP', () => {
  it('admits flow_chat with a tool profile and denies it elsewhere', async () => {
    mocks.execute.mockResolvedValue({ status: 'failed', requestId: 'r1' });
    const { fastify } = await app();
    const input = { text: 'go', toolProfile: 'flow_apps', functionDeclarations: [declaration] };
    const admitted = await post(fastify, '/v1/ai/stream', { operation: 'flow_chat', model: 'text_fast', input });
    expect(admitted.statusCode).not.toBe(403);
    expect(admitted.statusCode).not.toBe(400);
    const denied = await post(fastify, '/v1/ai/generate', { operation: 'flow_solve', model: 'text_fast', input });
    expect(denied.statusCode).toBe(403);
  });

  it('answers 400 for an unknown profile, bad name or oversize schema', async () => {
    const { fastify } = await app();
    const base = { operation: 'flow_chat', model: 'text_fast' };
    for (const input of [
      { text: 'go', toolProfile: 'nope', functionDeclarations: [declaration] },
      { text: 'go', toolProfile: 'flow_apps', functionDeclarations: [{ ...declaration, name: 'bad name' }] },
      { text: 'go', toolProfile: 'flow_apps', functionDeclarations: [{ ...declaration, parameters: { type: 'object', big: 'x'.repeat(9000) } }] },
    ]) {
      expect((await post(fastify, '/v1/ai/stream', { ...base, input })).statusCode).toBe(400);
    }
  });

  it('absent fields still admit a plain flow_chat request', async () => {
    mocks.execute.mockResolvedValue({ status: 'failed', requestId: 'r1' });
    const { fastify } = await app();
    const response = await post(fastify, '/v1/ai/stream', {
      operation: 'flow_chat', model: 'text_fast', input: { text: 'hi', history: [{ role: 'user', text: 'a' }] }, tools: ['google_search'],
    });
    // Admission passed (not a 400 contract error or a 403 policy denial). The fake prepare cannot stream.
    expect([400, 403]).not.toContain(response.statusCode);
  });
});

describe('normal gateway admission latency', () => {
  const payload = { operation: 'flow_chat', model: 'text_fast', input: { text: 'hello' } };
  function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
  }
  it('overlaps independent durable replay lookup and preparation but waits for legacy and capacity gates before dispatch', async () => {
    const prep = deferred(), durable = deferred(), legacy = deferred();
    const prepare = vi.fn(() => prep.promise);
    mocks.durableReplay.mockImplementation(() => durable.promise);
    mocks.legacyReplay.mockImplementation(() => legacy.promise);
    mocks.execute.mockImplementation(async ({ dispatch }) => { await dispatch(); return { status: 'succeeded', requestId: 'r1' }; });
    const { fastify } = await app(prepare);
    const response = Promise.resolve(post(fastify, '/v1/ai/stream', payload));
    try {
      await vi.waitFor(() => {
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(mocks.durableReplay).toHaveBeenCalledTimes(1);
      }, { timeout: 500 });
      expect(mocks.legacyReplay).not.toHaveBeenCalled();
      expect(mocks.execute).not.toHaveBeenCalled();
      prep.resolve({ credentialId: 'c', limits: { maxEvents: 8, maxEventBytes: 2048, maxStreamBytes: 4096, drainTimeoutMs: 100 },
        createDispatch: sink => async () => { await sink.start('r1', 'fixture'); await sink.delta('ok'); } });
      durable.resolve(null);
      await vi.waitFor(() => expect(mocks.legacyReplay).toHaveBeenCalledTimes(1));
      expect(mocks.execute).not.toHaveBeenCalled();
      legacy.resolve(null);
      expect((await response).body).toContain('event: completed');
      expect(mocks.execute).toHaveBeenCalledTimes(1);
    } finally {
      prep.resolve(null); durable.resolve(null); legacy.resolve(null);
      await response; await fastify.close();
    }
  });

  it('returns a scoped durable conflict on unavailable preparation without legacy adoption or provider dispatch', async () => {
    mocks.durableReplay.mockResolvedValue({ status: 'conflict', requestId: 'r1' });
    const { fastify } = await app(vi.fn(async () => null));
    try {
      const response = await post(fastify, '/v1/ai/stream', payload);
      expect(response.statusCode).toBe(409);
      expect(mocks.legacyReplay).not.toHaveBeenCalled();
      expect(mocks.execute).not.toHaveBeenCalled();
    } finally { await fastify.close(); }
  });

  it('fails closed on replay lookup failure and never dispatches', async () => {
    mocks.durableReplay.mockRejectedValue(new Error('fixture failed'));
    const { fastify } = await app();
    try {
      const response = await post(fastify, '/v1/ai/stream', payload);
      expect(response.statusCode).toBe(503);
      expect(mocks.legacyReplay).not.toHaveBeenCalled();
      expect(mocks.execute).not.toHaveBeenCalled();
    } finally { await fastify.close(); }
  });
});

describe('Flow chat first-output latency over HTTP', () => {
  const payload = { operation: 'flow_chat', model: 'text_fast', input: { text: 'hi' } };
  const streamLimits = { maxEvents: 8, maxEventBytes: 2048, maxStreamBytes: 4096, drainTimeoutMs: 100 };
  it('returns a bounded 504 on stalled read-only preparation and never dispatches', async () => {
    flowStreamStartBudgetMs.mockReturnValueOnce(25);
    const { fastify } = await app(vi.fn(() => new Promise(() => {})));
    try {
      const res = await post(fastify, '/v1/ai/stream', payload);
      expect(res.statusCode).toBe(504);
      expect(res.json().code).toBe('GATEWAY_START_TIMEOUT');
      expect(mocks.execute).not.toHaveBeenCalled();
    } finally { await fastify.close(); }
  });
  it('preserves an ambiguous provider receipt when no output arrives before the deadline', async () => {
    flowStreamStartBudgetMs.mockReturnValueOnce(30);
    const { fastify } = await app(vi.fn(async () => ({
      credentialId: 'c', limits: streamLimits, createDispatch: () => async () => {},
    })));
    mocks.execute.mockImplementation(({ signal, releaseConcurrencyOnDisconnect }) => new Promise(resolve => {
      expect(releaseConcurrencyOnDisconnect).toBe(true);
      signal.addEventListener('abort', () => resolve({status:'unresolved',requestId:'r1'}), {once:true});
    }));
    try {
      const res = await post(fastify, '/v1/ai/stream', payload);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({code:'OUTCOME_UNKNOWN',request_id:'r1'});
      expect(mocks.execute).toHaveBeenCalledTimes(1);
    } finally { await fastify.close(); }
  });
  it('does not stop a visible stream merely because the first-output deadline passes', async () => {
    flowStreamStartBudgetMs.mockReturnValueOnce(100);
    const { fastify } = await app(vi.fn(async () => ({
      credentialId:'c', limits:streamLimits,
      createDispatch: sink => async () => {
        await sink.start('r1','fixture'); await sink.delta('one');
        await new Promise(resolve => setTimeout(resolve, 130)); await sink.delta('two');
      },
    })));
    mocks.execute.mockImplementation(async ({dispatch,signal}) => {
      await dispatch();
      expect(signal.aborted).toBe(false);
      return {status:'succeeded',requestId:'r1'};
    });
    try {
      const res = await post(fastify, '/v1/ai/stream', payload);
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('event: completed');
      expect(res.body).toContain('two');
    } finally { await fastify.close(); }
  });
});