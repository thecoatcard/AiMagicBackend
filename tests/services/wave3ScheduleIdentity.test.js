import {describe,it,expect,vi} from 'vitest';
import {currentScheduledOwner} from '../../src/routes/flowScheduledTasks.js';
const accountId='abcdefabcdefabcdefabcdef', installationId='fixture-installation';
const user={accountId,installationId,product:'flow',email:'fixture@fixture.invalid',sessionVersion:'v2'};
const request={user,headers:{authorization:'Bearer fixture'},query:{}};
const live={valid:true,accountId,verifiedAccountId:accountId,installationId,product:'flow',email:user.email};
describe('Wave3 scheduler immutable native identity',()=>{
  it('requires exact fresh bound identity and rejects recycled email-only token',async()=>{
    const validateIdentity=vi.fn(async()=>live);
    expect(await currentScheduledOwner(request,{validateIdentity})).toEqual({accountId,accountEmail:user.email,installationId,product:'flow'});
    expect(validateIdentity).toHaveBeenCalledWith('fixture');
    for(const bad of [{...request,user:{email:user.email}},{...request,user:{...user,accountId:'bbbbbbbbbbbbbbbbbbbbbbbb'}},{...request,query:{token:'fixture'}}])await expect(currentScheduledOwner(bad,{validateIdentity})).rejects.toMatchObject({statusCode:401});
    await expect(currentScheduledOwner(request,{validateIdentity:async()=>({...live,verifiedAccountId:undefined})})).rejects.toMatchObject({statusCode:401});
  });
});
