import {createHash} from 'node:crypto';
import {exactComposioSchema} from '../../src/routes/composioDiscovery.js';
import { describe, expect, it, vi } from 'vitest';
import { createFlowScheduledExecutor, FLOW_SCHEDULED_GMAIL_SCOPE } from '../../src/services/flowScheduledExecution.js';

const accountId='0123456789abcdef01234567',email='applicant@example.invalid',owner='aimagic_'+accountId,connection='ca_test_private',sessionId='session-test';
const now=Date.parse('2026-12-22T11:30:00Z');
const metadata=()=>({
  slug:'GMAIL_FETCH_EMAILS',toolkit:{slug:'gmail'},version:'20261101_01',tags:['readOnlyHint'],
  inputParameters:{type:'object',properties:{
    query:{type:'string'},max_results:{type:'integer',minimum:1,maximum:50},include_payload:{type:'boolean'},verbose:{type:'boolean'}
  },required:['query','max_results'],additionalProperties:false},
});
const activeConnection=(id=connection)=>({id,toolkit:{slug:'gmail'},status:'ACTIVE',isDisabled:false,experimental:{accountType:'PRIVATE'},userId:owner,updatedAt:'2026-12-22T00:00:00Z'});
const selected=(id=connection)=>({slug:'gmail',isNoAuth:false,connection:{isActive:true,connectedAccount:{id,status:'ACTIVE'}}});
const msg=(id,subject,sender='Hiring Team <recruiter@company.example>',date='2026-12-22T08:00:00Z')=>({messageId:id,threadId:'thread-secret-'+id,subject,sender,messageTimestamp:date,payload:{body:{data:'PRIVATE_BODY_NOT_FOR_SUMMARY'}},snippet:'PRIVATE_SNIPPET_NOT_FOR_SUMMARY'});

function setup(over={}) {
  const task={accountId,accountEmail:email,scope:{...FLOW_SCHEDULED_GMAIL_SCOPE},connectionId:connection};
  const providerConfig={user_id:owner,instant:false,multi_account:{enable:false},connected_accounts:{}};
  const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
  task.connectionBinding={connectionId:connection,sessionId,connectionRevision:'2026-12-22T00:00:00Z',sessionPolicyFingerprint:hash([null,{connected_accounts:{},instant:false,multi_account:{enable:false},user_id:owner}]),toolVersion:metadata().version,schemaDigest:hash(exactComposioSchema('GMAIL_FETCH_EMAILS',metadata()).inputSchema)};
  const toolkit=vi.fn(async()=>({items:[selected()],cursor:null,totalPages:1}));
  const session={sessionId,config:providerConfig,toolkits:toolkit,execute:vi.fn()};
  const list=vi.fn(async()=>({items:[activeConnection()],nextCursor:null}));
  const getRaw=vi.fn(async()=>metadata());
  const execute=vi.fn(async()=>({successful:true,data:{messages:[msg('abc1','Application confirmation'),msg('abc2','Interview invitation OTP:123456 alice@example.com')],nextPageToken:'PAGE_TOKEN_SECRET'}}));
  const sdk={use:vi.fn(async()=>session),create:vi.fn(),connectedAccounts:{list,delete:vi.fn()},tools:{getRawComposioToolBySlug:getRaw,execute}};
  const getAccount=vi.fn(async()=>({_id:accountId,email,status:'active'}));
  const findOne=vi.fn(async()=>({sessionId}));
  const getDatabase=vi.fn(async()=>({collection:vi.fn(name=>({findOne:name==='composio_readonly_connection_attempts'?vi.fn(async()=>null):findOne,updateOne:vi.fn()}))}));
  const executor=createFlowScheduledExecutor({enabled:()=>true,getAccount,getDatabase,getSdk:()=>sdk,now:()=>now,...over});
  const assertLease=vi.fn(async()=>true);
  const run=changes=>executor.executeFlowScheduledRun({task,run:{id:'run-fixture'},assertLease,beginDispatch:async()=>true,...changes});
  return {executor,task,run,assertLease,getAccount,getDatabase,findOne,sdk,session,toolkit,list,getRaw,execute};
}

describe('scheduled cloud metadata-only Gmail reader',()=>{
  it('authorizes and pins only a fresh active private connection without reading mail',async()=>{
    const h=setup();expect(await h.executor.resolveFlowScheduledGmailConnection({accountId,accountEmail:email})).toEqual(h.task.connectionBinding);
    expect(h.findOne).toHaveBeenCalledWith({_id:owner},expect.objectContaining({readPreference:'primary'}));
    expect(h.list).toHaveBeenCalledWith({userIds:[owner],accountType:'PRIVATE',toolkitSlugs:['gmail'],statuses:['ACTIVE'],limit:100},expect.objectContaining({signal:expect.any(AbortSignal),maxRetries:0}));
    expect(h.getRaw).toHaveBeenCalledTimes(1);
    expect(h.execute).not.toHaveBeenCalled();expect(h.sdk.create).not.toHaveBeenCalled();
    expect(h.session.execute).not.toHaveBeenCalled();
  });
  it('only calls the exact pinned read, metadata-only, and returns bounded sanitized subject data',async()=>{
    const h=setup(),result=await h.run();
    expect(result.status).toBe('succeeded');expect(h.execute).toHaveBeenCalledTimes(1);
    expect(h.execute).toHaveBeenCalledWith('GMAIL_FETCH_EMAILS',{userId:owner,connectedAccountId:connection,version:'20261101_01',allowTracing:false,arguments:{query:FLOW_SCHEDULED_GMAIL_SCOPE.query,max_results:25,include_payload:false,verbose:false}},{signal:expect.any(AbortSignal),maxRetries:0});
    expect(h.getAccount).toHaveBeenCalledTimes(2);expect(h.sdk.use).toHaveBeenCalledTimes(2);expect(h.assertLease).toHaveBeenCalledTimes(4);
    expect(result.summary).toMatch(/matched 2 potentially relevant emails/);
    expect(result.summary).toMatch(/Possible interview or assessment: Interview invitation/);
    expect(result.summary).toMatch(/company\.example/);expect(result.summary).toMatch(/subject-level check/);
    for(const secret of ['123456','alice@example.com','recruiter@company.example','PRIVATE_BODY','PRIVATE_SNIPPET','PAGE_TOKEN','thread-secret'])expect(result.summary).not.toContain(secret);
    expect(h.session.execute).not.toHaveBeenCalled();expect(h.sdk.connectedAccounts.delete).not.toHaveBeenCalled();
  });
  it('accepts empty messages only when successful, complete, and explicit; never equates unknown with none',async()=>{
    const h=setup();h.execute.mockResolvedValueOnce({successful:true,data:{messages:[]}});
    expect((await h.run()).summary).toMatch(/No potentially relevant/);
    h.execute.mockResolvedValueOnce({successful:true,data:{}});expect((await h.run()).status).toBe('unknown');
    h.execute.mockResolvedValueOnce({successful:true,data:{messages:[],nextPageToken:'next'}});expect((await h.run()).status).toBe('unknown');
    h.execute.mockResolvedValueOnce({successful:true,data:{messages:Array.from({length:26},(_,i)=>msg('x'+i,'Application confirmation'))}});
    expect((await h.run()).status).toBe('unknown');
  });
  it('rejects inactive, replaced and cross-account owners before provider',async()=>{
    for(const account of [{_id:'fedcba9876543210fedcba98',email,status:'active'},{_id:accountId,email,status:'blocked'},{_id:accountId,email:'other@example.invalid',status:'active'},null]){
      const h=setup();h.getAccount.mockResolvedValue(account);
      expect((await h.run()).status).toBe('failed');expect(h.sdk.use).not.toHaveBeenCalled();expect(h.execute).not.toHaveBeenCalled();
    }
  });
  it('rejects changed or extra scope, writes, absent connection and disabled feature before provider',async()=>{
    for(const scope of [{...FLOW_SCHEDULED_GMAIL_SCOPE,query:'in:anywhere'},{...FLOW_SCHEDULED_GMAIL_SCOPE,operation:'send_email'},{...FLOW_SCHEDULED_GMAIL_SCOPE,limit:30},{...FLOW_SCHEDULED_GMAIL_SCOPE,arguments:{send:true}}]){
      const h=setup();expect((await h.run({task:{...h.task,scope}})).status).toBe('failed');expect(h.getAccount).not.toHaveBeenCalled();
    }
    const h=setup();expect((await h.run({task:{...h.task,connectionId:null}})).status).toBe('failed');expect(h.sdk.use).not.toHaveBeenCalled();
    const off=setup({enabled:()=>false});expect((await off.run()).status).toBe('failed');expect(off.sdk.use).not.toHaveBeenCalled();
  });
  it('rejects ambiguous, shared, disabled, mismatched or replaced private Gmail connections',async()=>{
    for(const items of [[activeConnection(),activeConnection('ca_other')],[{...activeConnection(),experimental:{accountType:'SHARED'}}],[{...activeConnection(),isDisabled:true}],[{...activeConnection(),userId:'aimagic_other'}],[activeConnection('ca_other')],[]]){
      const h=setup();h.list.mockResolvedValue({items,nextCursor:null});
      expect((await h.run()).status).toBe('failed');expect(h.execute).not.toHaveBeenCalled();
    }
    const h=setup();h.toolkit.mockResolvedValue({items:[selected('ca_replacement')],cursor:null,totalPages:1});
    h.list.mockResolvedValue({items:[activeConnection('ca_replacement')],nextCursor:null});
    expect((await h.run()).status).toBe('failed');expect(h.execute).not.toHaveBeenCalled();
  });
  it('rejects changed or absent revision and schema drift for the same mailbox, with no provider effect',async()=>{
    for(const revision of [undefined,'2026-12-22T00:00:00.123Z']){const h=setup();h.list.mockResolvedValue({items:[{...activeConnection(),updatedAt:revision}],nextCursor:null});expect((await h.run()).status).toBe('failed');expect(h.execute).not.toHaveBeenCalled();}
    const h=setup();h.getRaw.mockResolvedValue({...metadata(),version:'20261101_02'});expect((await h.run()).status).toBe('failed');expect(h.execute).not.toHaveBeenCalled();
  });
  it('checks pages to reject later duplicate/multiple connections',async()=>{
    const h=setup();h.list.mockResolvedValueOnce({items:[activeConnection()],nextCursor:'p2'}).mockResolvedValueOnce({items:[activeConnection('ca_other')],nextCursor:null});
    expect((await h.run()).status).toBe('failed');expect(h.execute).not.toHaveBeenCalled();
  });
  it('rejects foreign sessions, pinned/Instant/unknown policy, hooks and unconfirmed session setup without creating or migrating',async()=>{
    for(const config of [{user_id:'foreign',instant:false,multi_account:{enable:false}},{user_id:owner,instant:true,multi_account:{enable:false}},
      {user_id:owner,multi_account:{enable:false}},{user_id:owner,instant:false,multi_account:{enable:true}},
      {user_id:owner,instant:false,multi_account:{enable:false},hooks:[{}]},{user_id:owner,instant:false,multi_account:{enable:false},connected_accounts:{gmail:[connection]}}]){
      const h=setup();h.session.config=config;expect((await h.run()).status).toBe('failed');expect(h.execute).not.toHaveBeenCalled();expect(h.sdk.create).not.toHaveBeenCalled();
    }
    const h=setup();h.findOne.mockResolvedValue({sessionId,setupClaim:{id:'pending'}});
    expect((await h.run()).status).toBe('failed');expect(h.sdk.use).not.toHaveBeenCalled();expect(h.sdk.create).not.toHaveBeenCalled();
  });
  it('requires precise read metadata, bounded schema and pinned concrete version',async()=>{
    const mutations=[m=>({...m,version:'latest'}),m=>({...m,tags:['readOnlyHint','updateHint']}),m=>({...m,slug:'GMAIL_SEND_EMAIL'}),m=>({...m,toolkit:{slug:'drive'}}),
      m=>({...m,inputParameters:{...m.inputParameters,properties:{query:{type:'string'},max_results:{type:'integer'}}}}),
      m=>({...m,inputParameters:{...m.inputParameters,properties:{...m.inputParameters.properties,max_results:{type:'integer',maximum:10}}}})];
    for(const mutate of mutations){const h=setup();h.getRaw.mockResolvedValue(mutate(metadata()));expect((await h.run()).status).toBe('failed');expect(h.execute).not.toHaveBeenCalled();}
    const h=setup();h.getRaw.mockResolvedValue({...metadata(),version:null});await expect(h.executor.resolveFlowScheduledGmailConnection({accountId,accountEmail:email})).rejects.toThrow();expect(h.execute).not.toHaveBeenCalled();
  });
  it('checks account/connection again immediately before provider; revoked/replaced owner during metadata cannot read',async()=>{
    const h=setup();h.getAccount.mockResolvedValueOnce({_id:accountId,email,status:'active'}).mockResolvedValueOnce({_id:accountId,email,status:'blocked'});
    expect((await h.run()).status).toBe('failed');expect(h.execute).not.toHaveBeenCalled();
    const h2=setup();h2.list.mockResolvedValueOnce({items:[activeConnection()],nextCursor:null}).mockResolvedValueOnce({items:[],nextCursor:null});
    expect((await h2.run()).status).toBe('failed');expect(h2.execute).not.toHaveBeenCalled();
  });
  it('aborts before read when lease invalid or cancelled, and refuses a result with expired lease',async()=>{
    const h=setup();h.assertLease.mockResolvedValue(false);expect((await h.run()).error).toBe('FLOW_SCHEDULED_CANCELLED');expect(h.getAccount).not.toHaveBeenCalled();
    const second=setup();second.assertLease.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await second.run()).error).toBe('FLOW_SCHEDULED_CANCELLED');expect(second.execute).not.toHaveBeenCalled();
    const third=setup();third.assertLease.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await third.run()).error).toBe('FLOW_SCHEDULED_CANCELLED');expect(third.execute).toHaveBeenCalledTimes(1);
    const aborted=setup(),ac=new AbortController();ac.abort();expect((await aborted.run({signal:ac.signal})).error).toBe('FLOW_SCHEDULED_CANCELLED');expect(aborted.execute).not.toHaveBeenCalled();
    const missing=setup();expect((await missing.run({assertLease:undefined})).error).toBe('FLOW_SCHEDULED_CANCELLED');expect(missing.execute).not.toHaveBeenCalled();
  });
  it('never replays uncertain dispatches or leaks raw provider errors; quota and account errors are explicit',async()=>{
    for(const [error,expected] of [[new Error('timeout raw private secret'),'unknown'],[Object.assign(new Error('private credential'),{status:429}),'failed'],[Object.assign(new Error('raw revoked token'),{status:403}),'failed']]){
      const h=setup();h.execute.mockRejectedValue(error);const res=await h.run();expect(res.status).toBe(expected);expect(res.retryable).toBe(false);expect(h.execute).toHaveBeenCalledTimes(1);expect(res.summary).not.toContain(error.message);
    }
    const h=setup();h.list.mockRejectedValue(new Error('private network transport issue'));const result=await h.run();expect(result.retryable).toBe(true);expect(h.execute).not.toHaveBeenCalled();
  });
});

describe('configurable Gmail scope worker',()=>{
  it('enforces exact subject filter and suppresses provider rows outside scope',async()=>{
    const {gmailMetadataScope}=await import('../../src/services/flowScheduledCapabilities.js');
    const scope=gmailMetadataScope('subject','QA Report'), h=setup();
    h.execute.mockResolvedValue({successful:true,data:{messages:[msg('1','QA Report complete'),msg('2','Unrelated confidential note'),msg('3','QA Report stale','fixture@example.test','2026-12-21T10:00:00Z'),msg('4','QA Report future','fixture@example.test','2026-12-22T11:31:00Z')]}});
    const res=await h.run({task:{...h.task,scope}});
    expect(res.status).toBe('succeeded');
    expect(h.execute).toHaveBeenCalledWith('GMAIL_FETCH_EMAILS',expect.objectContaining({arguments:{query:'newer_than:1d subject:"QA Report"',max_results:25,include_payload:false,verbose:false}}),expect.any(Object));
    expect(res.summary).toContain('QA Report complete');
    expect(res.summary).not.toContain('Unrelated confidential note');
    expect(res.summary).not.toContain('QA Report stale');expect(res.summary).not.toContain('QA Report future');
    expect(res.summary).toContain('1 verified');
  });
  it('rejects mutated query, expanded limit or invalid sender before dispatch',async()=>{
    const {gmailMetadataScope}=await import('../../src/services/flowScheduledCapabilities.js');
    for(const scope of [{...gmailMetadataScope('sender','alerts@example.test'),query:'in:anywhere'},{...gmailMetadataScope('subject','QA'),limit:26},{...gmailMetadataScope('sender','alerts@example.test'),value:'bad sender'}]){
      const h=setup();expect((await h.run({task:{...h.task,scope}})).status).toBe('failed');expect(h.getAccount).not.toHaveBeenCalled();expect(h.execute).not.toHaveBeenCalled();
    }
  });
});
