import {validateInstallationAccessToken} from './v2Session.js';
// The caller supplies the authenticated request, never a nominated account ID.
export async function verifiedUsagePrincipal(request,validateIdentity=token=>validateInstallationAccessToken(token,{requireVerifiedIdentity:true})){
 const user=request.user,authorization=request.headers?.authorization;
 if(user?.sessionVersion!=='v2'||user.impersonated||user.supportSession||user.sessionClient==='admin-mobile'||typeof authorization!=='string'||!/^Bearer [^\s]+$/.test(authorization)||Object.hasOwn(request.query??{},'token'))return null;
 const live=await validateIdentity(authorization.slice(7));
 return live?.valid===true&&/^[a-f0-9]{24}$/.test(live.verifiedAccountId??'')&&live.accountId===live.verifiedAccountId&&live.accountId===user.accountId&&live.installationId===user.installationId&&live.product===user.product&&live.email?.toLowerCase()===user.email?.toLowerCase()?live:null;
}
