import { expect, it, vi } from 'vitest';
import { createModelDecisionRanker, DECISION_MODEL } from '../../src/gateway/modelDecisionRouting.js';
import { markEmptyModelReply, MODEL_DEMOTE_MS, orderModels, resetProviderHealth } from '../../src/gateway/providerHealth.js';

const route = { product: 'flow', operation: 'flow_cleanup', kind: 'generate', text: 'never send this' };
const models = ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.1-pro'];
const probabilities = { option_0: 0.15, option_1: 0.65, option_2: 0.2 };
const response = (overrides = {}) => ({ status: 200, data: { answers: { model: {
  type: 'choice', choice: 'option_1', probabilities, confidence: 0.65, ...overrides,
} } } });

function fixture(now = Date.now) {
  const deps = { key: vi.fn(()=>'isolated-fixture-key'), decide: vi.fn(async () => response()), now };
  return { ...deps, ...createModelDecisionRanker(deps) };
}

it('warms without blocking and coalesces requests; ranks primary and fallback by score', async () => {
  const f = fixture();
  let complete;
  f.decide.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  expect(f.rank(route, models, 'foreground')).toEqual(models);
  expect(f.rank(route, models, 'foreground')).toEqual(models);
  expect(f.decide).toHaveBeenCalledTimes(1);
  expect(f.decide.mock.calls[0][0]).toBe('isolated-fixture-key');
  const [, payload, tuning] = f.decide.mock.calls[0];
  expect(payload.model).toBe(DECISION_MODEL);
  expect(JSON.parse(payload.input)).toEqual({ product: 'flow', operation: 'flow_cleanup', kind: 'generate' });
  expect(tuning.timeoutMs).toBe(2500);
  complete(response());
  await f.flush();
  expect(f.rank(route, models)).toEqual([models[1], models[2], models[0]]);
  expect(f.rank(route, models.filter(m => m !== models[1]))).toEqual([models[0], models[2]]);
  await f.flush();
});

it.each([
  { choice: 'unknown' }, { confidence: 0.1 }, { confidence: 1.2 },
  { probabilities: { ...probabilities, option_3: 0.1 } },
  { probabilities: { ...probabilities, option_2: 0.75 } },
  { probabilities: { ...probabilities, option_2: NaN } },
  { probabilities: { option_0:.32, option_1:.35, option_2:.33 }, confidence:.95 },
])('ignores malformed or uncertain Decisions API output: %j', async invalid => {
  const f = fixture();
  f.decide.mockResolvedValueOnce(response(invalid));
  f.rank(route, models);
  await f.flush();
  expect(f.rank(route, models)).toEqual(models);
  expect(f.decide).toHaveBeenCalledTimes(1);
});

it('falls back and backs off after errors without changing another operation', async () => {
  const f = fixture();
  f.decide.mockRejectedValueOnce(new Error('offline'));
  f.rank(route, models);
  await f.flush();
  expect(f.rank(route, models)).toEqual(models);
  expect(f.rank({ ...route, operation: 'flow_command' }, models)).toEqual(models);
  expect(f.decide).toHaveBeenCalledTimes(1);
});

it('skips single candidates and non-text operations', async () => {
  const f = fixture();
  expect(f.rank(route, models.slice(0, 1))).toEqual(models.slice(0, 1));
  expect(f.rank({ ...route, kind: 'speak' }, models)).toEqual(models);
  expect(f.decide).not.toHaveBeenCalled();
});

it('demotes repeated verified empty replies in just the same operation and request shape', () => {
  resetProviderHealth();
  try {
    markEmptyModelReply(models[0], 'flow/cleanup/no-tools', 100);
    expect(orderModels(models, 100, 'flow/cleanup/no-tools')).toEqual(models);
    markEmptyModelReply(models[0], 'flow/cleanup/no-tools', 101);
    expect(orderModels(models, 102, 'flow/cleanup/no-tools')).toEqual([models[1], models[2], models[0]]);
    expect(orderModels(models, 102, 'flow/chat/no-tools')).toEqual(models);
    expect(orderModels(models, 101 + MODEL_DEMOTE_MS, 'flow/cleanup/no-tools')).toEqual(models);
  } finally { resetProviderHealth(); }
});

it('separates coarse request features and context size without prompt/tool/account data, and exposes only bounded aggregates', async () => {
  let clock = 1000;
  const f = fixture(()=>clock);
  const chat = { product:'flow', operation:'flow_chat', kind:'stream', shape:0, contextSize:'short', text:'private prompt' };
  const tool = { ...chat, shape: 2, systemInstruction:'private', functionDeclarations:['private tool'] };
  expect(f.rank(chat, models)).toEqual(models);
  expect(f.rank(tool, models)).toEqual(models);
  expect(f.rank({ ...chat, contextSize:'long' }, models)).toEqual(models); // 2 in flight, never block
  expect(f.snapshot()).toMatchObject({ eligible:3, cacheHits:0, misses:3, backgroundAttempts:2, inFlight:2 });
  await f.flush();
  const routes = f.decide.mock.calls.map(([, payload]) => JSON.parse(payload.input));
  expect(routes).toEqual([
    { product:'flow', operation:'flow_chat', kind:'stream', features:[], contextSize:'short' },
    { product:'flow', operation:'flow_chat', kind:'stream', features:['tools'], contextSize:'short' },
  ]);
  expect(f.rank(tool, models)).toEqual([models[1], models[2], models[0]]);
  f.recordAppliedReorder();
  expect(f.rank({ ...chat, contextSize:'long' }, models)).toEqual(models);
  expect(f.snapshot().throttled).toBe(1);
  clock += 10_000;
  expect(f.rank({ ...chat, contextSize:'long' }, models)).toEqual(models);
  await f.flush();
  expect(f.snapshot()).toEqual({ eligible:6, cacheHits:1, misses:5, backgroundAttempts:3, accepted:3,
    abstained:0, failed:0, reordered:1, appliedReorders:1, throttled:1, coldBaseline:5, cacheEntries:3, inFlight:0, backoffMs:0 });
  expect(f.rank({ ...chat, shape: 64 }, models)).toEqual(models);
  expect(f.rank({ ...chat, contextSize: 'private data' }, models)).toEqual(models);
  expect(f.rank(chat, [models[0], models[0]])).toEqual([models[0], models[0]]);
  expect(f.snapshot().eligible).toBe(6);
});

it('counts abstentions, failures and bounded retry backoff without provider details', async () => {
  let clock = 1000;
  const deps = { key:()=> 'isolated-fixture-key', decide:vi.fn(), now:()=>clock };
  deps.decide.mockResolvedValueOnce(response({ confidence:0.1 })).mockRejectedValueOnce(new Error('secret fixture'));
  const f = createModelDecisionRanker(deps);
  f.rank(route, models); await f.flush();
  f.rank(route, models);
  f.rank({ ...route, operation:'flow_solve' }, models); await f.flush();
  expect(f.snapshot()).toMatchObject({ accepted:0, abstained:1, failed:1, backoffMs:60000, cacheHits:1 });
  clock += 1000;
  expect(f.rank({ ...route, operation:'flow_ask' }, models)).toEqual(models);
  expect(f.snapshot().backoffMs).toBe(59000);
  expect(f.snapshot().backgroundAttempts).toBe(2);
});

it('accepts a bounded eight-model shortlist and refuses a weak forced choice', async ()=>{
  const f=fixture();
  const candidates=Array.from({length:8},(_,i)=>'gemini-'+i+'-flash');
  const probabilities=Object.fromEntries(candidates.map((_,i)=>['option_'+i,i===7?.65:.05]));
  f.decide.mockResolvedValueOnce(response({choice:'option_7', confidence:.8, probabilities}));
  expect(f.rank(route,candidates)).toEqual(candidates);
  await f.flush();
  expect(f.rank(route,candidates)[0]).toBe(candidates[7]);
  expect(Object.keys(f.decide.mock.calls[0][1].questions.model.criteria)).toHaveLength(8);
  expect(f.rank(route,[...candidates,'gemini-9-flash'])).toHaveLength(9);
  expect(f.decide).toHaveBeenCalledOnce();
});

it('does not call provider at all without a separately configured Decision key', async()=>{
  const decide=vi.fn(); const f=createModelDecisionRanker({key:()=>null,decide});
  expect(f.rank(route,models)).toEqual(models); await f.flush();
  expect(decide).not.toHaveBeenCalled(); expect(f.snapshot().backgroundAttempts).toBe(0);
});
it('includes coarse comparable measured evidence only above the minimum sample threshold', async()=>{
  const f=fixture();
  for(let i=0;i<30;i++) f.observe(route,{model:models[0],attemptKind:'primary',shape:0,outcome:i<27?'ok':'other',elapsedMs:480});
  for(let i=0;i<29;i++) f.observe(route,{model:models[1],attemptKind:'primary',shape:0,outcome:'ok',elapsedMs:100});
  f.rank({...route,shape:0},models,{[models[0]]:{input:1_000_000,output:8192,private:'never send this'}}); await f.flush();
  const criteria=f.decide.mock.calls[0][1].questions.model.criteria;
  expect(criteria.option_0).toContain('"input":1000000'); expect(criteria.option_0).toContain('"sampleBand":"30-99"'); expect(criteria.option_0).toContain('"successRateBand":90');
  expect(criteria.option_0).toContain('"p95LatencyUpperMs":500'); expect(criteria.option_1).toContain('insufficient samples');
  expect(JSON.stringify(criteria)).not.toContain('never send this');
});

it('fences stale in-flight rank results across isolated key rotation or removal without exposing key material',async()=>{
  let key='fixture-a'; const requests=[];
  const decide=vi.fn((_,payload)=>new Promise((resolve,reject)=>requests.push({resolve,reject,payload})));
  const f=createModelDecisionRanker({key:()=>key,decide});
  expect(f.rank(route,models)).toEqual(models);
  key=null; expect(f.available()).toBe(false);
  key='fixture-b'; expect(f.rank(route,models)).toEqual(models);
  requests[1].resolve(response()); requests[0].reject(Error('old isolated key revoked'));
  await f.flush();
  expect(f.rank(route,models)).toEqual([models[1],models[2],models[0]]);
  expect(f.snapshot().backoffMs).toBe(0);
  key=null; expect(f.available()).toBe(false); key='fixture-b';
  expect(f.rank(route,models)).toEqual(models); // an observed key absence invalidates even a reused key
  expect(JSON.stringify(f.snapshot())).not.toContain('fixture-');
});
