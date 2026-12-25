import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createConnectionAttemptBroker, CONNECTION_CALLBACK_PATH } from '../../src/routes/composioConnectionAttempts.js';

const mongoUrl=process.env.FLOW_TASK_DELETE_TEST_MONGO;
const loopback=typeof mongoUrl==='string'&&/^mongodb:\/\/(?:127\.0\.0\.1|localhost):\d+\/?$/.test(mongoUrl);
const accountId='abcdefabcdefabcdefabcdef', owner='aimagic_'+accountId;
const installationId='fixture-installation-1';
const principal={owner,accountId,installationId,sessionEpoch:installationId,product:'flow'};
const toolkit='gmail', sessionId='trs_fixture', sessionPolicyFingerprint='a'.repeat(64);
const reauthorize=async()=>principal;
const reauthorizeBrowser=async()=>({principal,verifiedBrowserAccountId:principal.accountId});
const disconnected={status:'disconnected',owner,toolkit,sessionId,sessionPolicyFingerprint};
const active={...disconnected,status:'connected',accountId:'ca_fixture',connectionRevision:'2026-12-24T00:00:00.000Z',providerStatus:'ACTIVE'};
const link={id:'ca_fixture',redirectUrl:'https://connect.composio.dev/link/fixture',status:'INITIATED'};
const secret='synthetic-local-attempt-secret';
const callbackOrigin='https://stage.fixture.invalid';
describe.skipIf(!loopback)('durable owner-specific connection attempts with disposable Mongo',()=>{
  let client,db,collection,broker,clock,correlations;
  const dbName='flow_composio_attempt_test_'+randomUUID().replaceAll('-','');
  beforeAll(async()=>{client=await MongoClient.connect(mongoUrl);db=client.db(dbName);collection=db.collection('attempts');});
  afterAll(async()=>{if(dbName.startsWith('flow_composio_attempt_test_'))await db?.dropDatabase();await client?.close();});
  const make=(coll=collection)=>createConnectionAttemptBroker({collection:coll,secret,callbackOrigin,now:()=>clock});
  beforeEach(async()=>{await collection.deleteMany({});clock=Date.now();correlations=new Map();broker=make();});
  const registerCallback=async binding=>{correlations.set(binding.attemptId,binding.correlation);return callbackOrigin+CONNECTION_CALLBACK_PATH+binding.correlation;};
  const input=(more={})=>({principal,toolkit,proof:disconnected,clientRequestId:randomUUID(),reauthorize,registerCallback,verifyBeforeAuthorize:async()=>disconnected,...more});
  const activeProof=()=>({...active,observedAt:clock});
  const cb=(result,more={})=>({principal,toolkit,attemptId:result.attemptId,correlation:correlations.get(result.attemptId),verify:async()=>activeProof(),reauthorize:reauthorizeBrowser,...more});

  it('durably binds exact callback correlation before any provider authorize call',async()=>{
    let registration;
    const registerCallback=vi.fn(async binding=>{
      registration=binding;
      const row=await collection.findOne({});
      expect(row.attemptId).toBe(binding.attemptId);
      expect(row.state).toBe('claimed');
      expect(row.callbackCorrelationHash).toMatch(/^[a-f0-9]{64}$/);
      return callbackOrigin+CONNECTION_CALLBACK_PATH+binding.correlation;
    });
    const authorize=vi.fn(async args=>{
      expect(registerCallback).toHaveBeenCalledOnce();
      expect(args.callbackUrl).toBe(callbackOrigin+CONNECTION_CALLBACK_PATH+registration.correlation);
      const row=await collection.findOne({});
      expect(row.state).toBe('link_requested');
      expect(row.callbackUrlHash).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(row)).not.toContain(registration.correlation);
      return link;
    });
    const result=await broker.start({...input(),registerCallback,authorize});
    expect(result.state).toBe('callback_ready');
    expect(result.redirectUrl).toBe(link.redirectUrl);
    expect(result).not.toHaveProperty('callbackNonce');
    expect(result).not.toHaveProperty('correlation');
    expect(await broker.callbackTarget(registration.correlation)).toMatchObject({principal,toolkit,attemptId:result.attemptId,state:'callback_ready'});
  });
  it('fences two replicas and two installations before issuing one provider link',async()=>{
    const other=make(),authorize=vi.fn(async()=>link),req=input();
    const [a,b]=await Promise.all([broker.start({...req,authorize}),other.start({...req,authorize})]);
    expect(authorize).toHaveBeenCalledOnce();
    const issued=[a,b].find(x=>x.redirectUrl);
    expect(issued.state).toBe('callback_ready');expect(issued.redirectUrl).toBe(link.redirectUrl);
    expect([a,b].filter(x=>x.redirectUrl)).toHaveLength(1);
    const stored=await collection.findOne({});
    expect(JSON.stringify(stored)).not.toContain(link.redirectUrl);
    expect(JSON.stringify(stored)).not.toContain(correlations.get(issued.attemptId));
    const stranger={...principal,installationId:'fixture-installation-2',sessionEpoch:'fixture-installation-2'};
    expect(await other.start({...input({principal:stranger,reauthorize:async()=>stranger}),authorize})).toEqual({state:'busy'});
    expect(await other.status({principal:stranger,toolkit,attemptId:issued.attemptId})).toEqual({state:'not_found'});
    expect(authorize).toHaveBeenCalledOnce();
  });
  it('lost provider acknowledgement remains fenced on retry and process restart',async()=>{
    const authorize=vi.fn(async()=>{throw Error('synthetic lost acknowledgement')});
    const req=input(),result=await broker.start({...req,authorize});expect(result.state).toBe('unknown');
    clock+=3600_000;const next=make();
    expect((await next.start({...req,authorize})).state).toBe('unknown');
    expect((await next.start({...input(),authorize})).state).toBe('busy');expect(authorize).toHaveBeenCalledOnce();
  });
  it('requires same owner, install, correlation, exact provider proof and consumes callback once',async()=>{
    const result=await broker.start({...input(),authorize:async()=>link});
    const verify=vi.fn(async binding=>{expect(binding).toEqual({principal,toolkit,expectedAccountId:'ca_fixture',sessionId,sessionPolicyFingerprint});return activeProof();});
    const callback=cb(result,{verify});
    for(const bad of [{...callback,correlation:'wrong'},{...callback,principal:{...principal,installationId:'other',sessionEpoch:'other'}},
      {...callback,toolkit:'notion'},{...callback,reauthorize:async()=>({principal,verifiedBrowserAccountId:'wrong'})}]){
      expect((await broker.completeCallback(bad)).state).toBe('not_found');
    }
    expect(verify).not.toHaveBeenCalled();
    const [x,y]=await Promise.all([broker.completeCallback(callback),broker.completeCallback(callback)]);
    expect(verify).toHaveBeenCalledOnce();expect([x.state,y.state]).toContain('verified_active');
    expect((await broker.status({principal,toolkit,attemptId:result.attemptId})).state).toBe('verified_active');
    expect((await broker.completeCallback(callback)).state).toBe('verified_active');expect(verify).toHaveBeenCalledOnce();
  });
  it('wrong provider account or session, stale proof and ambiguous observation stay unknown without repeat',async()=>{
    for(const actual of [{...activeProof(),accountId:'ca_other'},{...activeProof(),sessionId:'other'},{...activeProof(),observedAt:clock-60000}]){
      await collection.deleteMany({});
      const result=await broker.start({...input(),authorize:async()=>link});
      const verify=vi.fn(async()=>actual),callback=cb(result,{verify});
      expect((await broker.completeCallback(callback)).state).toBe('unknown');
      expect((await broker.completeCallback(callback)).state).toBe('unknown');expect(verify).toHaveBeenCalledOnce();
    }
  });
  it('read-back recovers lost storage acknowledgement before one provider call',async()=>{
    let lose=true;
    const proxy={findOne:(...args)=>collection.findOne(...args),insertOne:async(...args)=>{const r=await collection.insertOne(...args);if(lose){lose=false;throw Error('fixture lost durable claim ack');}return r;},
      updateOne:(...args)=>collection.updateOne(...args),replaceOne:(...args)=>collection.replaceOne(...args)};
    const restarted=make(proxy),authorize=vi.fn(async()=>link),req=input();
    expect((await restarted.start({...req,authorize})).state).toBe('callback_ready');
    expect((await broker.start({...req,authorize})).state).toBe('callback_ready');expect(authorize).toHaveBeenCalledOnce();
  });
  it('failed or foreign pre-registration never issues a provider link and permits only explicit new request',async()=>{
    const authorize=vi.fn(async()=>link);
    for(const registerCallback of [async()=>null,async()=>{throw Error('fixture registration unavailable')},async()=> 'https://foreign.invalid/callback']){
      const req=input({registerCallback}),result=await broker.start({...req,authorize});
      expect(result.state).toBe('not_run');expect(result.reason).toBe('callback_registration_unconfirmed');expect(result.redirectUrl).toBeUndefined();
      expect((await broker.start({...req,authorize})).state).toBe('not_run');expect(authorize).not.toHaveBeenCalled();
    }
    expect((await broker.start({...input(),authorize})).state).toBe('callback_ready');expect(authorize).toHaveBeenCalledOnce();
  });
  it('only fresh positively terminal exact provider result closes attempt; stale, reversible, foreign stay fenced',async()=>{
    const authorize=vi.fn(async()=>link),result=await broker.start({...input(),authorize});
    const close={principal,toolkit,attemptId:result.attemptId,reauthorize};clock+=1;
    const terminal=()=>({...disconnected,accountId:'ca_fixture',providerStatus:'EXPIRED',connectionRevision:new Date(clock).toISOString(),observedAt:clock});
    for(const bad of [{...terminal(),accountId:'ca_other'},{...terminal(),providerStatus:'INACTIVE'},
      {...terminal(),connectionRevision:new Date(clock-1).toISOString()},{...terminal(),connectionRevision:new Date(clock-60000).toISOString()},{...terminal(),observedAt:clock-1}]){
      expect((await broker.closeVerified({...close,resolveTerminal:async()=>bad})).state).toBe('not_found');
    }
    expect((await broker.start({...input(),authorize})).state).toBe('busy');
    const resolver=vi.fn(async()=>terminal());
    expect((await broker.closeVerified({...close,resolveTerminal:resolver})).state).toBe('closed_verified');
    expect(resolver).toHaveBeenCalledExactlyOnceWith({toolkit,expectedAccountId:'ca_fixture'});
    expect((await broker.start({...input(),authorize})).state).toBe('callback_ready');expect(authorize).toHaveBeenCalledTimes(2);
  });
  it('fresh private provider binding must remain exact after registration and before authorize',async()=>{
    const authorize=vi.fn(async()=>link);
    for(const proof of [{...disconnected,sessionId:'changed'},{...disconnected,sessionPolicyFingerprint:'b'.repeat(64)},active,{status:'unknown'}]){
      const result=await broker.start({...input({verifyBeforeAuthorize:async()=>proof}),authorize});
      expect(result.state).toBe('not_run');expect(result.reason).toBe('provider_binding_unverified_before_dispatch');expect(authorize).not.toHaveBeenCalled();
    }
    expect((await broker.start({...input(),authorize})).state).toBe('callback_ready');expect(authorize).toHaveBeenCalledOnce();
  });
  it('revoked installation during durable claim proves not-run and never calls provider',async()=>{
    const authorize=vi.fn(async()=>link),fresh=vi.fn().mockResolvedValueOnce(principal).mockResolvedValueOnce(null);
    expect((await broker.start({...input({reauthorize:fresh}),authorize})).state).toBe('not_run');expect(authorize).not.toHaveBeenCalled();
    expect((await collection.findOne({})).reason).toBe('principal_unverified_before_dispatch');
    expect((await broker.start({...input(),authorize})).state).toBe('callback_ready');expect(authorize).toHaveBeenCalledOnce();
  });
  it('expiry crossing delayed registration or link claim prevents provider dispatch',async()=>{
    const proxy={findOne:(...a)=>collection.findOne(...a),insertOne:(...a)=>collection.insertOne(...a),
      replaceOne:(...a)=>collection.replaceOne(...a),updateOne:async(...a)=>{const result=await collection.updateOne(...a);if(a[1].$set.state==='link_requested')clock+=11*60_000;return result;}};
    const delayed=make(proxy),authorize=vi.fn(async()=>link);
    expect((await delayed.start({...input(),authorize})).state).toBe('not_run');expect(authorize).not.toHaveBeenCalled();
  });
  it('expiry crossing delayed callback claim, revoked browser/installation and post-observation revocation cannot verify',async()=>{
    const result=await broker.start({...input(),authorize:async()=>link}),verify=vi.fn(async()=>activeProof());
    const callback=cb(result,{verify});
    expect((await broker.completeCallback({...callback,reauthorize:async()=>({principal,verifiedBrowserAccountId:'wrong'})})).state).toBe('not_found');
    const fresh=vi.fn().mockResolvedValueOnce({principal,verifiedBrowserAccountId:principal.accountId}).mockResolvedValueOnce(null);
    expect((await broker.completeCallback({...callback,reauthorize:fresh})).state).toBe('callback_not_run');expect(verify).not.toHaveBeenCalled();
    expect((await broker.start({...input(),authorize:async()=>link})).state).toBe('busy');
    await collection.deleteMany({});const next=await broker.start({...input(),authorize:async()=>link});
    const proxy={findOne:(...a)=>collection.findOne(...a),updateOne:async(...a)=>{const r=await collection.updateOne(...a);if(a[1].$set.state==='callback_processing')clock+=11*60_000;return r;}};
    expect((await make(proxy).completeCallback(cb(next,{verify}))).state).toBe('callback_not_run');expect(verify).not.toHaveBeenCalled();
    await collection.deleteMany({});const third=await broker.start({...input(),authorize:async()=>link});
    const revoked=vi.fn().mockResolvedValueOnce({principal,verifiedBrowserAccountId:principal.accountId}).mockResolvedValueOnce({principal,verifiedBrowserAccountId:principal.accountId}).mockResolvedValueOnce(null);
    expect((await broker.completeCallback(cb(third,{verify,reauthorize:revoked}))).state).toBe('unknown');expect(verify).toHaveBeenCalledOnce();
  });
  it('no new OAuth for already-connected, unknown, foreign or malformed proof',async()=>{
    const authorize=vi.fn(async()=>link);
    expect((await broker.start({...input({proof:active}),authorize})).state).toBe('already_connected');
    for(const proof of [{status:'unknown'},{...disconnected,owner:'other'},{...disconnected,toolkit:'notion'}])expect((await broker.start({...input({proof}),authorize})).state).toBe('unverified');
    expect(authorize).not.toHaveBeenCalled();expect(await collection.countDocuments()).toBe(0);
  });
  it('expired callback cannot observe provider and no new link on elapsed time',async()=>{
    const result=await broker.start({...input(),authorize:async()=>link});clock+=11*60_000;
    const verify=vi.fn(async()=>activeProof());
    expect((await broker.completeCallback(cb(result,{verify}))).state).toBe('expired_unconfirmed');expect(verify).not.toHaveBeenCalled();
    const authorize=vi.fn(async()=>link);expect((await broker.start({...input(),authorize})).state).toBe('busy');expect(authorize).not.toHaveBeenCalled();
  });
  it('provider ACTIVE before independent callback is not a usable connection; exact verified account only',async()=>{
    const result=await broker.start({...input(),authorize:async()=>link});
    expect(await broker.allowsConnectedProof(active)).toBe(false);
    const authorize=vi.fn(async()=>link);expect((await broker.start({...input({proof:active}),authorize})).state).toBe('busy');expect(authorize).not.toHaveBeenCalled();
    expect((await broker.completeCallback(cb(result))).state).toBe('verified_active');
    expect(await broker.allowsConnectedProof(active)).toBe(true);
    expect(await broker.allowsConnectedProof({...active,accountId:'ca_other'})).toBe(false);
    expect(await broker.allowsConnectedProof({...active,sessionPolicyFingerprint:'b'.repeat(64)})).toBe(false);
  });
  it('untrusted hosted link path or query stays unknown, no second link',async()=>{
    const authorize=vi.fn(async()=>({...link,redirectUrl:link.redirectUrl+'?redirect=https://invalid.example'}));
    const req=input();expect((await broker.start({...req,authorize})).state).toBe('unknown');
    expect((await broker.start({...req,authorize})).state).toBe('unknown');expect(authorize).toHaveBeenCalledOnce();
  });
});
