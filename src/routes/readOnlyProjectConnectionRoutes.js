
import { READONLY_CONNECT_BASE as BASE, CONNECT_CALLBACK_COOKIE, verifyReadOnlyConnectIngress,
  isReadOnlyProjectConnection } from '../services/readOnlyProjectConnection.js';

const token=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{43}$/.test(v)&&Buffer.from(v,'base64url').toString('base64url')===v;
const exact=(v,keys)=>v&&typeof v==='object'&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const headers=Object.freeze({'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer',
  'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY',
  'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});
const escape=v=>String(v).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'","&#39;");
const deny=reply=>reply.code(403).send({state:'unavailable'});
const render=(reply,title,body)=>reply.type('text/html; charset=utf-8').send('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>'+escape(title)+'</title></head><body><main><h1>'+escape(title)+'</h1>'+body+'</main></body></html>');
const form=(reply,title,path,r)=>render(reply,title,'<p>Only continue if you are connecting your own '+escape(r.toolkit)+' account to AiMagic for read-only actions.</p><form method="post" action="'+escape(path)+'"><input type="hidden" name="nonce" value="'+escape(r.nonce)+'"><input type="hidden" name="csrf" value="'+escape(r.csrf)+'"><button type="submit">Continue</button></form>');

export async function readOnlyProjectConnectionBrowserRoutes(fastify,{connection}={}){
 const ready=isReadOnlyProjectConnection(connection)&&fastify.initialConfig.disableRequestLogging===true;
 const origin=connection?.config?.origin;
 if(!fastify.hasContentTypeParser('application/x-www-form-urlencoded'))fastify.addContentTypeParser('application/x-www-form-urlencoded',{parseAs:'string',bodyLimit:1024},(_req,raw,done)=>{
  try{const p=new URLSearchParams(raw);if([...p.keys()].length!==2||p.getAll('nonce').length!==1||p.getAll('csrf').length!==1)return done(Error('Invalid form'));
   done(null,{nonce:p.get('nonce'),csrf:p.get('csrf')});}catch{return done(Error('Invalid form'));}
 });
 fastify.setErrorHandler((_error,_request,reply)=>reply.code(503).send({state:'unavailable'}));
 fastify.addHook('onRequest',async(req,reply)=>{
  for(const [k,v]of Object.entries(headers))reply.header(k,v);
  if(!ready)return reply.code(503).send({state:'unavailable'});
  if(!verifyReadOnlyConnectIngress(req,connection.config))return deny(reply);
 });
 const route={logLevel:'silent',bodyLimit:2048};
 const sameOrigin=(req,post)=>!Object.keys(req.query??{}).length&&!req.headers.authorization&&
  (!req.headers['sec-fetch-site']||req.headers['sec-fetch-site']==='same-origin'||!post&&req.headers['sec-fetch-site']==='none')&&
  (!post||req.headers.origin===origin);
 fastify.get(BASE+'/setup/:handle',route,async(req,reply)=>{
  if(!sameOrigin(req,false)||!token(req.params.handle))return deny(reply);
  const r=await connection.setupGet(req,req.params.handle);
  if(r.state==='browser_auth_required')return reply.code(303).header('Location',BASE+'/browser-auth/'+req.params.handle).send();
  if(r.state!=='setup_bound')return deny(reply);
  return form(reply,'Confirm app connection',BASE+'/setup/'+req.params.handle,r);
 });
 fastify.post(BASE+'/setup/:handle',route,async(req,reply)=>{
  if(!sameOrigin(req,true)||!token(req.params.handle)||!exact(req.body,['nonce','csrf']))return deny(reply);
  const r=await connection.setupPost(req,req.params.handle,req.body);
  if(r.state!=='link_issued'||typeof r.redirectUrl!=='string'||!token(r.browserContinuation))return deny(reply);
  // Lax ONLY for opaque callback correlation; independently authenticated
  // app-browser cookie stays Strict. No activation on a cross-site GET.
  return reply.code(303).header('Set-Cookie',CONNECT_CALLBACK_COOKIE+'='+r.browserContinuation+'; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=600')
    .header('Location',r.redirectUrl).send();
 });
 fastify.get(BASE+'/callback',route,async(req,reply)=>{
  if(req.headers.authorization||!exact(req.query,['session_uri'])||typeof req.query.session_uri!=='string')return deny(reply);
  const r=await connection.stageCallback(req,req.query.session_uri);
  return r.state==='staged'&&token(r.continuation)?reply.code(303).header('Location',BASE+'/callback/landing/'+r.continuation).send():deny(reply);
 });
 fastify.get(BASE+'/callback/landing/:handle',route,async(req,reply)=>{
  if(req.headers.authorization||Object.keys(req.query??{}).length||!token(req.params.handle))return deny(reply);
  return render(reply,'Return to secure app setup','<p>Continue in the same browser where you signed in.</p><a href="'+escape(BASE+'/callback/continue/'+req.params.handle)+'">Continue to verification</a>');
 });
 fastify.get(BASE+'/callback/continue/:handle',route,async(req,reply)=>{
  if(!sameOrigin(req,false)||!token(req.params.handle))return deny(reply);
  const r=await connection.callbackGet(req,req.params.handle);
  return r.state==='callback_bound'?form(reply,'Verify app connection',BASE+'/callback/continue/'+req.params.handle,r):deny(reply);
 });
 fastify.post(BASE+'/callback/continue/:handle',route,async(req,reply)=>{
  if(!sameOrigin(req,true)||!token(req.params.handle)||!exact(req.body,['nonce','csrf']))return deny(reply);
  const r=await connection.confirm(req,req.params.handle,req.body);
  if(r.state!=='verified_active')return reply.code(409).send({state:'unconfirmed'});
  reply.header('Set-Cookie',CONNECT_CALLBACK_COOKIE+'=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  return render(reply,'Connection verified','<p>Return to AiMagic and refresh this app. Connected-app writes still require independent review.</p>');
 });
}
