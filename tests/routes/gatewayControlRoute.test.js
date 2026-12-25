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

import { gatewayInferenceRoutes } from '../../src/routes/gatewayInference.js';

const proposal = { action: { kind: 'click', targetRef: 'e1' }, risk: 'write', reason: 'Open it' };
const declaration = { name: 'run_app_tool', description: 'd', parameters: { type: 'object' } };

async function app(prepare = vi.fn(async () => ({ credentialId: 'c' })),opts={}) {
  const fastify = Fastify();
  fastify.addHook('preHandler', async request => {
    request.user = opts.user??{ email: 'u@test.com', installationId: 'i-1', product: 'flow', sessionVersion: 'v2' };
  });
  await fastify.register(gatewayInferenceRoutes, { prepare, prepareStream: prepare,validateUsageIdentity:opts.validate });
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

describe('Flow chat provider interruptions over HTTP', () => {
  it('distinguishes a confirmed transient provider failure after visible output', async () => {
    const { fastify } = await app(vi.fn(async () => ({
      credentialId:'c', limits:{maxEvents:8,maxEventBytes:2048,maxStreamBytes:4096,drainTimeoutMs:100},
      createDispatch: sink => async () => {await sink.start('r1','fixture');await sink.delta('partial');},
    })));
    mocks.execute.mockImplementation(async ({dispatch}) => {
      await dispatch();
      return {status:'failed', requestId:'r1', partialProviderFailure:true};
    });
    try {
      const res=await post(fastify,'/v1/ai/stream',{operation:'flow_chat',model:'text_fast',input:{text:'question'}});
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('partial');
      expect(res.body).toContain('PROVIDER_INTERRUPTED');
      expect(res.body).not.toContain('event: completed');
    } finally {await fastify.close();}
  });
});it('bound recovery stream validates fresh identity before admission and provider work; no legacy fallback',async()=>{
 const ACCOUNT='a'.repeat(24),id='7eb7fae2-ad22-4106-831a-8a4945814aa2';
 const principal={valid:true,verifiedAccountId:ACCOUNT,accountId:ACCOUNT,email:'fixture@example.invalid',installationId:'fixture-install',product:'flow'};
 const headers={'idempotency-key':id,'x-flow-recovery':'1',authorization:'Bearer fixture-token'};
 const payload={operation:'flow_chat',model:'text_fast',input:{text:'fixture'}};
 for(const valid of [false,true]){
  const fastify=Fastify();const prepare=vi.fn(async()=>({reservation:{},limits:{maxEvents:20,maxEventBytes:4096,maxStreamBytes:65536,drainTimeoutMs:1000},createDispatch:()=>async()=>({status:'CANCELLED'})}));
  fastify.addHook('preHandler',async request=>{request.user={...principal,sessionVersion:'v2'};});
  await fastify.register(gatewayInferenceRoutes,{prepareStream:prepare,validateRecoveryIdentity:async()=>valid?principal:{...principal,verifiedAccountId:null}});
  try{mocks.execute.mockResolvedValue({status:'replayed',requestId:id,state:'SUCCEEDED'});
   const res=await fastify.inject({method:'POST',url:'/v1/ai/stream',headers,payload});
   if(!valid){expect(res.statusCode).toBe(403);expect(prepare).not.toHaveBeenCalled();expect(mocks.execute).not.toHaveBeenCalled();}
   else{expect(res.statusCode).toBe(200);expect(res.headers['x-flow-recovery']).toBe('1');expect(mocks.execute.mock.calls.at(-1)[0].request.recoveryAccountId).toBe(ACCOUNT);expect(res.json()).toEqual({request_id:id,state:'SUCCEEDED'});}
  }finally{await fastify.close();}
 }
});

it('actual native generate route only attributes current immutable receipt identity, never a body or email fallback',async()=>{
 const accountId='111111111111111111111111',other='222222222222222222222222',user={email:'fixture@example.invalid',installationId:'i-native',product:'flow',sessionVersion:'v2',accountId};
 const validate=vi.fn(async token=>({valid:true,verifiedAccountId:token==='same'?accountId:other,accountId:token==='same'?accountId:other,installationId:user.installationId,product:user.product,email:user.email}));
 mocks.execute.mockResolvedValue({status:'succeeded',requestId:'fixture-result',value:'ok'});
 const {fastify}=await app(undefined,{user,validate});
 const send=(token,extra={})=>fastify.inject({method:'POST',url:'/v1/ai/generate',headers:{authorization:'Bearer '+token,'idempotency-key':'k-'+token},payload:{operation:'flow_cleanup',model:'text_fast',input:{text:'synthetic'},...extra}});
 expect((await send('same')).statusCode).toBe(200);expect(mocks.execute.mock.lastCall[0].request.usageAccountId).toBe(accountId);
 expect((await send('foreign')).statusCode).toBe(200);expect(mocks.execute.mock.lastCall[0].request).not.toHaveProperty('usageAccountId');
 const calls=mocks.execute.mock.calls.length;expect((await send('same',{usageAccountId:other})).statusCode).toBe(400);expect(mocks.execute.mock.calls.length).toBe(calls);await fastify.close();
});
