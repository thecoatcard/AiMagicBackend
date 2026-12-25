import {afterAll,beforeAll,describe,it,expect} from 'vitest';
import {MongoClient} from 'mongodb';
import {randomUUID} from 'node:crypto';
import {compatibilityIndexes,inspectLocalReleaseCompatibility} from '../../src/release/localCompatibilityPreflight.js';
const uri=process.env.GATEWAY_TEST_ACTION_MONGO_URL,local=/^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=qa14&directConnection=true$/.test(uri??'');
const mk=()=>{const namespace=randomUUID();return{namespace,name:'flow_wave6_release_'+namespace.replaceAll('-','')};};
const indexOptions=s=>({...s.unique&&{unique:true},...s.sparse&&{sparse:true},...s.partial&&{partialFilterExpression:s.partial},...s.ttl!==null&&{expireAfterSeconds:s.ttl}});
const createIndex=async(db,s)=>db.collection(s.collection).createIndex(s.key,indexOptions(s));
const snapshot=async db=>{const names=await db.listCollections({},{nameOnly:true}).toArray();const data=[];for(const row of names.sort((a,b)=>a.name.localeCompare(b.name))){const collection=db.collection(row.name);data.push([row.name,await collection.find({}).sort({_id:1}).toArray(),await collection.listIndexes().toArray()]);}return JSON.stringify(data);};
describe.skipIf(!local)('read-only release preflight actual disposable Test16-shaped replica',()=>{
 const a=mk(),b=mk();let client,db,conflict;
 beforeAll(async()=>{client=await MongoClient.connect(uri);db=client.db(a.name);conflict=client.db(b.name);});
 afterAll(async()=>{for(const [target,name] of [[db,a.name],[conflict,b.name]])if(target?.databaseName===name)await target.dropDatabase();await client?.close();});
 it('reports additive pending and old unbound coverage without modifying any document or index',async()=>{
  expect(await inspectLocalReleaseCompatibility({db,namespace:a.namespace})).toMatchObject({status:'unavailable',migrationPerformed:false});
  await db.collection('flow_release_preflight_fixture').insertOne({_id:'fixture-v1',namespace:a.namespace,purpose:'synthetic-only'});
  for(const s of compatibilityIndexes.filter(s=>!s.additive))await createIndex(db,s);
  const email='fixture-only@example.invalid',owner='a'.repeat(24),install='fixture-install';
  await db.collection('gateway_requests').insertOne({request_id:'fixture-old',account_email:email,installation_id:install,product:'flow',operation:'flow_chat',idempotency_key:'fixture-key',state:'SUCCEEDED'});
  await db.collection('gateway_usage_events').insertMany([{_id:'fixture-unbound',account_email:email,product:'flow',occurred_at:new Date(),status:'SUCCEEDED'},{_id:'fixture-bound',account_email:email,account_id:owner,installation_id:install,usage_scope_version:1,product:'flow',occurred_at:new Date(),status:'SUCCEEDED'}]);
  await db.collection('installations').insertMany([{installation_id:install,account_email:email,state:'active'},{installation_id:'fixture-bound-install',account_id:owner,account_email:email,state:'active'}]);
  await db.collection('flow_scheduled_tasks').insertOne({accountId:owner,clientRequestId:'fixture-old-task',status:'active'});
  const before=await snapshot(db),pending=await inspectLocalReleaseCompatibility({db,namespace:a.namespace});expect(pending.status).toBe('additive-pending');expect(pending.indexes.filter(x=>x.status==='additive-pending').map(x=>x.id)).toEqual(['usage_bound_owner','preview_expiry']);expect(pending.counts).toEqual({boundEvents:1,unboundEvents:1,legacyTasksWithoutVersionedGrant:1,unboundInstallations:1});expect(pending.migrationPerformed).toBe(false);expect(await snapshot(db)).toBe(before);
  // Test harness creates only these two indexes in its newly seeded synthetic DB.
  for(const s of compatibilityIndexes.filter(s=>s.additive))await createIndex(db,s);
  const candidate=await snapshot(db),compatible=await inspectLocalReleaseCompatibility({db,namespace:a.namespace});expect(compatible.status).toBe('compatible-index-shapes');expect(compatible.counts).toEqual(pending.counts);expect(await snapshot(db)).toBe(candidate);
 });
 it('blocks incompatible index and duplicate old key without any repair, remote config rejected before connect',async()=>{
  const remote=new MongoClient('mongodb://remote-fixture.invalid:27017/?replicaSet=qa14&directConnection=true');expect(await inspectLocalReleaseCompatibility({db:remote.db(b.name),namespace:b.namespace})).toMatchObject({status:'unavailable'});expect(remote.topology).toBeUndefined();await remote.close();
  await conflict.collection('flow_release_preflight_fixture').insertOne({_id:'fixture-v1',namespace:b.namespace,purpose:'synthetic-only'});await conflict.collection('gateway_requests').insertMany([{request_id:'fixture-duplicate'},{request_id:'fixture-duplicate'}]);
  const wanted=compatibilityIndexes.find(x=>x.id==='usage_bound_owner');await conflict.collection(wanted.collection).createIndex(wanted.key,{partialFilterExpression:{usage_scope_version:2}});const before=await snapshot(conflict),result=await inspectLocalReleaseCompatibility({db:conflict,namespace:b.namespace});expect(result.status).toBe('blocked');expect(result.indexes).toContainEqual({id:'admission_request',status:'duplicate-blocked'});expect(result.indexes).toContainEqual({id:'usage_bound_owner',status:'conflict'});expect(result.migrationPerformed).toBe(false);expect(await snapshot(conflict)).toBe(before);
 });
});
