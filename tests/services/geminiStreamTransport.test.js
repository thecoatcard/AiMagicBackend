import { describe, expect, it, vi, beforeEach } from 'vitest';
import { PassThrough } from 'node:stream';
const stores = vi.hoisted(() => ({request:vi.fn()}));
vi.mock('undici',()=>({Pool:class {request(options){return stores.request(options);}}}));
import { config } from '../../src/config.js';
import { GATEWAY_CAPABILITY_PROFILES } from '../../src/gateway/capabilityPolicy.js';
import { gatewayStreamTransportTimeouts, streamGenerateContent } from '../../src/services/gemini.js';

describe('gateway stream backup transport deadline',()=>{
 beforeEach(()=>stores.request.mockReset());
 it('passes actual server Flow Chat profile plus grace to the underlying HTTP request',async()=>{
  const controller=new AbortController(),bodyStream=new PassThrough();
  stores.request.mockResolvedValue({statusCode:200,body:bodyStream});
  const providerDeadlineMs=GATEWAY_CAPABILITY_PROFILES.flow.flow_chat.maxProviderMs;
  expect(providerDeadlineMs).toBe(600_000);
  const result=await streamGenerateContent('fixture-material','gemini-2.5-flash','Synthetic request',{},undefined,{signal:controller.signal,keyIsMaterial:true,providerDeadlineMs});
  expect(result.bodyStream).toBe(bodyStream);
  const sent=stores.request.mock.calls[0][0];
  expect(sent.headersTimeout).toBe(Math.max(config.requestTimeoutMs,610_000));expect(sent.bodyTimeout).toBe(sent.headersTimeout);
  expect(sent.signal).toBe(controller.signal);
  controller.abort();expect(sent.signal.aborted).toBe(true);expect(stores.request).toHaveBeenCalledOnce();bodyStream.destroy();
 });
 it('preserves ordinary profile and legacy behavior, and never disables either timer',async()=>{
  const controller=new AbortController(),signal=controller.signal;
  expect(gatewayStreamTransportTimeouts(undefined,signal)).toEqual({});
  const defaults=gatewayStreamTransportTimeouts(120_000,signal);
  expect(defaults).toEqual({headersTimeout:Math.max(config.requestTimeoutMs,130_000),bodyTimeout:Math.max(config.requestTimeoutMs,130_000)});
  const bodyStream=new PassThrough();stores.request.mockResolvedValue({statusCode:200,body:bodyStream});
  await streamGenerateContent('fixture-material','gemini-2.5-flash','Synthetic request',{},undefined,{signal,keyIsMaterial:true});
  const sent=stores.request.mock.calls[0][0];expect(sent.headersTimeout).toBeUndefined();expect(sent.bodyTimeout).toBeUndefined();expect(sent.signal).toBe(signal);bodyStream.destroy();
 });
 it.each([0,-1,Infinity,600_001,1.25,'600000'] )('rejects invalid internal deadline %s before any provider call',async v=>{
  await expect(streamGenerateContent('fixture-material','gemini-2.5-flash','Synthetic request',{},undefined,{signal:new AbortController().signal,keyIsMaterial:true,providerDeadlineMs:v})).rejects.toThrow('Invalid gateway stream deadline');
  expect(stores.request).not.toHaveBeenCalled();
 });
 it('requires the actual server-owned abort signal',()=>{expect(()=>gatewayStreamTransportTimeouts(600_000,undefined)).toThrow('Invalid gateway stream deadline')});
});
