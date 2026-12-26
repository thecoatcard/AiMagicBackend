import { describe, it, expect, vi } from 'vitest';
import { resolveVerifiedConnection, resolveVerifiedConnections, hasMutationConnectionProof } from '../../src/routes/composioConnectionProof.js';

const owner='aimagic_fixture_a', toolkit='gmail', accountId='ca_fixture';
const item={slug:toolkit,isNoAuth:false,connection:{isActive:true,connectedAccount:{id:accountId,status:'ACTIVE'}}};
const row={id:accountId,toolkit:{slug:toolkit},user_id:owner,status:'ACTIVE',isDisabled:false,
  experimental:{accountType:'PRIVATE'},updatedAt:'2026-12-24T00:00:00Z'};
function fixture({account=row,items=[item],config={user_id:owner,instant:false},page}={}){
  const session={sessionId:'trs_fixture',config,configVersion:7,toolkits:vi.fn(async()=>({items}))};
  const sdk={connectedAccounts:{list:vi.fn(async()=>page??{items:[account]})}};
  return {session,sdk,owner,toolkit};
}
describe('canonical private connection evidence',()=>{
  it('returns immutable exact owner/session/account evidence and never retains credential data',async()=>{
    const f=fixture({account:{...row,state:{private:'synthetic-secret'}}});
    const result=await resolveVerifiedConnection(f);
    expect(result).toMatchObject({status:'connected',owner,sessionId:'trs_fixture',toolkit,accountId,connectionRevision:row.updatedAt});
    expect(result.sessionPolicyFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.isFrozen(result)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('synthetic-secret');
    expect(f.sdk.connectedAccounts.list).toHaveBeenCalledWith(expect.objectContaining({userIds:[owner],accountType:'PRIVATE',toolkitSlugs:[toolkit],statuses:['ACTIVE']}),expect.anything());
  });
  it('accepts the pinned SDK resolved default ACL only on an explicitly PRIVATE owner-scoped account',async()=>{
    const emptyAcl={allowAllUsers:false,allowedUserIds:[],notAllowedUserIds:[]};
    const rawEmptyAcl={allow_all_users:false,allowed_user_ids:[],not_allowed_user_ids:[]};
    for(const experimental of [
      {accountType:'PRIVATE',aclConfigForShared:emptyAcl},
      {account_type:'PRIVATE',acl_config_for_shared:rawEmptyAcl},
      {accountType:'PRIVATE',account_type:'PRIVATE',aclConfigForShared:emptyAcl,acl_config_for_shared:rawEmptyAcl},
    ]){
      const f=fixture({account:{...row,experimental}}),codes=[];
      expect((await resolveVerifiedConnection({...f,onDiagnostic:(code,n)=>codes.push([code,n])})).status).toBe('connected');
      expect(codes).toContainEqual(['provider_private_default_acl_normalized',1]);
      expect(f.sdk.connectedAccounts.list).toHaveBeenCalledWith(expect.objectContaining({userIds:[owner],accountType:'PRIVATE'}),expect.anything());
    }
    const prior={...item,connection:{isActive:false,connectedAccount:{id:accountId,status:'EXPIRED'}}};
    expect((await resolveVerifiedConnection(fixture({items:[prior],account:{...row,status:'EXPIRED',experimental:{accountType:'PRIVATE',aclConfigForShared:emptyAcl}}}))).status).toBe('disconnected');
    const invalid=[
      {accountType:'SHARED',aclConfigForShared:emptyAcl},
      {accountType:'PRIVATE',account_type:'SHARED',aclConfigForShared:emptyAcl},
      {aclConfigForShared:emptyAcl},
      {accountType:'PRIVATE',aclConfigForShared:{...emptyAcl,allowedUserIds:['foreign']}},
      {accountType:'PRIVATE',aclConfigForShared:{...emptyAcl,notAllowedUserIds:['foreign']}},
      {accountType:'PRIVATE',aclConfigForShared:{...emptyAcl,unexpected:true}},
      {accountType:'PRIVATE',aclConfigForShared:{}},
    ];
    for(const experimental of invalid)expect((await resolveVerifiedConnection(fixture({account:{...row,experimental}}))).status).toBe('unknown');
    expect((await resolveVerifiedConnection(fixture({account:{...row,user_id:'foreign',experimental:{accountType:'PRIVATE',aclConfigForShared:emptyAcl}}}))).status).toBe('unknown');
  });
  it.each([
    {...row,isDisabled:undefined},{...row,isDisabled:true},{...row,is_disabled:true},
    {...row,authConfig:{isDisabled:true}},{...row,auth_config:{is_disabled:true}},
    {...row,experimental:{accountType:'PRIVATE',aclConfigForShared:{allowAllUsers:true}}},{...row,status:'EXPIRED'},
    {...row,user_id:'aimagic_fixture_b'},{...row,userId:'aimagic_fixture_b'},
    {...row,experimental:{accountType:'SHARED'}},{...row,toolkit:{slug:'github'}},{...row,id:'ca_other'}
  ])('refuses contradictory, missing enabled, foreign or shared account proof',async account=>{
    expect((await resolveVerifiedConnection(fixture({account}))).status).toBe('unknown');
  });
  it('allows strict active reads but never mutation without a real consistent provider revision',async()=>{
    expect(hasMutationConnectionProof(await resolveVerifiedConnection(fixture()))).toBe(true);
    const precise='2026-12-24T00:00:00.123456Z';
    expect((await resolveVerifiedConnection(fixture({account:{...row,updatedAt:precise,updated_at:precise}}))).connectionRevision).toBe(precise);
    expect((await resolveVerifiedConnection(fixture({account:{...row,updatedAt:precise,updated_at:'2026-12-24T00:00:00.123457Z'}}))).connectionRevision).toBeNull();
    for(const account of [{...row,updatedAt:undefined},{...row,updatedAt:'not-a-date'},
      {...row,updated_at:'2026-01-01T00:00:00Z'}]){
      const proof=await resolveVerifiedConnection(fixture({account}));
      expect(proof.status).toBe('connected');expect(proof.connectionRevision).toBeNull();
      expect(hasMutationConnectionProof(proof)).toBe(false);
    }
  });
  it('refuses foreign/pinned/Instant-enabled sessions before provider listing',async()=>{
    for(const config of [{user_id:'other',instant:false},{user_id:owner,instant:true},{user_id:owner,instant:false,connected_accounts:{gmail:['ca_shared']}}]){
      const f=fixture({config});
      expect((await resolveVerifiedConnection(f)).status).toBe('unknown');
      expect(f.sdk.connectedAccounts.list).not.toHaveBeenCalled();
    }
  });
  it('refuses duplicate rows, duplicate toolkit selection and conflicting expected account',async()=>{
    expect((await resolveVerifiedConnection(fixture({page:{items:[row,row]}}))).status).toBe('unknown');
    expect((await resolveVerifiedConnection(fixture({items:[item,item]}))).status).toBe('unknown');
    expect((await resolveVerifiedConnection({...fixture(),expectedAccountId:'ca_other'})).status).toBe('unknown');
  });
  it('catalogue and exact status use same active proof; batch provider lookup stays bounded',async()=>{
    const f=fixture({account:{...row,isDisabled:undefined}});
    const result=await resolveVerifiedConnections({...f,items:[item]});
    expect(result.get(toolkit).status).toBe('unknown');
    expect(f.sdk.connectedAccounts.list).toHaveBeenCalledTimes(1);
  });
  it('distinguishes no-auth, pending and disconnected without granting active proof',async()=>{
    const empty={slug:toolkit,isNoAuth:false,connection:{isActive:false}};
    expect((await resolveVerifiedConnection(fixture({items:[empty]}))).status).toBe('disconnected');
    expect((await resolveVerifiedConnection(fixture({items:[{slug:toolkit,isNoAuth:true}]}))).status).toBe('no-auth');
    const pending={...item,connection:{isActive:false,connectedAccount:{id:accountId,status:'INITIATED'}}};
    expect((await resolveVerifiedConnection(fixture({items:[pending],account:{...row,status:'INITIATED'}}))).status).toBe('pending');
  });
});

describe('bounded exact-scope fallback and redacted evidence diagnostics',()=>{
  const github={slug:'github',isNoAuth:false,connection:{isActive:true,connectedAccount:{id:'ca_github_fixture',status:'ACTIVE'}}};
  const githubRow={...row,id:'ca_github_fixture',toolkit:{slug:'github'}};
  it('recovers missing multi-toolkit rows using separate complete scoped private lists',async()=>{
    const f=fixture({items:[item,github]});
    const codes=[];
    f.sdk.connectedAccounts.list.mockImplementation(async query=>{
      expect(query.userIds).toEqual([owner]);
      expect(query.accountType).toBe('PRIVATE');
      expect(query.statuses).toEqual(['ACTIVE']);
      if(query.toolkitSlugs.length>1)return {items:[],totalPages:0,nextCursor:null};
      return {items:[query.toolkitSlugs[0]==='gmail'?row:githubRow],totalPages:1,nextCursor:null};
    });
    const results=await resolveVerifiedConnections({...f,items:[item,github],onDiagnostic:(code,count)=>codes.push([code,count])});
    expect(results.get('gmail').status).toBe('connected');
    expect(results.get('github').status).toBe('connected');
    expect(f.sdk.connectedAccounts.list).toHaveBeenCalledTimes(3);
    expect(codes).toContainEqual(['provider_target_missing',1]);
    expect(codes.filter(([code])=>code==='provider_exact_scope_recovered')).toHaveLength(2);
    expect(JSON.stringify(codes)).not.toContain(accountId);
    expect(JSON.stringify(codes)).not.toContain(owner);
  });
  it('retries incomplete batch pagination but never an explicitly conflicting provider owner',async()=>{
    const f=fixture();
    f.sdk.connectedAccounts.list.mockImplementation(async query=>{
      if(query.toolkitSlugs.length>1)return {items:[{...row,user_id:'other'},githubRow],totalPages:3,nextCursor:null};
      if(query.toolkitSlugs[0]!=='github')throw Error('Known contradictory Gmail was retried');
      return {items:[githubRow],totalPages:1,nextCursor:null};
    });
    const codes=[];
    const results=await resolveVerifiedConnections({...f,items:[item,github],onDiagnostic:(code,count)=>codes.push([code,count])});
    expect(results.get('gmail').status).toBe('unknown');
    expect(results.get('github').status).toBe('connected');
    expect(f.sdk.connectedAccounts.list).toHaveBeenCalledTimes(2);
    expect(codes).toContainEqual(['provider_owner_mismatch',1]);
    expect(codes).toContainEqual(['provider_list_incomplete',2]);
  });
  it('does not recover a shared or duplicate row; exact single status remains unchanged',async()=>{
    const f=fixture({page:{items:[{...row,experimental:{accountType:'SHARED'}},row],nextCursor:null,totalPages:1}});
    const codes=[];
    expect((await resolveVerifiedConnection({...f,onDiagnostic:(code,count)=>codes.push([code,count])})).status).toBe('unknown');
    expect(f.sdk.connectedAccounts.list).toHaveBeenCalledTimes(1);
    expect(codes).toContainEqual(['provider_private_scope_mismatch',1]);
    expect(codes).toContainEqual(['provider_duplicate_row',1]);
  });
});
