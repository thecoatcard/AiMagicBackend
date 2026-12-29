import { describe, expect, it } from 'vitest';
import { androidNextStepEnabled, parseAndroidNextStepSnapshot, parseAndroidNextStep, validAndroidNextStepInput } from '../../src/gateway/androidNextStep.js';
import {authorizeGatewayCapability} from '../../src/gateway/capabilityPolicy.js';

const taskId='3cdc5326-2007-4f53-8c97-c42603049abc';
const observationId='3cdc5326-2007-4f53-8c97-c42603049def';
const node=(id,role,focused=false,enabled=true)=>({id,role,focused,enabled});
const base={version:1,taskId,observationId,goal:'search_and_play',stage:'unknown',loading:false,
  targets:[node('n0','search_control'),node('n1','search_field',true),node('n2','search_submit'),
    node('n3','matching_result'),node('n4','play_control'),node('n5','pause_control'),node('n6','scrollable'),
    node('n7','back_control'),node('n8','navigation_control'),node('n9','search_control',false,false)],
  previous:{action:'none',outcome:'none'}};
const text=JSON.stringify(base);
const request={product:'flow_android',operation:'android_next_step',model:'text_fast',input:{text},tools:[]};
const proposal=(action,extras={})=>({taskId,observationId,action,...extras});
const parse=(output,snapshot=base)=>parseAndroidNextStep(JSON.stringify(output),JSON.stringify(snapshot));
describe('isolated app-independent next-step proposals',()=>{
  it('defaults off and uses same bounded Android budget with no attachments/tools/context',()=>{
    const flags={flowAndroidEnabled:true,flowAndroidNextStepEnabled:true,gatewayHttpEnabled:true};
    expect(androidNextStepEnabled(flags)).toBe(true);
    expect(androidNextStepEnabled({})).toBe(false);
    for(const flag of Object.keys(flags))expect(androidNextStepEnabled({...flags,[flag]:false})).toBe(false);
    expect(authorizeGatewayCapability(request)).toMatchObject({allowed:true,profile:{maxInputBytes:4096,maxOutputTokens:256,
      maxProviderMs:15000,limits:{requests:120,tokens:600000,concurrent:2},tools:[],context:{maxHistoryTurns:0,maxAttachments:0,maxSystemBytes:0}}});
    for(const product of ['flow','web','api','dictation','interview','coatcard'])expect(authorizeGatewayCapability({...request,product}).allowed).toBe(false);
    expect(authorizeGatewayCapability({...request,model:'gemini-3.5-flash-lite'}).allowed).toBe(false);
    expect(authorizeGatewayCapability({...request,tools:['google_search']}).allowed).toBe(false);
    for(const field of ['images','history','systemInstruction','temperature','files','functionDeclarations','toolProfile','responseFormat'])
      expect(authorizeGatewayCapability({...request,input:{text,[field]:[]}}).allowed).toBe(false);
  });
  it('reconstructs only bounded semantic observations and rejects raw text, coordinates, screenshots and duplicates',()=>{
    expect(parseAndroidNextStepSnapshot(text)).toEqual(base);
    expect(validAndroidNextStepInput({text})).toBe(true);
    expect(parseAndroidNextStepSnapshot(JSON.stringify(base,null,2))).toEqual(base);
    expect(parseAndroidNextStepSnapshot(text.replace('"goal":"search_and_play"','"goal":"private query","goal":"search_and_play"'))).toBeNull();
    for(const bad of [
      {...base,taskId:'other'}, {...base,observationId:'other'}, {...base,version:2}, {...base,goal:'send'},
      {...base,stage:'email password'}, {...base,loading:0}, {...base,package:'com.example'}, {...base,query:'private'},
      {...base,targets:[{...node('n0','search_control'),label:'private'}]}, {...base,targets:[{...node('n0','search_control'),bounds:[1,2,3,4]}]},
      {...base,targets:[node('n0','send_button')]}, {...base,targets:[node('message@example.com','search_control')]},
      {...base,targets:[node('n0','search_control'),node('n0','search_field')]}, {...base,targets:Array.from({length:25},(_,i)=>node('n'+i,'search_control'))},
      {...base,targets:[{id:'n0',role:'search_field',enabled:true}]}, {...base,previous:{action:'none',outcome:'blocked'}},
      {...base,previous:{action:'tap',outcome:'none'}}, {...base,previous:{action:'tap',outcome:'verified',text:'private'}},
      {...base,goal:'scroll'}, {...base,scrollDirection:'down'},
      {...base,goal:'scroll',scrollDirection:'diagonal'}, {...base,__proto__:{raw:'not serialized'},extra:'no'},
    ])expect(parseAndroidNextStepSnapshot(JSON.stringify(bad))).toBeNull();
    for(const invalid of ['','not json','[]','{}',text+' '.repeat(4097)])expect(parseAndroidNextStepSnapshot(invalid)).toBeNull();
  });
  it('validates a repeated observe-action-result sequence without relying on application identifiers',()=>{
    expect(parse(proposal('tap',{targetId:'n0'}))).toEqual(proposal('tap',{targetId:'n0'}));
    const focused={...base,stage:'search_surface',previous:{action:'tap',outcome:'uncertain'}};
    expect(parse(proposal('enter_query',{targetId:'n1'}),focused)).toEqual(proposal('enter_query',{targetId:'n1'}));
    const entered={...base,stage:'query_entered',previous:{action:'enter_query',outcome:'verified'}};
    expect(parse(proposal('submit_query',{targetId:'n1'}),entered)).toEqual(proposal('submit_query',{targetId:'n1'}));
    expect(parse(proposal('submit_query',{targetId:'n2'}),entered)).toEqual(proposal('submit_query',{targetId:'n2'}));
    const loading={...base,loading:true,stage:'query_entered',previous:{action:'submit_query',outcome:'partial'}};
    expect(parse(proposal('wait'),loading)).toEqual(proposal('wait'));
    const results={...base,stage:'results',previous:{action:'wait',outcome:'verified'}};
    expect(parse(proposal('tap',{targetId:'n3'}),results)).toEqual(proposal('tap',{targetId:'n3'}));
    const player={...base,stage:'target_open',previous:{action:'tap',outcome:'uncertain'}};
    expect(parse(proposal('tap',{targetId:'n4'}),player)).toEqual(proposal('tap',{targetId:'n4'}));
    expect(parse(proposal('inspect_goal'),{...player,stage:'playing'})).toEqual(proposal('inspect_goal'));
    expect(parse(proposal('ask_user',{reason:'ambiguous'}))).toEqual(proposal('ask_user',{reason:'ambiguous'}));
  });
  it('requires exact observation identity, action shape, role, focus, readiness and source-bound direction',()=>{
    const scroll={...base,goal:'scroll',scrollDirection:'down'};
    expect(parse(proposal('scroll',{targetId:'n6',direction:'down'}),scroll)).toEqual(proposal('scroll',{targetId:'n6',direction:'down'}));
    expect(parse(proposal('scroll',{targetId:'n6',direction:'up'}),scroll)).toBeNull();
    expect(parse(proposal('scroll',{targetId:'n6',direction:'left'}))).toBeNull();
    expect(parse(proposal('tap',{targetId:'n5'}),{...base,goal:'pause'})).toEqual(proposal('tap',{targetId:'n5'}));
    expect(parse(proposal('tap',{targetId:'n8'}),{...base,goal:'navigate'})).toEqual(proposal('tap',{targetId:'n8'}));
    expect(parse(proposal('back',{targetId:'n7'}))).toEqual(proposal('back',{targetId:'n7'}));
    for(const invalid of [
      {...proposal('tap',{targetId:'n0'}),taskId:'other'}, {...proposal('tap',{targetId:'n0'}),observationId:'other'},
      proposal('tap',{targetId:'n999'}),proposal('tap',{targetId:'n9'}),proposal('tap',{targetId:'n0',x:1}),
      proposal('tap',{targetId:'n8'}),proposal('tap',{targetId:'n3'}),proposal('tap',{targetId:'n4'}),
      proposal('enter_query',{targetId:'n1'}),proposal('enter_query',{targetId:'n1',text:'secret'}),
      proposal('submit_query',{targetId:'n2'}),proposal('wait'),proposal('inspect_goal',{success:true}),
      proposal('complete'),proposal('ask_user',{reason:'send message'}),proposal('ask_user',{reason:'ambiguous',choices:['raw text']}),
      proposal('back',{targetId:'n0'}),proposal('scroll',{targetId:'n0',direction:'down'}),
    ])expect(parse(invalid)).toBeNull();
    expect(parse(proposal('tap',{targetId:'n0'}),{...base,loading:true})).toBeNull();
    expect(parse(proposal('tap',{targetId:'n0'}),{...base,targets:[...base.targets,node('n10','search_control')]})).toBeNull();
    expect(parse(proposal('scroll',{targetId:'n6',direction:'down'}),{...base,targets:[...base.targets,node('n10','scrollable')]})).toBeNull();
    expect(parse(proposal('enter_query',{targetId:'n1'}),{...base,stage:'search_surface',targets:[node('n1','search_field')]})).toBeNull();
    expect(parse(proposal('tap',{targetId:'n4'}),{...base,goal:'search',stage:'target_open'})).toBeNull();
    expect(parse(proposal('tap',{targetId:'n4'}),{...base,stage:'paused'})).toBeNull();
    expect(parse(proposal('tap',{targetId:'n4'}),{...base,goal:'play',stage:'paused'})).toEqual(proposal('tap',{targetId:'n4'}));
    expect(parseAndroidNextStep('{"action":"tap"}',text)).toBeNull();
    expect(parseAndroidNextStep('not JSON',text)).toBeNull();
  });
});
