import { CONNECTION_CALLBACK_PATH, CALLBACK_CORRELATION, exactCallbackOrigin, validConnectionPrincipal } from './composioConnectionAttempts.js';

const ROUTE=CONNECTION_CALLBACK_PATH+':correlation';
const same=(a,b)=>validConnectionPrincipal(a)&&validConnectionPrincipal(b)&&
  ['owner','accountId','installationId','sessionEpoch','product'].every(k=>a[k]===b[k]);
const escape=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'","&#39;");
const deny=reply=>reply.code(403).send({code:'COMPOSIO_CALLBACK_UNVERIFIED',error:'Connection verification is unavailable.'});
const headers=Object.freeze({'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',
  'X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});
const html=(reply,content)=>reply.type('text/html; charset=utf-8').send('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>AiMagic connection verification</title></head><body><main>'+content+'</main></body></html>');
const csrfValid=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{24,256}$/.test(value);

/**
 * Provider redirects to an unprivileged landing. SameSite=Strict review
 * cookies may not accompany a cross-site redirect. Only a fresh same-origin
 * browser interaction can verify exact independently authenticated ownership.
 */
export async function composioConnectionCallbackRoutes(fastify,{broker,callbackOrigin,authorizeBrowserCallback,reauthorizeInstallation,resolveProvider,ensureReady}={}){
  const origin=exactCallbackOrigin(callbackOrigin);
  const configured=!!origin&&broker&&['callbackTarget','completeCallback'].every(k=>typeof broker[k]==='function')&&
    [authorizeBrowserCallback,reauthorizeInstallation,resolveProvider,ensureReady].every(fn=>typeof fn==='function');
  if(!fastify.hasContentTypeParser('application/x-www-form-urlencoded'))fastify.addContentTypeParser('application/x-www-form-urlencoded',{parseAs:'string',bodyLimit:4096},(_request,body,done)=>{
    try{
      const params=new URLSearchParams(body);
      if([...params.keys()].length!==1||params.getAll('csrf').length!==1)return done(Object.assign(Error('Invalid form'),{statusCode:400}));
      done(null,{csrf:params.get('csrf')});
    }catch{return done(Object.assign(Error('Invalid form'),{statusCode:400}));}
  });
  fastify.addHook('preHandler',async(request,reply)=>{
    for(const [key,value]of Object.entries(headers))reply.header(key,value);
    if(!configured)return reply.code(503).send({code:'COMPOSIO_CONNECTION_VERIFIER_REQUIRED'});
    // Only actual trusted HTTPS ingress, never arbitrary forwarded headers.
    if(request.protocol!=='https'||request.headers.host!==new URL(origin).host||request.headers.authorization||
      Object.hasOwn(request.query??{},'token')||!CALLBACK_CORRELATION.test(request.params?.correlation??''))return deny(reply);
  });
  fastify.get(ROUTE,async(request,reply)=>{
    // No private lookup, cookie reliance or provider query data on the redirect.
    const path=CONNECTION_CALLBACK_PATH+request.params.correlation+'/confirm';
    return html(reply,'<h1>Verify your connected app</h1><p>Return to your independently authenticated AiMagic review session to confirm the exact connection.</p><a href="'+escape(path)+'">Continue to verification</a>');
  });
  function sameOrigin(request,post){
    const site=request.headers['sec-fetch-site'];
    return !Object.keys(request.query??{}).length&&(!site||site==='same-origin'||(!post&&site==='none'))&&
      (!post||request.headers.origin===origin);
  }
  async function authority(request,target,post,csrf){
    const a=await authorizeBrowserCallback(request,{origin,phase:post?'post':'get',principal:target.principal,...(post&&{csrf})});
    if(!same(a?.principal,target.principal)||a.verifiedBrowserAccountId!==target.principal.accountId||!csrfValid(a.csrfToken)||
      (post&&a.csrfToken!==csrf))return null;
    const live=await reauthorizeInstallation(target.principal);
    if(!same(live,target.principal))return null;
    return {principal:target.principal,verifiedBrowserAccountId:a.verifiedBrowserAccountId,csrfToken:a.csrfToken};
  }
  fastify.get(ROUTE+'/confirm',async(request,reply)=>{
    if(!sameOrigin(request,false))return deny(reply);
    try{
      if(!await ensureReady())return deny(reply);
      const target=await broker.callbackTarget(request.params.correlation);
      if(!target)return deny(reply);
      const proof=await authority(request,target,false);
      if(!proof)return deny(reply);
      if(target.state==='verified_active')return html(reply,'<h1>Connection verified</h1><p>Return to AiMagic and refresh the same app.</p>');
      if(target.state!=='callback_ready')return html(reply,'<h1>Connection not confirmed</h1><p>Check the exact attempt in AiMagic. Do not start another link.</p>');
      const path=CONNECTION_CALLBACK_PATH+request.params.correlation+'/confirm';
      return html(reply,'<h1>Confirm connected app</h1><p>Verify the connection from your independently authenticated AiMagic account. This does not create another provider connection.</p><form method="post" action="'+escape(path)+'"><input type="hidden" name="csrf" value="'+escape(proof.csrfToken)+'"><button type="submit">Verify this connection</button></form>');
    }catch{return deny(reply);}
  });
  fastify.post(ROUTE+'/confirm',async(request,reply)=>{
    if(!sameOrigin(request,true)||!request.body||Object.keys(request.body).length!==1||!csrfValid(request.body.csrf))return deny(reply);
    try{
      if(!await ensureReady())return deny(reply);
      const correlation=request.params.correlation,target=await broker.callbackTarget(correlation);
      if(!target||!await authority(request,target,true,request.body.csrf))return deny(reply);
      const result=await broker.completeCallback({principal:target.principal,toolkit:target.toolkit,attemptId:target.attemptId,correlation,
        verify:resolveProvider,reauthorize:()=>authority(request,target,true,request.body.csrf)});
      if(result.state==='verified_active')return html(reply,'<h1>Connection verified</h1><p>Return to AiMagic and refresh the same app.</p>');
      if(result.state==='not_found')return deny(reply);
      return reply.code(409).send({code:'COMPOSIO_CALLBACK_UNCONFIRMED',error:'Connection could not be verified. Check the same attempt; do not reconnect.'});
    }catch{return deny(reply);}
  });
}
