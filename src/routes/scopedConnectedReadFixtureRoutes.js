import {verifiedUsagePrincipal} from '../auth/usageIdentity.js';
import {G2_LIMITS,canonicalG2} from '../services/scopedConnectedReadPolicy.js';
const routes=Object.freeze({prepare:'/v1/g2-fixture/read/prepare',execute:'/v1/g2-fixture/read/execute',receipt:'/v1/g2-fixture/read/receipt'});
// Explicit local harness plugin, never mounted in the normal server.
export async function g2ScopedReadFixtureRoutes(fastify,{broker,validateIdentity}={}){
 for(const [method,path] of Object.entries(routes))fastify.post(path,{bodyLimit:G2_LIMITS.argsBytes+1024},async(request,reply)=>{
  reply.header('Cache-Control','no-store');const deny=(code,status)=>reply.code(status).send({code});
  if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.raw?.socket?.remoteAddress))return deny('G2_UNAVAILABLE',403);
  if(!broker||typeof broker[method]!=='function'||typeof broker.canPublish!=='function')return deny('G2_UNAVAILABLE',503);
  if(Object.keys(request.query??{}).length)return deny('G2_INVALID',400);let wire;try{wire=canonicalG2(request.body,G2_LIMITS.argsBytes+1024);}catch{return deny('G2_INVALID',400);}
  const currentPrincipal=()=>verifiedUsagePrincipal(request,validateIdentity);const principal=await currentPrincipal().catch(()=>null);if(!principal||principal.product!=='flow')return deny('G2_IDENTITY_REQUIRED',401);
  const controller=new AbortController(),abort=()=>controller.abort();request.raw?.once('aborted',abort);reply.raw?.once('close',()=>{if(!reply.raw.writableEnded)abort();});const signal=controller.signal;
  try{const result=await broker[method](principal,wire,{currentPrincipal,signal});if(!await broker.canPublish(principal,wire,result,{currentPrincipal,signal}))return deny('G2_IDENTITY_CHANGED',401);return result==='UNKNOWN'?reply.type('application/json').send(JSON.stringify(result)):result;}
  catch(e){return deny(e?.g2Code??'G2_UNKNOWN',e?.g2Code?e.status:503);}finally{request.raw?.removeListener('aborted',abort);}
 });
}
