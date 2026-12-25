import { createHash } from 'node:crypto';
const ID=/^[a-f0-9]{24}$/;
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const LABEL=/^[a-z][a-z0-9_-]{0,63}$/;
const INSTALL=/^[A-Za-z0-9_-]{1,128}$/;
const HASH=/^[a-f0-9]{64}$/;
export const ACCOUNT_ADMISSION_VERSION=1;
export const ACCOUNT_DOMAINS=Object.freeze(['inference','connected_read','connected_reviewed_write','scheduled_read']);
const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
export const scopeHash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const samePrincipal=(a,b)=>validPrincipal(a)&&validPrincipal(b)&&['accountId','installationId','product'].every(k=>a[k]===b[k]);
export function validPrincipal(p){return !!p&&typeof p==='object'&&!Array.isArray(p)&&typeof p.accountId==='string'&&typeof p.installationId==='string'&&typeof p.product==='string'&&ID.test(p.accountId)&&INSTALL.test(p.installationId)&&LABEL.test(p.product);}
export function admissionBinding(principal,input){
 if(!validPrincipal(principal)||!exact(input,['domain','requestId','payloadDigest','policyVersion'])||!ACCOUNT_DOMAINS.includes(input.domain)||!validReceiptId(input.requestId)||typeof input.payloadDigest!=='string'||!HASH.test(input.payloadDigest)||input.policyVersion!==ACCOUNT_ADMISSION_VERSION)return null;
 return Object.freeze({accountId:principal.accountId,installationId:principal.installationId,product:principal.product,domain:input.domain,requestId:input.requestId.toLowerCase(),payloadDigest:input.payloadDigest,policyVersion:input.policyVersion});
}
export function boundRequestKey(binding){return scopeHash([binding.accountId,binding.domain,binding.requestId]);}
export const bindingDigest=b=>scopeHash([b.accountId,b.installationId,b.product,b.domain,b.requestId,b.payloadDigest,b.policyVersion]);
export function validLocalAdmissionPolicy(value,domain){
 const count=n=>Number.isSafeInteger(n)&&n>=0&&n<=1_000_000_000;
 const limits=l=>exact(l,['requests','tokens','concurrency'])&&count(l.requests)&&count(l.tokens)&&count(l.concurrency)&&l.concurrency>0&&l.requests>0;
 if(!exact(value,['account','domain','units','windowSeconds','leaseSeconds','refundKnownNoDispatch'])||!limits(value.account)||!limits(value.domain)||!limits({...value.units,requests:value.units?.requests})||
    !Number.isSafeInteger(value.windowSeconds)||value.windowSeconds<1||value.windowSeconds>3600||!Number.isSafeInteger(value.leaseSeconds)||value.leaseSeconds<1||value.leaseSeconds>300||typeof value.refundKnownNoDispatch!=='boolean')return false;
 if(value.units.requests!==1||value.units.concurrency!==1||domain!=='inference'&&value.units.tokens!==0)return false;
 return true;
}
export function validReceiptId(id){return typeof id==='string'&&UUID.test(id);}
export function validAccountId(id){return typeof id==='string'&&ID.test(id);}
