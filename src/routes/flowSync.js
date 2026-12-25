import {verifiedUsagePrincipal} from '../auth/usageIdentity.js';
import {SYNC_LIMITS,SYNC_PATHS,validateRequest} from '../sync/flowSyncWire.js';

// Intentionally absent from production server registration. Local synthetic
// harnesses inject a proven local store; absent capability denies before I/O.
export async function flowSyncFixtureRoutes(fastify,{store,validateIdentity}={}){
 for(const path of SYNC_PATHS)fastify.post(path,{bodyLimit:SYNC_LIMITS.batchBytes+4096},async(request,reply)=>{
  reply.header('Cache-Control','no-store');
  const deny=(code,status)=>reply.code(status).send({code});
  if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.raw?.socket?.remoteAddress))return deny('SYNC_UNAVAILABLE',403);
  if(!store||typeof store.execute!=='function'||typeof store.canPublish!=='function')return deny('SYNC_UNAVAILABLE',503);
  const wire=request.body;if(!validateRequest(wire)||wire[0][2]!==path||Object.keys(request.query??{}).length)return deny('SYNC_INVALID',400);
  const principal=await verifiedUsagePrincipal(request,validateIdentity).catch(()=>null);
  if(!principal||principal.product!=='flow'||principal.accountId!==wire[0][3][1]||principal.installationId!==wire[0][4])return deny('SYNC_IDENTITY_REQUIRED',401);
  try{
   const result=await store.execute(principal,wire);
   const current=await verifiedUsagePrincipal(request,validateIdentity).catch(()=>null);
   if(!current||current.accountId!==principal.accountId||current.installationId!==principal.installationId||current.product!==principal.product||!await store.canPublish(current,wire,result))return deny('SYNC_IDENTITY_CHANGED',401);
   return result==='UNKNOWN'?reply.type('application/json').send(JSON.stringify(result)):result;
  }catch(e){return deny(e?.syncCode??'SYNC_UNKNOWN',e?.syncCode?e.status:503);}
 });
}
