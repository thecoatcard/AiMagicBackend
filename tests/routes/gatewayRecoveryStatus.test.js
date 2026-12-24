import Fastify from 'fastify';
import { describe,it,expect,vi } from 'vitest';
import { gatewayStatusRoutes } from '../../src/routes/gatewayStatus.js';
const ACCOUNT='a'.repeat(24),KEY='4aa9d5fc-1ce8-4c12-9a93-a11d2a0ad00f',DIGEST='b'.repeat(64);
const REQUEST='7eb7fae2-ad22-4106-831a-8a4945814aa2';
const principal={valid:true,verifiedAccountId:ACCOUNT,accountId:ACCOUNT,email:'fixture@example.invalid',installationId:'fixture-install',product:'flow'};
async function make({live=principal,user=principal,record=null}={}){
 const app=Fastify(),lookup=vi.fn(async()=>record),validate=vi.fn(async()=>live);
 app.addHook('onRequest',async req=>{req.user={...user,sessionVersion:'v2'};});
 await app.register(gatewayStatusRoutes,{validateRecoveryIdentity:validate,readRecoveryStatus:lookup});
 const request=(headers={})=>app.inject({method:'GET',url:'/v2/ai/recovery/status',headers:{authorization:'Bearer fixture-token','idempotency-key':KEY,'x-flow-request-digest':DIGEST,...headers}});
 return {app,lookup,validate,request};
}
describe('bound metadata-only gateway recovery status',()=>{
 it('returns exact owner/install/key/digest scoped metadata, never a fabricated output',async()=>{
  const f=await make({record:{version:1,request_id:REQUEST,operation:'flow_chat',state:'SUCCEEDED',usage:null,output_proof:null,created_at:new Date(),updated_at:new Date()}});
  try{const r=await f.request();expect(r.statusCode).toBe(200);expect(r.json()).toMatchObject({version:1,state:'SUCCEEDED',output_proof:null});expect(r.headers['cache-control']).toBe('no-store');
  expect(f.lookup).toHaveBeenCalledExactlyOnceWith({accountId:ACCOUNT,accountEmail:principal.email,installationId:principal.installationId,product:'flow',idempotencyKey:KEY,payloadDigest:DIGEST,requestId:null});}finally{await f.app.close();}
 });
 it('denies unbound or changed account, install, product and impersonation before any lookup',async()=>{
  for(const options of [{live:{...principal,verifiedAccountId:null}},{live:{...principal,accountId:'c'.repeat(24),verifiedAccountId:'c'.repeat(24)}},{live:{...principal,installationId:'different'}},{live:{...principal,product:'web'}},{user:{...principal,impersonated:true}}]){
   const f=await make(options);try{expect((await f.request()).statusCode).toBe(403);expect(f.lookup).not.toHaveBeenCalled();}finally{await f.app.close();}
  }
 });
 it('missing record is ambiguous (not proof of non-dispatch); malformed key/digest never read',async()=>{
  const f=await make();try{const r=await f.request();expect(r.statusCode).toBe(404);expect(r.json().code).toBe('RECOVERY_UNAVAILABLE');
   expect((await f.request({'x-flow-request-digest':'bad'})).statusCode).toBe(400);expect(f.lookup).toHaveBeenCalledTimes(1);
  }finally{await f.app.close();}
 });
});
