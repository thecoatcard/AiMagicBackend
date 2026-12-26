
import { getActiveInstallation } from '../db/installations.js';
import { getUser } from '../db/users.js';
import { isMaintenanceMode } from '../redis/systemConfig.js';
import { validConnectionPrincipal } from '../routes/composioConnectionAttempts.js';

// Browser continuation never accepts a desktop token copied into the page.
// Recheck the same immutable native installation and account against actual
// authoritative application state at every external dispatch boundary.
export function createReadOnlyConnectionCurrentPrincipal({
 lookupInstallation=id=>getActiveInstallation(id,{authoritative:true}),
 lookupUser=email=>getUser(email,{authOnly:true}),
 maintenance=isMaintenanceMode,
}={}){
 return async principal=>{
  try{
   if(!validConnectionPrincipal(principal)||principal.product!=='flow'||await maintenance()!==false)return null;
   const i=await lookupInstallation(principal.installationId);
   if(!i||i.installation_id!==principal.installationId||i.account_id!==principal.accountId||i.product!=='flow'||
      i.state!=='active'||i.revoked_at!==null||typeof i.account_email!=='string'||!i.account_email)return null;
   const u=await lookupUser(i.account_email);
   if(!u||String(u._id)!==principal.accountId||u.status!=='active'||u.has_retirement===true||
      typeof u.email!=='string'||u.email.toLowerCase()!==i.account_email.toLowerCase())return null;
   const latest=await lookupInstallation(principal.installationId);
   if(!latest||latest.installation_id!==i.installation_id||latest.account_id!==i.account_id||latest.account_email!==i.account_email||
      latest.product!=='flow'||latest.state!=='active'||latest.revoked_at!==null||await maintenance()!==false)return null;
   return Object.freeze({owner:principal.owner,accountId:principal.accountId,installationId:principal.installationId,
     sessionEpoch:principal.installationId,product:'flow'});
  }catch{return null;}
 };
}
