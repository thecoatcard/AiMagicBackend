import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createConnectionAttemptBroker } from '../../src/routes/composioConnectionAttempts.js';

const mongoUrl=process.env.FLOW_TASK_DELETE_TEST_MONGO;
const loopback=typeof mongoUrl==='string'&&/^mongodb:\/\/(?:127\.0\.0\.1|localhost):\d+\/?$/.test(mongoUrl);
const accountId='abcdefabcdefabcdefabcdef', owner='aimagic_'+accountId;
const installationId='fixture-installation-1';
const principal={owner,accountId,installationId,sessionEpoch:installationId,product:'flow'};
const toolkit='gmail', sessionId='trs_fixture', sessionPolicyFingerprint='a'.repeat(64);
const reauthorize=async()=>principal;
const reauthorizeBrowser=async()=>({principal,verifiedBrowserAccountId:principal.accountId});
const disconnected={status:'disconnected',owner,toolkit,sessionId,sessionPolicyFingerprint};
const active={...disconnected,status:'connected',accountId:'ca_fixture',connectionRevision:'2026-12-24T00:00:00.000Z'};
const link={id:'ca_fixture',redirectUrl:'https://connect.composio.dev/link/fixture',status:'INITIATED'};
const secret='synthetic-local-attempt-secret';
describe.skipIf(!loopback)('durable owner-specific connection attempts with disposable Mongo',()=>{
  let client,db,collection,broker,clock;
  const dbName='flow_composio_attempt_test_'+randomUUID().replaceAll('-','');
  beforeAll(async()=>{client=await MongoClient.connect(mongoUrl);db=client.db(dbName);collection=db.collection('attempts');});
  afterAll(async()=>{if(dbName.startsWith('flow_composio_attempt_test_'))await db?.dropDatabase();await client?.close();});
  beforeEach(async()=>{await collection.deleteMany({});clock=Date.now();broker=createConnectionAttemptBroker({collection,secret,now:()=>clock});});
  const input=(more={})=>({principal,toolkit,proof:disconnected,clientRequestId:randomUUID(),reauthorize,...more});
  it('fences two replicas and two installations before issuing one provider link',async()=>{
    const other=createConnectionAttemptBroker({collection,secret,now:()=>clock});
    const authorize=vi.fn(async()=>link);
    const req=input();
    const [a,b]=await Promise.all([broker.start({...req,authorize}),other.start({...req,authorize})]);
    expect(authorize).toHaveBeenCalledOnce();
    const issued=[a,b].find(x=>x.redirectUrl);
    expect(issued.state).toBe('link_issued');
    expect(issued.redirectUrl).toBe(link.redirectUrl);
    expect([a,b].filter(x=>x.redirectUrl)).toHaveLength(1);
    const stored=await collection.findOne({});
    expect(JSON.stringify(stored)).not.toContain(link.redirectUrl);
    expect(JSON.stringify(stored)).not.toContain(issued.callbackNonce);
    const stranger={...principal,installationId:'fixture-installation-2',sessionEpoch:'fixture-installation-2'};
    expect(await other.start({...input({principal:stranger,reauthorize:async()=>stranger}),authorize})).toEqual({state:'busy'});
    expect(await other.status({principal:stranger,toolkit,attemptId:issued.attemptId})).toEqual({state:'not_found'});
    expect(authorize).toHaveBeenCalledOnce();
  });
  it('lost provider acknowledgement remains fenced on retry and process restart',async()=>{
    const authorize=vi.fn(async()=>{throw new Error('synthetic lost acknowledgement')});
    const req=input();
    const result=await broker.start({...req,authorize});
    expect(result.state).toBe('unknown');
    clock+=3600_000;
    const next=createConnectionAttemptBroker({collection,secret,now:()=>clock});
    expect((await next.start({...req,authorize})).state).toBe('unknown');
    expect((await next.start({...input(),authorize})).state).toBe('busy');
    expect(authorize).toHaveBeenCalledOnce();
  });
  it('requires same owner, install, nonce, session evidence and exact account; callback consumed once',async()=>{
    const result=await broker.start({...input(),authorize:async()=>link});
    expect((await broker.confirmHandoff({principal,toolkit,attemptId:result.attemptId,nonce:result.callbackNonce,registered:true,reauthorize})).state).toBe('callback_ready');
    const verify=vi.fn(async()=>active);
    const activate=vi.fn(async()=>({accountId:'ca_fixture',toolkit}));
    const callback={principal,toolkit,attemptId:result.attemptId,nonce:result.callbackNonce,proof:disconnected,activate,verify,reauthorize:reauthorizeBrowser};
    for(const bad of [{...callback,nonce:'wrong'},{...callback,principal:{...principal,installationId:'other',sessionEpoch:'other'}},
      {...callback,proof:{...disconnected,sessionId:'other'}}]){
      expect((await broker.completeCallback(bad)).state).toBe('not_found');
    }
    expect(activate).not.toHaveBeenCalled();
    const [x,y]=await Promise.all([broker.completeCallback(callback),broker.completeCallback(callback)]);
    expect(activate).toHaveBeenCalledOnce();
    expect(verify).toHaveBeenCalledOnce();
    expect([x.state,y.state]).toContain('verified_active');
    expect((await broker.status({principal,toolkit,attemptId:result.attemptId})).state).toBe('verified_active');
    expect((await broker.completeCallback(callback)).state).not.toBe('link_issued');
    expect(activate).toHaveBeenCalledOnce();
  });
  it('unverified wrong provider account and callback outcome stay unknown without repeat',async()=>{
    const result=await broker.start({...input(),authorize:async()=>link});
    expect((await broker.confirmHandoff({principal,toolkit,attemptId:result.attemptId,nonce:result.callbackNonce,registered:true,reauthorize})).state).toBe('callback_ready');
    const activate=vi.fn(async()=>({accountId:'ca_other',toolkit}));
    const verify=vi.fn(async()=>active);
    const callback={principal,toolkit,attemptId:result.attemptId,nonce:result.callbackNonce,proof:disconnected,activate,verify,reauthorize:reauthorizeBrowser};
    expect((await broker.completeCallback(callback)).state).toBe('unknown');
    expect((await broker.completeCallback(callback)).state).toBe('unknown');
    expect(activate).toHaveBeenCalledOnce();expect(verify).not.toHaveBeenCalled();
  });
  it('read-back recovers a lost storage acknowledgement before one provider call',async()=>{
    let lose=true;
    const proxy={
      findOne:(...args)=>collection.findOne(...args),
      insertOne:async(...args)=>{const r=await collection.insertOne(...args);if(lose){lose=false;throw Error('fixture lost durable claim ack');}return r;},
      updateOne:(...args)=>collection.updateOne(...args),replaceOne:(...args)=>collection.replaceOne(...args)
    };
    const restarted=createConnectionAttemptBroker({collection:proxy,secret,now:()=>clock});
    const authorize=vi.fn(async()=>link),req=input();
    expect((await restarted.start({...req,authorize})).state).toBe('link_issued');
    expect((await broker.start({...req,authorize})).state).toBe('link_issued');
    expect(authorize).toHaveBeenCalledOnce();
  });
  it('failed registration fences callback and no second link, even after restart',async()=>{
    const req=input(),authorize=vi.fn(async()=>link);
    const result=await broker.start({...req,authorize});
    const activate=vi.fn(async()=>({accountId:'ca_fixture',toolkit}));
    const callback={principal,toolkit,attemptId:result.attemptId,nonce:result.callbackNonce,proof:disconnected,activate,verify:async()=>active,reauthorize:reauthorizeBrowser};
    expect((await broker.completeCallback(callback)).state).toBe('link_issued'); // no handoff registered
    expect(activate).not.toHaveBeenCalled();
    expect((await broker.confirmHandoff({...callback,registered:false})).state).toBe('unknown');
    expect((await broker.completeCallback(callback)).state).toBe('unknown');
    expect((await broker.start({...req,authorize})).state).toBe('unknown');
    expect(authorize).toHaveBeenCalledOnce();expect(activate).not.toHaveBeenCalled();
  });
  it('only a fresh positively terminal provider result closes exact attempt; stale, reversible and foreign rows stay fenced',async()=>{
    const authorize=vi.fn(async()=>link);
    const result=await broker.start({...input(),authorize});
    const close={principal,toolkit,attemptId:result.attemptId,reauthorize};
    clock+=1; // provider terminal revision must positively postdate issuance
    const terminal=()=>({...disconnected,accountId:'ca_fixture',providerStatus:'EXPIRED',
      connectionRevision:new Date(clock).toISOString(),observedAt:clock});
    for(const bad of [{...terminal(),accountId:'ca_other'},{...terminal(),providerStatus:'INACTIVE'},
      {...terminal(),connectionRevision:new Date(clock-1).toISOString()},
      {...terminal(),connectionRevision:new Date(clock-60000).toISOString()},{...terminal(),observedAt:clock-1}]){
      expect((await broker.closeVerified({...close,resolveTerminal:async()=>bad})).state).toBe('not_found');
    }
    expect((await broker.start({...input(),authorize})).state).toBe('busy');
    const resolver=vi.fn(async()=>terminal());
    expect((await broker.closeVerified({...close,resolveTerminal:resolver})).state).toBe('closed_verified');
    expect(resolver).toHaveBeenCalledExactlyOnceWith({toolkit,expectedAccountId:'ca_fixture'});
    expect((await broker.start({...input(),authorize})).state).toBe('link_issued');
    expect(authorize).toHaveBeenCalledTimes(2);
  });
  it('revoked/changed installation during durable link claim proves not-run, never calls provider',async()=>{
    const authorize=vi.fn(async()=>link),fresh=vi.fn().mockResolvedValueOnce(principal).mockResolvedValueOnce(null);
    const req=input({reauthorize:fresh});
    expect((await broker.start({...req,authorize})).state).toBe('not_run');
    expect(authorize).not.toHaveBeenCalled();
    const status=await collection.findOne({});expect(status.reason).toBe('principal_unverified_before_dispatch');
    // Another explicit, newly verified attempt is allowed after proven not-run.
    expect((await broker.start({...input(),authorize})).state).toBe('link_issued');
    expect(authorize).toHaveBeenCalledOnce();
  });
  it('expiry crossing a delayed Mongo link claim prevents provider dispatch',async()=>{
    const proxy={findOne:(...a)=>collection.findOne(...a),insertOne:(...a)=>collection.insertOne(...a),
      replaceOne:(...a)=>collection.replaceOne(...a),
      updateOne:async(...a)=>{const result=await collection.updateOne(...a);if(a[1].$set.state==='link_requested')clock+=11*60_000;return result;}};
    const delayed=createConnectionAttemptBroker({collection:proxy,secret,now:()=>clock}),authorize=vi.fn(async()=>link);
    expect((await delayed.start({...input(),authorize})).state).toBe('not_run');
    expect(authorize).not.toHaveBeenCalled();
  });
  it('expiry crossing delayed callback claim and revoked browser/installation never activate provider',async()=>{
    const result=await broker.start({...input(),authorize:async()=>link});
    expect((await broker.confirmHandoff({principal,toolkit,attemptId:result.attemptId,nonce:result.callbackNonce,registered:true,reauthorize})).state).toBe('callback_ready');
    const activate=vi.fn(async()=>({accountId:'ca_fixture',toolkit})),verify=vi.fn(async()=>active);
    const callback={principal,toolkit,attemptId:result.attemptId,nonce:result.callbackNonce,proof:disconnected,activate,verify};
    expect((await broker.completeCallback({...callback,reauthorize:async()=>({principal,verifiedBrowserAccountId:'wrong'})})).state).toBe('not_found');
    const fresh=vi.fn().mockResolvedValueOnce({principal,verifiedBrowserAccountId:principal.accountId}).mockResolvedValueOnce(null);
    expect((await broker.completeCallback({...callback,reauthorize:fresh})).state).toBe('callback_not_run');
    expect(activate).not.toHaveBeenCalled();expect(verify).not.toHaveBeenCalled();
    expect((await broker.start({...input(),authorize:async()=>link})).state).toBe('busy');
    await collection.deleteMany({});
    const next=await broker.start({...input(),authorize:async()=>link});
    await broker.confirmHandoff({principal,toolkit,attemptId:next.attemptId,nonce:next.callbackNonce,registered:true,reauthorize});
    const proxy={findOne:(...a)=>collection.findOne(...a),
      updateOne:async(...a)=>{const result=await collection.updateOne(...a);if(a[1].$set.state==='callback_processing')clock+=11*60_000;return result;}};
    const delayed=createConnectionAttemptBroker({collection:proxy,secret,now:()=>clock});
    expect((await delayed.completeCallback({...callback,attemptId:next.attemptId,nonce:next.callbackNonce,reauthorize:reauthorizeBrowser})).state).toBe('callback_not_run');
    expect(activate).not.toHaveBeenCalled();expect(verify).not.toHaveBeenCalled();
  });
  it('no new OAuth for already-connected, unknown, foreign or malformed proof',async()=>{
    const authorize=vi.fn(async()=>link);
    expect((await broker.start({...input({proof:active}),authorize})).state).toBe('already_connected');
    for(const proof of [{status:'unknown'},{...disconnected,owner:'other'},{...disconnected,toolkit:'notion'}]){
      expect((await broker.start({...input({proof}),authorize})).state).toBe('unverified');
    }
    expect(authorize).not.toHaveBeenCalled();
    expect(await collection.countDocuments()).toBe(0);
  });
  it('expired callback cannot dispatch; no automatic new link on elapsed time',async()=>{
    const result=await broker.start({...input(),authorize:async()=>link});
    expect((await broker.confirmHandoff({principal,toolkit,attemptId:result.attemptId,nonce:result.callbackNonce,registered:true,reauthorize})).state).toBe('callback_ready');
    clock+=11*60_000;
    const activate=vi.fn(async()=>({accountId:'ca_fixture',toolkit}));
    expect((await broker.completeCallback({principal,toolkit,attemptId:result.attemptId,nonce:result.callbackNonce,proof:disconnected,activate,verify:async()=>active,reauthorize:reauthorizeBrowser})).state).toBe('expired_unconfirmed');
    expect(activate).not.toHaveBeenCalled();
    const authorize=vi.fn(async()=>link);
    expect((await broker.start({...input(),authorize})).state).toBe('busy');
    expect(authorize).not.toHaveBeenCalled();
  });
});
