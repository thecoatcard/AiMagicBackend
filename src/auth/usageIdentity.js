import {validateInstallationAccessToken} from './v2Session.js';
// The caller supplies the authenticated request, never a nominated account ID.
export async function verifiedUsagePrincipal(request,validateIdentity=token=>validateInstallationAccessToken(token,{requireVerifiedIdentity:true})){
 const user=request.user,authorization=request.headers?.authorization;
 if(user?.sessionVersion!=='v2'||user.impersonated||user.supportSession||user.sessionClient==='admin-mobile'||typeof authorization!=='string'||!/^Bearer [^\s]+$/.test(authorization)||Object.hasOwn(request.query??{},'token'))return null;
 if(typeof user.accountId!=='string'||! /^[a-f0-9]{24}$/.test(user.accountId)||typeof user.installationId!=='string'||! /^[A-Za-z0-9_-]{1,128}$/.test(user.installationId)||typeof user.product!=='string'||! /^[a-z][a-z0-9_-]{0,63}$/.test(user.product)||typeof user.email!=='string'||! /^[^\s@]+@[^\s@]+$/.test(user.email))return null;
 const expected={accountId:user.accountId,installationId:user.installationId,product:user.product,email:user.email.toLowerCase()};
 const live=await validateIdentity(authorization.slice(7));
 return live?.valid===true&&typeof live.verifiedAccountId==='string'&&typeof live.accountId==='string'&&typeof live.installationId==='string'&&typeof live.product==='string'&&typeof live.email==='string'&&/^[a-f0-9]{24}$/.test(live.verifiedAccountId)&&live.accountId===live.verifiedAccountId&&live.accountId===expected.accountId&&live.installationId===expected.installationId&&live.product===expected.product&&live.email.toLowerCase()===expected.email&&request.user?.accountId===expected.accountId&&request.user?.installationId===expected.installationId&&request.user?.product===expected.product?Object.freeze({...live}):null;
}
