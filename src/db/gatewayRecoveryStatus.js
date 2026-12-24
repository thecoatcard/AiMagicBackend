import { getDb } from './client.js';
import {RECOVERY_ACCOUNT,RECOVERY_UUID,RECOVERY_DIGEST,validRecoveryProof} from '../gateway/recoveryContract.js';
const OPTIONS={readConcern:{level:'majority'},readPreference:'primary',maxTimeMS:3000};
const TERMINAL=new Set(['SUCCEEDED','FAILED','CANCELLED','UNRESOLVED']);
// Read-only: exact immutable owner and original installation, operation, key
// and canonical input digest. A miss is never proof the provider did not run.
export async function getBoundGatewayRecoveryStatus({accountId,accountEmail,installationId,product,idempotencyKey,payloadDigest,requestId}){
 if(!RECOVERY_ACCOUNT.test(accountId??'')||product!=='flow'||typeof accountEmail!=='string'||typeof installationId!=='string'||!RECOVERY_UUID.test(idempotencyKey??'')||!RECOVERY_DIGEST.test(payloadDigest??'')||
   requestId!==null&&!RECOVERY_UUID.test(requestId??''))throw new TypeError('Invalid recovery identity');
 const db=await getDb();
 const row=await db.collection('gateway_requests').findOne({recovery_account_id:accountId,recovery_version:1,account_email:accountEmail.toLowerCase(),installation_id:installationId,product,
  operation:'flow_chat',idempotency_key:idempotencyKey,payload_hash:payloadDigest,...(requestId&&{request_id:requestId})},
 { ...OPTIONS,projection:{_id:0,request_id:1,state:1,operation:1,created_at:1,updated_at:1,recovery_output_proof:1,dispatch_claimed_at:1} });
 if(!row)return null;
 const event=TERMINAL.has(row.state)?await db.collection('gateway_usage_events').findOne({request_id:row.request_id,account_email:accountEmail.toLowerCase(),product,status:row.state,retry_planned:{$ne:true}},
  {...OPTIONS,sort:{occurred_at:-1,_id:-1},projection:{_id:0,usage:1}}):null;
 return {version:1,request_id:row.request_id,state:row.state,operation:row.operation,created_at:row.created_at,updated_at:row.updated_at,
  usage:event?.usage??null,dispatch_status:row.state==='CANCELLED'&&row.dispatch_claimed_at===undefined?'not_dispatched':'unconfirmed',output_proof:row.state==='SUCCEEDED'&&validRecoveryProof(row.recovery_output_proof)?row.recovery_output_proof:null};
}
