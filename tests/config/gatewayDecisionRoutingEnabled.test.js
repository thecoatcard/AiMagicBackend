import { afterEach,describe,expect,it,vi } from 'vitest';
vi.mock('dotenv/config',()=>({}));
async function load(value){
  vi.resetModules();vi.stubEnv('GATEWAY_DECISION_ROUTING_ENABLED',value);
  return (await import('../../src/config.js')).config;
}
afterEach(()=>vi.unstubAllEnvs());
describe('Decision deployment safety gate',()=>{
  it('defaults on without an explicit kill switch',async()=>{
    expect((await load(undefined)).gatewayDecisionRoutingEnabled).toBe(true);
  });
  it('explicit env false blocks runtime, true allows it',async()=>{
    expect((await load('false')).gatewayDecisionRoutingEnabled).toBe(false);
    expect((await load('true')).gatewayDecisionRoutingEnabled).toBe(true);
  });
  it.each(['yes','1','FALSE',' false'])('rejects ambiguous deployment flag %j',async value=>{
    await expect(load(value)).rejects.toThrow('GATEWAY_DECISION_ROUTING_ENABLED');
  });
});
