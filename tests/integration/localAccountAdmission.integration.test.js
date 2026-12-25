import {afterAll,beforeAll,describe,it,expect} from 'vitest';
import {MongoClient} from 'mongodb';
import IORedis from 'ioredis';
import Fastify from 'fastify';
import {randomUUID} from 'node:crypto';
import {createLocalAccountAdmission} from '../../src/db/localAccountAdmission.js';
import {keysFor} from '../../src/redis/gatewayReservation.js';
const mongoUri=process.env.GATEWAY_TEST_ACTION_MONGO_URL,redisUri=process.env.FLOW_TASK_DELETE_TEST_REDIS;
const local=/^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=qa14&directConnection=true$/.test(mongoUri??'')&&/^redis:\/\/127\.0\.0\.1:\d+\/?$/.test(redisUri??'');
const a={accountId:'a'.repeat(24),installationId:'fixture-a',product:'flow'},b={...a,installationId:'fixture-b'},c={...a,accountId:'c'.repeat(24),installationId:'fixture-c'};
const policy={account:{requests:10,tokens:20,concurrency:1},domain:{requests:3,tokens:10,concurrency:1},units:{requests:1,tokens:0,concurrency:1},windowSeconds:60,leaseSeconds:20,refundKnownNoDispatch:true};
const input=(domain='connected_read')=>({domain,requestId:randomUUID(),payloadDigest:'b'.repeat(64),policyVersion:1});
describe.skipIf(!local)('actual local immutable owner quota, Mongo journal and Redis atomic cap',()=>{
 const namespace=randomUUID(),name='flow_wave4_admission_'+namespace.replaceAll('-',''),prefix='flow:w4:local:'+namespace+':';let mongo,db,redis;
 beforeAll(async()=>{mongo=await MongoClient.connect(mongoUri);db=mongo.db(name);redis=new IORedis(redisUri,{maxRetriesPerRequest:1});await redis.ping();});
 afterAll(async()=>{if(redis){let cursor='0';do{const result=await redis.scan(cursor,'MATCH',prefix+'*','COUNT',100);cursor=result[0];const names=result[1].filter(k=>k.startsWith(prefix));if(names.length)await redis.del(...names);}while(cursor!=='0');redis.disconnect();}if(db?.databaseName===name)await db.dropDatabase();await mongo?.close();});
 it('same-account different legacy concurrency keys are isolated; new authority shares cap across installs/domains',async()=>{
   const old=x=>keysFor({accountEmail:'fixture@example.invalid',installationId:x.installationId,product:x.product,reservationId:randomUUID()});expect(old(a).concurrent).not.toBe(old(b).concurrent);
   const revoked=new Set(),principals={a,b,c},options={db,redis,namespace,policies:{connected_read:policy,connected_reviewed_write:policy,scheduled_read:policy},authorizePrincipal:async p=>revoked.has(p.installationId)?null:p};
   const remoteClient=new MongoClient('mongodb://remote.invalid:27017/?replicaSet=fixture&directConnection=true');
   expect(createLocalAccountAdmission({...options,db:remoteClient.db(name)})).toBeNull();
   expect(remoteClient.topology).toBeUndefined();await remoteClient.close();
   const unexpected=[];class NeverConnect{connect(){unexpected.push('connect');throw new Error('not permitted');}disconnect(){}}
   const sentinel=new IORedis({host:'127.0.0.1',port:redis.options.port,sentinels:[{host:'remote-fixture.invalid',port:26379}],name:'fixture',lazyConnect:true});
   const custom=new IORedis({host:'127.0.0.1',port:redis.options.port,Connector:NeverConnect,lazyConnect:true});
   try{
     expect(createLocalAccountAdmission({...options,redis:sentinel})).toBeNull();
     expect(createLocalAccountAdmission({...options,redis:custom})).toBeNull();
     expect(sentinel.status).toBe('wait');expect(custom.status).toBe('wait');expect(unexpected).toEqual([]);
   }finally{sentinel.disconnect();custom.disconnect();}
   const broker=createLocalAccountAdmission(options);expect(broker).not.toBeNull();expect(await broker.initialize()).toBe(true);
   let effects=0;const app=Fastify();
   app.post('/fixture/admit',async(req,reply)=>{const principal=principals[req.headers['x-fixture-principal']];if(!principal)return reply.code(401).send({state:'denied'});return broker.reserve(principal,req.body);});
   app.post('/fixture/effect',async(req,reply)=>{const principal=principals[req.headers['x-fixture-principal']];if(!principal||req.headers['x-fixture-existing-authorization']!=='confirmed')return reply.code(403).send({state:'denied'});const {reservationId,...request}=req.body;if(!await broker.beginDispatch(principal,request,reservationId))return reply.code(409).send({state:'denied'});effects++;return broker.settle(principal,request,reservationId,'confirmed');});
   const call=(principal,path,payload,authorization=false)=>app.inject({method:'POST',url:'/fixture/'+path,headers:{'x-fixture-principal':principal,...(authorization&&{'x-fixture-existing-authorization':'confirmed'})},payload});
   try{
    const ra=input(),rb=input('scheduled_read');const [x,y]=await Promise.all([call('a','admit',ra),call('b','admit',rb)]);const decisions=[x.json(),y.json()];expect(decisions.filter(d=>d.state==='reserved')).toHaveLength(1);expect(decisions.find(d=>d.state==='denied').reason).toBe('account_concurrent');
    const won=decisions[0].state==='reserved'?{who:'a',p:a,i:ra,r:decisions[0]}:{who:'b',p:b,i:rb,r:decisions[1]};
    const replay=await call(won.who,'admit',won.i);expect(replay.json()).toMatchObject({state:'replayed',priorState:'reserved'});
    expect((await call(won.who==='a'?'b':'a','admit',won.i)).json().state).toBe('conflict');
    expect((await call(won.who,'admit',{...won.i,payloadDigest:'c'.repeat(64)})).json().state).toBe('conflict');
    expect((await call(won.who,'effect',{...won.i,reservationId:won.r.reservationId})).statusCode).toBe(403);expect(effects).toBe(0);
    const otherReq=input(),other=await call('c','admit',otherReq);expect(other.json().state).toBe('reserved');
    expect((await broker.settle(c,otherReq,other.json().reservationId,'no_dispatch')).state).toBe('no_dispatch');
    expect((await broker.settle(c,otherReq,other.json().reservationId,'no_dispatch')).state).toBe('no_dispatch');
    const same={...won.i,reservationId:won.r.reservationId};const results=await Promise.all([call(won.who,'effect',same,true),call(won.who,'effect',same,true)]);expect(results.filter(r=>r.json().state==='confirmed')).toHaveLength(1);expect(effects).toBe(1);
    const pending=input('connected_reviewed_write'),pr=await broker.reserve(a,pending);expect(pr.state).toBe('reserved');revoked.add(a.installationId);expect(await broker.beginDispatch(a,pending,pr.reservationId)).toBe(false);expect(effects).toBe(1);
    revoked.delete(a.installationId);expect((await broker.settle(a,pending,pr.reservationId,'unknown')).state).toBe('unknown');
    const restart=createLocalAccountAdmission(options);expect(await restart.initialize()).toBe(true);expect((await restart.reserve(a,pending)).priorState).toBe('unknown');expect(await restart.beginDispatch(a,pending,pr.reservationId)).toBe(false);
    expect((await restart.reserve(b,input())).reason).toBe('account_concurrent');
    await redis.del(prefix+'ready');const failover=createLocalAccountAdmission(options);expect(await failover.initialize()).toBe(false);expect((await failover.reserve(c,input())).state).toBe('denied');expect(effects).toBe(1);
   }finally{await app.close();}
 });
});
