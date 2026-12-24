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
