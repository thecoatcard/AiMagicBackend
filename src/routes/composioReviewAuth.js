import { REVIEW_HEADERS } from '../services/composioActionReviewProof.js';
const base='/v2/composio/review-auth';
export const REVIEW_AUTH_BASE=base;
const FLOW_COOKIE='__Host-aimagic-review-flow',SESSION_COOKIE='__Host-aimagic-review';
const cookieToken=/^[A-Za-z0-9_-]{43}$/;
const only=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const rejected=()=>Object.assign(new Error('ACTION_REVIEW_SESSION_REQUIRED'),{code:'ACTION_REVIEW_SESSION_REQUIRED'});
const readCookie=(request,name)=>{const raw=request.headers.cookie;if(typeof raw!=='string'||raw.length>8192)return null;const entries=raw.split(';').map(x=>x.trim()).filter(x=>x.split('=')[0]===name);if(entries.length!==1)return null;const value=entries[0].slice(name.length+1);return cookieToken.test(value)?value:null;};
const setCookie=(name,value,age)=>`${name}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Strict`;
const clearCookie=name=>setCookie(name,'',0);
function trustedBrowser(request,origin,{post=request.method==='POST',allowQuery=false}={}){
 const url=new URL(origin);
 if(request.protocol!=='https'||request.headers.host!==url.host||request.headers.authorization||Object.hasOwn(request.query??{},'token')||!allowQuery&&Object.keys(request.query??{}).length||post&&request.headers.origin!==origin||request.headers.origin!==undefined&&request.headers.origin!==origin||request.headers['sec-fetch-site']!==undefined&&request.headers['sec-fetch-site']!=='same-origin'&&!(request.method==='GET'&&request.headers['sec-fetch-site']==='none'))throw rejected();
}
const csrf=request=>{const value=request.headers['x-review-csrf'];if(typeof value!=='string'||!/^[a-f0-9]{64}$/.test(value))throw rejected();return value;};
const CSP="default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
// The browser is separately authenticated. No action content is shown here,
// no native bearer/review credential or user-selected account ID is accepted.
const html=`<!doctype html><html lang="en"><meta charset="utf-8"><title>AiMagic independent review</title><h1>Independent review sign-in</h1><p>Use your enrolled passkey. Enrollment and recovery require a separate, independently verified identity assertion. Do not enter app login tokens or email OTPs.</p><p><button id="login">Sign in with passkey</button> <button id="enroll">Begin independent enrollment</button> <button id="recover">Begin independent recovery</button></p><section id="authority" hidden><p>Give this one-time challenge and requested purpose to your separately authorized identity verifier. It must return a signed bootstrap assertion for this exact stage.</p><pre id="challenge"></pre><label for="proof">Signed independent assertion</label><textarea id="proof" rows="6" maxlength="12000" autocomplete="off" spellcheck="false"></textarea><button id="register">Enroll new passkey</button></section><p><button id="logout">Sign out review session</button> <button id="revoke">Revoke current passkey</button></p><p id="status" role="status" aria-live="polite"></p><script src="${base}/script.js" defer></script></html>`;
const script=`'use strict';
const base=${JSON.stringify(base)},status=document.getElementById('status');let flowCsrf=null;
const b64=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
const bytes=s=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),x=>x.charCodeAt(0));
const post=async(path,body,csrf)=>{const res=await fetch(base+path,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',...(csrf&&{'X-Review-CSRF':csrf})},body:JSON.stringify(body)});if(!res.ok)throw Error('unavailable');return res.json();};
const getSession=async()=>{const r=await fetch(base+'/session',{credentials:'same-origin',cache:'no-store'});if(!r.ok)throw Error('unavailable');return r.json();};
const assertion=async(options)=>{const result=await navigator.credentials.get({publicKey:{...options,challenge:bytes(options.challenge),...(options.allowCredentials&&{allowCredentials:options.allowCredentials.map(c=>({...c,id:bytes(c.id)}))})}});if(!result)throw Error();const r=result.response;return {id:result.id,rawId:b64(result.rawId),type:result.type,response:{clientDataJSON:b64(r.clientDataJSON),authenticatorData:b64(r.authenticatorData),signature:b64(r.signature),userHandle:r.userHandle?b64(r.userHandle):null}};};
const bind=(id,work)=>document.getElementById(id).addEventListener('click',async()=>{const button=document.getElementById(id);button.disabled=true;try{await work();}catch{status.textContent='The operation could not be independently verified. No new review authority was granted.';}finally{button.disabled=false;}});
const begin=async purpose=>{const r=await post('/begin',{purpose});flowCsrf=r.csrf;return r;};
for(const purpose of ['enroll','recover'])bind(purpose,async()=>{const r=await begin(purpose);document.getElementById('challenge').textContent=JSON.stringify({purpose,challenge:r.challenge,origin:location.origin,stageId:r.stageId},null,2);document.getElementById('authority').hidden=false;status.textContent='Independent verifier needed.';});
bind('register',async()=>{const field=document.getElementById('proof');const proof=field.value;field.value='';const options=await post('/bootstrap',{proof},flowCsrf);const result=await navigator.credentials.create({publicKey:{...options,challenge:bytes(options.challenge),user:{...options.user,id:bytes(options.user.id)}}});if(!result)throw Error();const credential={id:result.id,rawId:b64(result.rawId),type:result.type,response:{clientDataJSON:b64(result.response.clientDataJSON),attestationObject:b64(result.response.attestationObject)}};const possession=await post('/register',{credential},flowCsrf);await post('/confirm-enrollment',{assertion:await assertion(possession)},flowCsrf);document.getElementById('authority').hidden=true;status.textContent='Passkey verified and review session established.';});
bind('login',async()=>{const r=await begin('login');await post('/login',{assertion:await assertion({challenge:r.challenge,rpId:r.rpId,userVerification:'required',timeout:60000})},flowCsrf);status.textContent='Review session established. Return to your original review page.';});
bind('logout',async()=>{const s=await getSession();await post('/logout',{},s.csrf);status.textContent='Review session signed out.';});
bind('revoke',async()=>{const s=await getSession(),r=await post('/revoke-begin',{},s.csrf);const assertionValue=await assertion({challenge:r.challenge,rpId:r.rpId,userVerification:'required',timeout:60000,allowCredentials:r.allowCredentials});await post('/revoke',{assertion:assertionValue},r.csrf);status.textContent='Current passkey revoked. Independent recovery is required to re-enroll.';});`;

export function browserReviewAuthorizer({store,reviewOrigin}){
 return async request=>{try{trustedBrowser(request,reviewOrigin,{allowQuery:true});return await store.authorize(readCookie(request,SESSION_COOKIE));}catch{return null;}};
}

export async function reviewAuthRoutes(fastify,{store,reviewOrigin,rpId,stageId}={}){
 const ready=store&&typeof store.begin==='function'&&typeof store.authorize==='function';
 const unavailable=reply=>reply.code(503).send({code:'ACTION_SECURITY_UNAVAILABLE',error:'Independent review is unavailable.'});
 const fail=reply=>reply.code(403).send({code:'ACTION_REVIEW_SESSION_REQUIRED',error:'Independent review could not be verified.'});
 const run=(fn,post=false)=>async(request,reply)=>{for(const [key,value]of Object.entries(REVIEW_HEADERS))reply.header(key,value);reply.header('Content-Security-Policy',CSP);if(!ready)return unavailable(reply);try{trustedBrowser(request,reviewOrigin,{post});return await fn(request,reply);}catch{return fail(reply);}};
 const flowFor=request=>({raw:readCookie(request,FLOW_COOKIE),csrf:csrf(request)});
 const sessionFor=request=>({raw:readCookie(request,SESSION_COOKIE),csrf:csrf(request)});
 const finish=(reply,result)=>{reply.header('Set-Cookie',[setCookie(SESSION_COOKIE,result.raw,result.expiresIn),clearCookie(FLOW_COOKIE)]);return reply.send({authenticated:true,csrf:result.csrf,expiresIn:result.expiresIn});};
 fastify.get(base,run(async(_r,reply)=>reply.type('text/html; charset=utf-8').send(html)));
 fastify.get(base+'/script.js',run(async(_r,reply)=>reply.type('application/javascript; charset=utf-8').send(script)));
 fastify.get(base+'/session',run(async(request,reply)=>{const auth=await store.authorize(readCookie(request,SESSION_COOKIE));return reply.send({authenticated:true,csrf:auth.csrf});}));
 fastify.post(base+'/begin',{bodyLimit:1024},run(async(request,reply)=>{if(!only(request.body,['purpose']))throw rejected();const r=await store.begin(request.body.purpose);reply.header('Set-Cookie',setCookie(FLOW_COOKIE,r.raw,r.expiresIn));return reply.send({challenge:r.challenge,purpose:r.purpose,csrf:r.csrf,rpId,stageId});},true));
 fastify.post(base+'/bootstrap',{bodyLimit:16000},run(async(request,reply)=>{if(!only(request.body,['proof'])||typeof request.body.proof!=='string')throw rejected();return reply.send(await store.bootstrap({...flowFor(request),proof:request.body.proof}));},true));
 fastify.post(base+'/register',{bodyLimit:24000},run(async(request,reply)=>{if(!only(request.body,['credential']))throw rejected();return reply.send(await store.register({...flowFor(request),credential:request.body.credential}));},true));
 fastify.post(base+'/confirm-enrollment',{bodyLimit:24000},run(async(request,reply)=>{if(!only(request.body,['assertion']))throw rejected();return finish(reply,await store.confirmEnrollment({...flowFor(request),assertion:request.body.assertion}));},true));
 fastify.post(base+'/login',{bodyLimit:24000},run(async(request,reply)=>{if(!only(request.body,['assertion']))throw rejected();return finish(reply,await store.login({...flowFor(request),assertion:request.body.assertion}));},true));
 fastify.post(base+'/logout',{bodyLimit:1024},run(async(request,reply)=>{if(!only(request.body,[]))throw rejected();await store.logout(sessionFor(request));reply.header('Set-Cookie',[clearCookie(SESSION_COOKIE),clearCookie(FLOW_COOKIE)]);return reply.send({authenticated:false});},true));
 fastify.post(base+'/revoke-begin',{bodyLimit:1024},run(async(request,reply)=>{if(!only(request.body,[]))throw rejected();const r=await store.beginRevocation(sessionFor(request));reply.header('Set-Cookie',setCookie(FLOW_COOKIE,r.raw,r.expiresIn));return reply.send({challenge:r.challenge,csrf:r.csrf,rpId:r.rpId,allowCredentials:r.allowCredentials});},true));
 fastify.post(base+'/revoke',{bodyLimit:24000},run(async(request,reply)=>{if(!only(request.body,['assertion']))throw rejected();await store.revoke({...flowFor(request),sessionRaw:readCookie(request,SESSION_COOKIE),assertion:request.body.assertion});reply.header('Set-Cookie',[clearCookie(SESSION_COOKIE),clearCookie(FLOW_COOKIE)]);return reply.send({revoked:true});},true));
}
