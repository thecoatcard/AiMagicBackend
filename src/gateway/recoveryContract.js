import { validateInstallationAccessToken } from '../auth/v2Session.js';
export const RECOVERY_ACCOUNT=/^[a-f0-9]{24}$/;
export const RECOVERY_UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const RECOVERY_DIGEST=/^[a-f0-9]{64}$/;
export const defaultRecoveryIdentity=token=>validateInstallationAccessToken(token,{requireVerifiedIdentity:true});
export async function boundRecoveryPrincipal(request,validate=defaultRecoveryIdentity){
 const user=request.user,auth=request.headers?.authorization;
 if(user?.sessionVersion!=='v2'||user.product!=='flow'||user.impersonated||user.supportSession||user.sessionClient==='admin-mobile'||
  typeof auth!=='string'||!/^Bearer [^\s]+$/.test(auth)||Object.hasOwn(request.query??{},'token')||
  !RECOVERY_ACCOUNT.test(user.accountId??'')||typeof user.installationId!=='string'||!user.installationId||!user.email)return null;
 const live=await validate(auth.slice(7));
 if(live?.valid!==true||live.verifiedAccountId!==live.accountId||live.accountId!==user.accountId||
  live.installationId!==user.installationId||live.product!==user.product||live.email?.toLowerCase()!==user.email.toLowerCase())return null;
 return {accountId:live.accountId,accountEmail:live.email,installationId:live.installationId,product:'flow'};
}
export function validRecoveryProof(proof){
 return proof&&typeof proof==='object'&&!Array.isArray(proof)&&Object.keys(proof).sort().join(',')==='byte_count,digest,event_count,kind,version'&&
  proof.version===1&&proof.kind==='text'&&RECOVERY_DIGEST.test(proof.digest??'')&&Number.isSafeInteger(proof.event_count)&&proof.event_count>=2&&proof.event_count<=4096&&
  Number.isSafeInteger(proof.byte_count)&&proof.byte_count>0&&proof.byte_count<=1024*1024;
}
