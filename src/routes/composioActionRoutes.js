import { canonicalActionJSON } from '../services/composioActionPolicy.js';
import { REVIEW_HEADERS, renderExactReview } from '../services/composioActionReviewProof.js';

const route='/v2/composio/actions';
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const knownCodes=new Set(['ACTION_PRINCIPAL_REQUIRED','ACTION_PRINCIPAL_REVOKED','ACTION_POLICY_UNSUPPORTED','ACTION_INPUT_INVALID','ACTION_SCHEMA_UNAVAILABLE',
  'ACTION_SECURITY_UNAVAILABLE','ACTION_BINDING_MISMATCH','ACTION_REVIEW_ENROLLMENT_REQUIRED','ACTION_REVIEW_SESSION_REQUIRED','ACTION_REVIEW_UNAVAILABLE',
  'ACTION_REVIEW_PROOF_INVALID','ACTION_ALREADY_CLAIMED','ACTION_PREVIOUS_OUTCOME_PENDING','ACTION_OUTCOME_UNCONFIRMED','ACTION_KEY_MIGRATION_REQUIRED']);
const invalid=()=>Object.assign(new Error('ACTION_INPUT_INVALID'),{code:'ACTION_INPUT_INVALID'});
const err=code=>Object.assign(new Error(code),{code});
const escape=v=>String(v).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'","&#39;");
const only=(body,keys)=>body&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).every(x=>keys.includes(x))&&keys.every(x=>Object.hasOwn(body,x));
const actionId=request=>{const id=request.params?.actionId;if(!uuid.test(id??''))throw invalid();return id;};
const reviewScript=`'use strict';
const form=document.querySelector('[data-review-action]');
const notice=document.getElementById('review-status');
const encode=bytes=>btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
const decode=s=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
form.addEventListener('submit',async event=>{
  event.preventDefault();
  const button=form.querySelector('button'); button.disabled=true;
  try {
    const result=await navigator.credentials.get({publicKey:{challenge:decode(form.dataset.challenge),rpId:form.dataset.rpId,userVerification:'required',timeout:60000}});
    if(!result)throw Error();
    const r=result.response;
    const assertion={id:result.id,rawId:encode(result.rawId),type:result.type,response:{clientDataJSON:encode(r.clientDataJSON),authenticatorData:encode(r.authenticatorData),signature:encode(r.signature),userHandle:r.userHandle?encode(r.userHandle):null}};
    const response=await fetch(form.dataset.reviewAction,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-Review-CSRF':form.dataset.csrf},body:JSON.stringify({assertion})});
    if(!response.ok)throw Error();
    const status=await response.json();
    if(status.state!=='APPROVED')throw Error();
    notice.textContent='Approved. Return to AiMagic Flow to run this exact action.';
  } catch {notice.textContent='Approval could not be verified. No action was run here.';button.disabled=false;}
});
`;
const contextIdentity=ctx=>canonicalActionJSON([
  Object.fromEntries(['owner','sessionId','toolkit','accountId','connectionRevision','sessionPolicyFingerprint','accountLabel',...(ctx.provider.profileTool!==undefined?['profileTool','profileVersion','profileSchemaDigest']:[])].map(key=>[key,ctx.provider[key]])),
  Object.fromEntries(['tool','toolkit','risk','version','policyRevision','schemaDigest','argsDigest'].map(key=>[key,ctx.policy[key]])),
]);
const samePrincipal=(a,b)=>!!a&&!!b&&a.accountId===b.accountId&&a.installationId===b.installationId&&a.sessionEpoch===b.sessionEpoch&&a.product===b.product;
const statusFor=code=>['ACTION_PRINCIPAL_REQUIRED','ACTION_PRINCIPAL_REVOKED','ACTION_REVIEW_SESSION_REQUIRED','ACTION_REVIEW_PROOF_INVALID'].includes(code)?403:
  ['ACTION_REVIEW_ENROLLMENT_REQUIRED','ACTION_POLICY_UNSUPPORTED'].includes(code)?428:
  ['ACTION_INPUT_INVALID','ACTION_SCHEMA_UNAVAILABLE'].includes(code)?422:
  ['ACTION_SECURITY_UNAVAILABLE','ACTION_KEY_MIGRATION_REQUIRED'].includes(code)?503:409;

// Server-only adapters: strict native principal revalidation, independently
// authenticated review browser session, current canonical pinned provider proof,
// and one-shot invocation. There is no production default proof or enrollment.
export async function composioActionRoutes(fastify,{
  ledger,reviewOrigin,rpId,authorizeNative,authorizeBrowserReview,resolveActionContext,dispatchOnce
}={}) {
  let origin;
  try {const parsed=new URL(reviewOrigin);if(parsed.protocol==='https:'&&parsed.origin===reviewOrigin&&typeof rpId==='string'&&(parsed.hostname===rpId||parsed.hostname.endsWith('.'+rpId)))origin=parsed;}
  catch {}
  const configured=!!origin&&ledger&&[authorizeNative,authorizeBrowserReview,resolveActionContext,dispatchOnce].every(fn=>typeof fn==='function');
  const sendError=(reply,error)=>{
    const raw=error?.code||error?.message;
    const code=knownCodes.has(raw)?raw:'ACTION_SECURITY_UNAVAILABLE';
    return reply.code(statusFor(code)).send({code,error:'The connected action could not be safely authorized or confirmed.'});
  };
  fastify.addHook('preHandler',async(_request,reply)=>{
    for(const [k,v] of Object.entries(REVIEW_HEADERS))reply.header(k,v);
    if(!configured)return sendError(reply,err('ACTION_SECURITY_UNAVAILABLE'));
  });
  const run=fn=>async(request,reply)=>{try{return await fn(request,reply);}catch(e){return sendError(reply,e);}};
  async function native(request){
    if(typeof request.headers.authorization!=='string'||!/^Bearer [^\s]+$/.test(request.headers.authorization)||
        Object.hasOwn(request.query??{},'token')||request.user?.impersonated||request.user?.supportSession||request.user?.sessionClient==='admin-mobile')throw err('ACTION_PRINCIPAL_REQUIRED');
    const p=await authorizeNative(request);
    if(!p||!p.accountId||p.installationId!==p.sessionEpoch||p.product!=='flow')throw err('ACTION_PRINCIPAL_REQUIRED');
    return p;
  }
  async function browser(request,{post=false}={}){
    // The official review origin is independently configured. Never trust an
    // arbitrary forwarded host, a native authorization bearer, or query token.
    if(request.protocol!=='https'||request.headers.host!==origin.host||request.headers.authorization||
       Object.hasOwn(request.query??{},'token')||
       (post&&request.headers.origin!==origin.origin)||
       (request.headers['sec-fetch-site']&&request.headers['sec-fetch-site']!=='same-origin'&&!(request.method==='GET'&&request.headers['sec-fetch-site']==='none')))throw err('ACTION_REVIEW_SESSION_REQUIRED');
    const review=await authorizeBrowserReview(request);
    if(!review?.accountId||!review.browserSession||typeof review.csrf!=='string'||review.csrf.length<24)throw err('ACTION_REVIEW_SESSION_REQUIRED');
    if(post&&request.headers['x-review-csrf']!==review.csrf)throw err('ACTION_REVIEW_SESSION_REQUIRED');
    return review;
  }
  fastify.post(route+'/prepare',run(async(request,reply)=>{
    const principal=await native(request);
    if(!only(request.body,['clientActionId','tool','arguments'])||typeof request.body.tool!=='string')throw invalid();
    const ctx=await resolveActionContext({principal,tool:request.body.tool,args:request.body.arguments});
    const result=await ledger.prepare({principal,provider:ctx.provider,policy:ctx.policy,clientActionId:request.body.clientActionId});
    return reply.send({...result,...(result.state==='PROPOSED'&&{reviewUrl:origin.origin+route+'/review/'+result.actionId})});
  }));
  fastify.get(route+'/:actionId/status',run(async(request,reply)=>reply.send(await ledger.status({principal:await native(request),actionId:actionId(request)}))));
  fastify.post(route+'/:actionId/cancel',run(async(request,reply)=>{
    if(request.body!=null&&(!only(request.body,[])||Object.keys(request.body).length))throw invalid();
    return reply.send(await ledger.cancel({principal:await native(request),actionId:actionId(request)}));
  }));
  fastify.get(route+'/review-script.js',run(async(request,reply)=>{
    await browser(request);reply.type('application/javascript; charset=utf-8');return reply.send(reviewScript);
  }));
  fastify.get(route+'/review/:actionId',run(async(request,reply)=>{
    const b=await browser(request);const id=actionId(request);
    const principal=await ledger.resolveReviewPrincipal({accountId:b.accountId,actionId:id});
    const review=await ledger.inspectReview({principal,actionId:id,browserSession:b.browserSession,csrf:b.csrf});
    const form='<form data-review-action="'+route+'/review/'+id+'/approve" data-challenge="'+escape(review.challenge)+'" data-rp-id="'+escape(rpId)+'" data-csrf="'+escape(b.csrf)+'"><p>Approval uses your independently enrolled passkey.</p><button type="submit">Confirm exact action</button></form><p role="status" id="review-status"></p><script src="'+route+'/review-script.js" defer></script>';
    reply.header('Content-Security-Policy',"default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    reply.type('text/html; charset=utf-8');
    return reply.send(renderExactReview(review).replace('</html>',form+'</html>'));
  }));
  fastify.post(route+'/review/:actionId/approve',run(async(request,reply)=>{
    const b=await browser(request,{post:true});const id=actionId(request);
    if(!only(request.body,['assertion']))throw invalid();
    const principal=await ledger.resolveReviewPrincipal({accountId:b.accountId,actionId:id});
    return reply.send(await ledger.approve({principal,actionId:id,browserSession:b.browserSession,csrf:b.csrf,assertion:request.body.assertion}));
  }));
  fastify.post(route+'/:actionId/execute',run(async(request,reply)=>{
    if(request.body!=null&&(!only(request.body,[])||Object.keys(request.body).length))throw invalid();
    const principal=await native(request),id=actionId(request);
    const proposal=await ledger.executionProposal({principal,actionId:id});
    // Fresh server-owned target, provider metadata, version and policy; caller
    // cannot override args, provider account, nonce or reviewed schema.
    const ctx=await resolveActionContext({principal,tool:proposal.tool,args:proposal.args});
    const current=await native(request);
    if(!samePrincipal(current,principal))throw err('ACTION_PRINCIPAL_REQUIRED');
    const claim=await ledger.claim({principal,provider:ctx.provider,policy:ctx.policy,actionId:id});
    let outcome='outcome-unknown';
    // Any provider-side status, network error or thrown SDK invocation is
    // uncertain. Only this local preflight before calling the adapter may
    // indicate definitely not-dispatched. No retries at this boundary.
    let finalPrincipal,postClaimContext,dispatchProof;
    try{
      finalPrincipal=await native(request);
      if(samePrincipal(finalPrincipal,principal)&&!request.raw.aborted&&!reply.raw.destroyed){
        postClaimContext=await resolveActionContext({principal,tool:proposal.tool,args:proposal.args});
        if(contextIdentity(postClaimContext)!==contextIdentity(ctx))postClaimContext=null;
        finalPrincipal=await native(request);
        // No unrelated await after the last durable stage revocation check.
        if(postClaimContext&&samePrincipal(finalPrincipal,principal)&&typeof ledger.validateDispatchClaim==='function'){dispatchProof=await ledger.validateDispatchClaim({principal,actionId:id,claimNonce:claim.claimNonce});if(dispatchProof!==true&&dispatchProof?.ok!==true)postClaimContext=null;}
      }
    }catch{postClaimContext=null;}
    if(!postClaimContext||!samePrincipal(finalPrincipal,principal)||request.raw.aborted||reply.raw.destroyed||typeof ledger.validateDispatchDeadline==='function'&&ledger.validateDispatchDeadline(claim,dispatchProof)!==true)outcome='broker-preflight-not-dispatched';
    else {
      try {
        const result=await dispatchOnce({principal,context:postClaimContext,claim});
        if(result?.verifiedCompleted===true)outcome='verified-completed';
      }catch{}
    }
    const settled=await ledger.settle({principal,actionId:id,claimNonce:claim.claimNonce,outcome});
    return reply.code(settled.state==='SUCCEEDED'?200:409).send(settled);
  }));
}
