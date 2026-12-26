import {types} from 'node:util';
import {config} from '../config.js';
import {isProjectVerifierConnectionCapability,PROJECT_LINK_COOKIE} from './composioProjectVerifier.js';
import {COMPOSIO_PROJECT_METADATA} from './composioProviderRegistry.js';
import {isProductionProjectBootstrap} from '../services/productionProjectBootstrap.js';

const BASE='/v3/composio/project-verifier';
const token=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{43}$/.test(v)&&Buffer.from(v,'base64url').toString('base64url')===v;
const exact=(value,keys)=>!!value&&typeof value==='object'&&!types.isProxy(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
const common=Object.freeze({'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});
const escape=v=>String(v).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
const denied=reply=>reply.code(403).send({state:'unavailable'});
const unavailable=reply=>reply.code(503).send({state:'unavailable'});
const render=(reply,title,body)=>reply.type('text/html; charset=utf-8').send('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>'+escape(title)+'</title></head><body><main><h1>'+escape(title)+'</h1>'+body+'</main></body></html>');
const form=(reply,title,path,r)=>render(reply,title,'<p>Review '+escape(r.toolkit)+' and continue only if this is your connection.</p><form method="post" action="'+escape(path)+'"><input type="hidden" name="nonce" value="'+escape(r.nonce)+'"><input type="hidden" name="csrf" value="'+escape(r.csrf)+'"><button type="submit">Continue</button></form>');

/** Unmounted local fixture entry point. A real ingress must independently
 * disable raw request-target logging before provider callback configuration.
 */
export async function composioProjectVerifierRoutes(fastify,{capability,authorizeNative,resolveNativeSession}={}){
 const origin=capability?.trust?.descriptor?.reviewOrigin;
 const available=isProjectVerifierConnectionCapability(capability)&&!!origin&&capability.trust.isCurrent()&&fastify.initialConfig.disableRequestLogging===true&&[authorizeNative,resolveNativeSession].every(fn=>typeof fn==='function');
 if(!fastify.hasContentTypeParser('application/x-www-form-urlencoded'))fastify.addContentTypeParser('application/x-www-form-urlencoded',{parseAs:'string',bodyLimit:1024},(_req,raw,done)=>{try{const p=new URLSearchParams(raw);if([...p.keys()].length!==2||p.getAll('nonce').length!==1||p.getAll('csrf').length!==1)return done(Object.assign(Error('Invalid form'),{statusCode:400}));done(null,{nonce:p.get('nonce'),csrf:p.get('csrf')});}catch{return done(Object.assign(Error('Invalid form'),{statusCode:400}));}});
 fastify.setErrorHandler((_error,_request,reply)=>unavailable(reply));
 fastify.addHook('preHandler',async(req,reply)=>{
  for(const [k,v]of Object.entries(common))reply.header(k,v);
  if(!available||!capability.trust.isCurrent())return unavailable(reply);
  // No forwarding/header spoof, untrusted proxy termination or ambient bearer.
  if(req.raw.socket?.encrypted!==true||!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.raw.socket?.remoteAddress)||req.protocol!=='https'||req.headers.host!==new URL(origin).host||['forwarded','x-forwarded-host','x-forwarded-proto'].some(k=>Object.hasOwn(req.headers,k)))return denied(reply);
 });
 const route={logLevel:'silent',bodyLimit:2048};
 const sameOrigin=(req,post)=>!Object.keys(req.query??{}).length&&!req.headers.authorization&&(!req.headers['sec-fetch-site']||req.headers['sec-fetch-site']==='same-origin'||!post&&req.headers['sec-fetch-site']==='none')&&(!post||req.headers.origin===origin);
 const native=async req=>{if(req.headers.cookie||!/^Bearer [^\s]+$/.test(req.headers.authorization??'')||Object.keys(req.query??{}).length)return null;return authorizeNative(req);};
 fastify.post(BASE+'/start',route,async(req,reply)=>{
  if(!exact(req.body,['toolkit','clientRequestId']))return denied(reply);
  const principal=await native(req);if(!principal)return denied(reply);
  const session=await resolveNativeSession(principal,req.body.toolkit);
  if(!exact(session,['sessionId','sessionPolicyFingerprint']))return unavailable(reply);
  return capability.start({principal,toolkit:req.body.toolkit,clientRequestId:req.body.clientRequestId,...session});
 });
 fastify.get(BASE+'/status/:attemptId',route,async(req,reply)=>{
  const principal=await native(req);if(!principal)return denied(reply);
  return capability.status({principal,attemptId:req.params.attemptId});
 });
 fastify.get(BASE+'/setup/:handle',route,async(req,reply)=>{
  if(!sameOrigin(req,false)||!token(req.params.handle))return denied(reply);
  const r=await capability.setupGet(req,req.params.handle);if(r.state!=='setup_bound')return denied(reply);
  return form(reply,'Confirm app setup',BASE+'/setup/'+req.params.handle,r);
 });
 fastify.post(BASE+'/setup/:handle',route,async(req,reply)=>{
  if(!sameOrigin(req,true)||!token(req.params.handle)||!exact(req.body,['nonce','csrf']))return denied(reply);
  const r=await capability.setupPost(req,req.params.handle,req.body);
  if(r.state!=='link_issued'||typeof r.redirectUrl!=='string'||!token(r.browserContinuation))return denied(reply);
  // The browser receives the hosted link only after exact pre-link proof.
  // No provider link is returned to the native start/status endpoint.
  return reply.code(303).header('Set-Cookie',PROJECT_LINK_COOKIE+'='+r.browserContinuation+'; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=600').header('Location',r.redirectUrl).send();
 });
 fastify.get(BASE+'/callback',route,async(req,reply)=>{
  if(req.headers.authorization||!exact(req.query,['session_uri'])||typeof req.query.session_uri!=='string')return denied(reply);
  const staged=await capability.stageCallback(req.query.session_uri);
  if(staged.state!=='staged'||!token(staged.continuation))return denied(reply);
  return reply.code(303).header('Location',BASE+'/callback/landing/'+staged.continuation).send();
 });
 // SameSite=Strict cookies need not accompany a cross-site redirect chain.
 // The clean landing is deliberately unprivileged; a user click begins a new
 // same-origin navigation before any pending-attempt lookup or authorization.
 fastify.get(BASE+'/callback/landing/:handle',route,async(req,reply)=>{
  if(req.headers.authorization||Object.keys(req.query??{}).length||!token(req.params.handle))return denied(reply);
  return render(reply,'Return to secure app setup','<p>Continue from the same browser that started app setup.</p><a href="'+escape(BASE+'/callback/continue/'+req.params.handle)+'">Continue to verification</a>');
 });
 fastify.get(BASE+'/callback/continue/:handle',route,async(req,reply)=>{
  if(!sameOrigin(req,false)||!token(req.params.handle))return denied(reply);
  const r=await capability.callbackGet(req,req.params.handle);if(r.state!=='callback_bound')return denied(reply);
  return form(reply,'Verify app connection',BASE+'/callback/continue/'+req.params.handle,r);
 });
 fastify.post(BASE+'/callback/continue/:handle',route,async(req,reply)=>{
  if(!sameOrigin(req,true)||!token(req.params.handle)||!exact(req.body,['nonce','csrf']))return denied(reply);
  const r=await capability.confirm(req,req.params.handle,req.body);
  if(r.state!=='verified_active')return reply.code(409).send({state:'unconfirmed'});
  reply.header('Set-Cookie',PROJECT_LINK_COOKIE+'=; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  return render(reply,'Connection verified','<p>Return to AiMagic and refresh this app.</p>');
 });
}

function exactHttpsOrigin(value){
 if(typeof value!=='string'||!value)return null;
 try{
  const u=new URL(value);
  if(u.protocol!=='https:'||u.username||u.password||u.pathname!=='/'||u.search||u.hash)return null;
  return u.origin===value?u.origin:null;
 }catch{return null;}
}

function verifyProductionTls(req,expectedOrigin,trustProxyTls){
 const expectedHost=new URL(expectedOrigin).host;
 if(req.headers.host!==expectedHost)return false;
 // A client-supplied forwarding header is not TLS provenance. The Render
 // adapter requires an independently verified trusted ingress implementation;
 // an environment flag alone cannot turn it on.
 if(trustProxyTls===true)return false;
 if(['forwarded','x-forwarded-host','x-forwarded-proto'].some(k=>Object.hasOwn(req.headers,k)))return false;
 return req.raw.socket?.encrypted===true&&req.protocol==='https';
}

function ensureFormParser(fastify){
 if(!fastify.hasContentTypeParser('application/x-www-form-urlencoded'))fastify.addContentTypeParser('application/x-www-form-urlencoded',{parseAs:'string',bodyLimit:1024},(_req,raw,done)=>{try{const p=new URLSearchParams(raw);if([...p.keys()].length!==2||p.getAll('nonce').length!==1||p.getAll('csrf').length!==1)return done(Object.assign(Error('Invalid form'),{statusCode:400}));done(null,{nonce:p.get('nonce'),csrf:p.get('csrf')});}catch{return done(Object.assign(Error('Invalid form'),{statusCode:400}));}});
}

/** Guarded production mount for /v3/composio/project-verifier/*.
 * Fails closed with 503 { state: 'unavailable' } and strict no-store /
 * no-referrer headers until ALL genuine production prerequisites are present:
 * - explicit enablement flag
 * - verified ProjectVerifier capability with current trust descriptor
 * - exact HTTPS reviewOrigin matching configured origin
 * - distinct exact HTTPS authorityIssuer and expected projectId binding
 * - authorizeNative, resolveNativeSession, and verifyExternalReviewAuthority
 * - request logging disabled on the Fastify instance
 * Never falls back to legacy routes or fixture keys.
 */
export async function projectVerifierCapabilityRoutes(fastify,options={}){
 const {
  enabled=config.composioProjectVerifierEnabled,
  expectedOrigin=config.composioProjectVerifierOrigin,
  expectedProjectId=config.composioProjectVerifierProjectId||COMPOSIO_PROJECT_METADATA.projectId,
  trustProxyTls=config.composioProjectVerifierTrustProxyTls,
  bootstrap,
  capability,
  authorizeNative,
  resolveNativeSession,
  verifyExternalReviewAuthority,
 }=options??{};
 const desc=capability?.trust?.descriptor;
 const origin=exactHttpsOrigin(desc?.reviewOrigin);
 const configuredOrigin=exactHttpsOrigin(expectedOrigin);
 const issuer=exactHttpsOrigin(desc?.authorityIssuer);
 const ready=
  enabled===true&&
  isProductionProjectBootstrap(bootstrap)&&
  desc?.realm==='production'&&
  desc===bootstrap.descriptor&&
  trustProxyTls===false&&
  isProjectVerifierConnectionCapability(capability)&&
  capability.trust.isCurrent()&&
  !!origin&&!!configuredOrigin&&origin===configuredOrigin&&
  !!issuer&&issuer!==origin&&
  desc?.projectId===expectedProjectId&&
  fastify.initialConfig.disableRequestLogging===true&&
  [authorizeNative,resolveNativeSession,verifyExternalReviewAuthority].every(fn=>typeof fn==='function');
 const route={logLevel:'silent',bodyLimit:2048};
 if(!ready){
  const handler=async(_req,reply)=>{
   for(const [k,v]of Object.entries(common))reply.header(k,v);
   return unavailable(reply);
  };
  fastify.all(BASE,route,handler);
  fastify.all(BASE+'/*',route,handler);
  return;
 }
 ensureFormParser(fastify);
 fastify.setErrorHandler((_error,_request,reply)=>unavailable(reply));
 fastify.addHook('preHandler',async(req,reply)=>{
  for(const [k,v]of Object.entries(common))reply.header(k,v);
  if(!capability.trust.isCurrent())return unavailable(reply);
  if(!verifyProductionTls(req,origin,trustProxyTls))return denied(reply);
 });
 const sameOrigin=(req,post)=>!Object.keys(req.query??{}).length&&!req.headers.authorization&&(!req.headers['sec-fetch-site']||req.headers['sec-fetch-site']==='same-origin'||!post&&req.headers['sec-fetch-site']==='none')&&(!post||req.headers.origin===origin);
 const native=async req=>{if(req.headers.cookie||!/^Bearer [^\s]+$/.test(req.headers.authorization??'')||Object.keys(req.query??{}).length)return null;return authorizeNative(req);};
 const externalApproved=async(req,context)=>{try{return await verifyExternalReviewAuthority(req,context)===true;}catch{return false;}};
 fastify.post(BASE+'/start',route,async(req,reply)=>{
  if(!exact(req.body,['toolkit','clientRequestId']))return denied(reply);
  const principal=await native(req);if(!principal)return denied(reply);
  const session=await resolveNativeSession(principal,req.body.toolkit);
  if(!exact(session,['sessionId','sessionPolicyFingerprint']))return unavailable(reply);
  return capability.start({principal,toolkit:req.body.toolkit,clientRequestId:req.body.clientRequestId,...session});
 });
 fastify.get(BASE+'/status/:attemptId',route,async(req,reply)=>{
  const principal=await native(req);if(!principal)return denied(reply);
  return capability.status({principal,attemptId:req.params.attemptId});
 });
 fastify.get(BASE+'/setup/:handle',route,async(req,reply)=>{
  if(!sameOrigin(req,false)||!token(req.params.handle))return denied(reply);
  const r=await capability.setupGet(req,req.params.handle);if(r.state!=='setup_bound')return denied(reply);
  return form(reply,'Confirm app setup',BASE+'/setup/'+req.params.handle,r);
 });
 fastify.post(BASE+'/setup/:handle',route,async(req,reply)=>{
  if(!sameOrigin(req,true)||!token(req.params.handle)||!exact(req.body,['nonce','csrf']))return denied(reply);
  if(!await externalApproved(req,{phase:'setup-post',handle:req.params.handle}))return denied(reply);
  const r=await capability.setupPost(req,req.params.handle,req.body);
  if(r.state!=='link_issued'||typeof r.redirectUrl!=='string'||!token(r.browserContinuation))return denied(reply);
  return reply.code(303).header('Set-Cookie',PROJECT_LINK_COOKIE+'='+r.browserContinuation+'; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=600').header('Location',r.redirectUrl).send();
 });
 fastify.get(BASE+'/callback',route,async(req,reply)=>{
  if(req.headers.authorization||!exact(req.query,['session_uri'])||typeof req.query.session_uri!=='string')return denied(reply);
  const staged=await capability.stageCallback(req.query.session_uri);
  if(staged.state!=='staged'||!token(staged.continuation))return denied(reply);
  return reply.code(303).header('Location',BASE+'/callback/landing/'+staged.continuation).send();
 });
 fastify.get(BASE+'/callback/landing/:handle',route,async(req,reply)=>{
  if(req.headers.authorization||Object.keys(req.query??{}).length||!token(req.params.handle))return denied(reply);
  return render(reply,'Return to secure app setup','<p>Continue from the same browser that started app setup.</p><a href="'+escape(BASE+'/callback/continue/'+req.params.handle)+'">Continue to verification</a>');
 });
 fastify.get(BASE+'/callback/continue/:handle',route,async(req,reply)=>{
  if(!sameOrigin(req,false)||!token(req.params.handle))return denied(reply);
  const r=await capability.callbackGet(req,req.params.handle);if(r.state!=='callback_bound')return denied(reply);
  return form(reply,'Verify app connection',BASE+'/callback/continue/'+req.params.handle,r);
 });
 fastify.post(BASE+'/callback/continue/:handle',route,async(req,reply)=>{
  if(!sameOrigin(req,true)||!token(req.params.handle)||!exact(req.body,['nonce','csrf']))return denied(reply);
  if(!await externalApproved(req,{phase:'callback-post',handle:req.params.handle}))return denied(reply);
  const r=await capability.confirm(req,req.params.handle,req.body);
  if(r.state!=='verified_active')return reply.code(409).send({state:'unconfirmed'});
  reply.header('Set-Cookie',PROJECT_LINK_COOKIE+'=; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  return render(reply,'Connection verified','<p>Return to AiMagic and refresh this app.</p>');
 });
}
