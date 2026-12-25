import { ObjectId } from 'mongodb';

// Serialize authorization and exact task transition together. Provider calls
// are never inside a transaction. A missing/failed transaction is not authority.
export function createScheduledGrantTransition({getDb}={}){
  return async function transition(task,next,now=()=>new Date()){
    const db=await getDb(),client=db?.client;
    if(typeof client?.startSession!=='function'||!task?.grant?.installationId||!ObjectId.isValid(task.accountId))return null;
    const session=client.startSession();
    try{
      session.startTransaction({readConcern:{level:'snapshot'},writeConcern:{w:'majority'},readPreference:'primary',maxCommitTimeMS:5000});
      const owner=await db.collection('users').updateOne({_id:new ObjectId(task.accountId),email:task.accountEmail,status:'active',deleted_at:null},{$inc:{flow_scheduled_guard_revision:1}},{session});
      if(owner.modifiedCount!==1){await session.abortTransaction();return null;}
      const installation=await db.collection('installations').updateOne({installation_id:task.grant.installationId,account_id:task.accountId,account_email:task.accountEmail,product:'flow',state:'active',revoked_at:null},{$inc:{flow_scheduled_guard_revision:1}},{session});
      if(installation.modifiedCount!==1||task.grant.expiresAt<=now()||task.activeRun?.leaseUntil<=now()){await session.abortTransaction();return null;}
      const changed=await db.collection('flow_scheduled_tasks').replaceOne({_id:task._id,accountId:task.accountId,rev:task.rev,status:'active','activeRun.id':task.activeRun?.id,'activeRun.leaseToken':task.activeRun?.leaseToken,'activeRun.epoch':task.activeRun?.epoch},next,{session});
      if(changed.modifiedCount!==1||task.grant.expiresAt<=now()||task.activeRun.leaseUntil<=now()){await session.abortTransaction();return null;}
      await session.commitTransaction();return next;
    }catch{
      if(session.inTransaction())try{await session.abortTransaction();}catch{}
      return null;
    }finally{await session.endSession();}
  };
}
