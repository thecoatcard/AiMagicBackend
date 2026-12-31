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

describe('v2 structured privacy-safe screen context and rich next-step proposals', () => {
  const el = (id, kind, label, enabled = true, focused = false) => ({ id, kind, label, enabled, focused });
  const v2Base = {
    version: 2,
    taskId,
    observationId,
    objective: 'Open Chrome, read top news article, and draft a note',
    appCategory: 'browser',
    appState: 'results',
    loading: false,
    blocker: 'none',
    elements: [
      el('n0', 'clickable', 'Indian Express'),
      el('n1', 'editable', 'Search or type'),
      el('n2', 'scrollable', 'Article feed'),
      el('n3', 'heading', 'Top Headlines'),
      el('n4', 'media_control', 'Pause'),
      el('n5', 'clickable', 'Send'),
      el('n6', 'clickable', 'Pay Now'),
      el('n7', 'clickable', 'Delete'),
      el('n8', 'clickable', 'Install'),
      el('n9', 'clickable', 'Call'),
      el('n10', 'editable', 'Credit Card'),
      el('n11', 'clickable', 'Disabled button', false),
    ],
    stepHistory: [
      { action: 'open_app', outcome: 'verified' },
      { action: 'search_screen', outcome: 'verified' },
    ],
  };
  const v2Text = JSON.stringify(v2Base);
  const v2Parse = (output, snapshot = v2Base) =>
    parseAndroidNextStep(JSON.stringify(output), JSON.stringify(snapshot));

  it('reconstructs valid v2 structured screen context and rejects unsafe or malformed snapshots', () => {
    expect(parseAndroidNextStepSnapshot(v2Text)).toEqual(v2Base);
    expect(validAndroidNextStepInput({ text: v2Text })).toBe(true);
    expect(authorizeGatewayCapability({
      product: 'flow_android', operation: 'android_next_step', model: 'text_fast',
      input: { text: v2Text }, tools: [],
    }).allowed).toBe(true);

    // Duplicate keys in v2 snapshot are rejected
    expect(parseAndroidNextStepSnapshot(
      v2Text.replace('"appCategory":"browser"', '"appCategory":"evil","appCategory":"browser"')
    )).toBeNull();

    for (const bad of [
      { ...v2Base, objective: 'Enter my password for login' },
      { ...v2Base, objective: 'Use OTP 482910 to verify' },
      { ...v2Base, objective: 'Open com.whatsapp.MainActivity' },
      { ...v2Base, objective: 'Open intent://send' },
      { ...v2Base, objective: 'Line1\nLine2' },
      { ...v2Base, appCategory: 'bank_vault' },
      { ...v2Base, appState: 'hacked' },
      { ...v2Base, blocker: 'arbitrary' },
      { ...v2Base, package: 'com.android.chrome' },
      { ...v2Base, elements: [{ ...el('n0', 'clickable', 'News'), bounds: [0, 0, 100, 100] }] },
      { ...v2Base, elements: [el('n0', 'clickable', 'OTP 123456')] },
      { ...v2Base, elements: [el('n0', 'editable', 'Password')] },
      { ...v2Base, elements: [el('n0', 'clickable', 'com.example.app')] },
      { ...v2Base, elements: [el('n0', 'clickable', 'A'), el('n0', 'clickable', 'B')] },
      { ...v2Base, elements: Array.from({ length: 25 }, (_, i) => el('n' + i, 'clickable', 'Item ' + i)) },
      { ...v2Base, stepHistory: Array.from({ length: 13 }, () => ({ action: 'scroll_screen', outcome: 'verified' })) },
      { ...v2Base, stepHistory: [{ action: 'none', outcome: 'verified' }] },
      { ...v2Base, stepHistory: [{ action: 'open_app', outcome: 'none' }] },
      { ...v2Base, stepHistory: [{ action: 'send_message', outcome: 'verified' }] },
    ]) {
      expect(parseAndroidNextStepSnapshot(JSON.stringify(bad))).toBeNull();
    }
  });

  it('validates all 16 rich typed v2 next-step actions', () => {
    expect(v2Parse(proposal('tap_control', { targetId: 'n0', label: 'Indian Express' })))
      .toEqual(proposal('tap_control', { targetId: 'n0', label: 'Indian Express' }));
    expect(v2Parse(proposal('tap_control', { targetId: 'n4', label: 'Pause' })))
      .toEqual(proposal('tap_control', { targetId: 'n4', label: 'Pause' }));
    expect(v2Parse(proposal('tap_ordinal', { index: '1' })))
      .toEqual(proposal('tap_ordinal', { index: '1' }));
    expect(v2Parse(proposal('scroll_screen', { direction: 'down' })))
      .toEqual(proposal('scroll_screen', { direction: 'down' }));
    expect(v2Parse(proposal('fill_field', { targetId: 'n1', fieldLabel: 'Search or type', text: 'latest tech news', submit: false })))
      .toEqual(proposal('fill_field', { targetId: 'n1', fieldLabel: 'Search or type', text: 'latest tech news', submit: false }));
    expect(v2Parse(proposal('read_screen', { focus: 'article' })))
      .toEqual(proposal('read_screen', { focus: 'article' }));
    expect(v2Parse(proposal('wait_for', { condition: 'loading_complete' }), { ...v2Base, loading: true }))
      .toEqual(proposal('wait_for', { condition: 'loading_complete' }));
    expect(v2Parse(proposal('wait_for', { condition: 'element_visible', targetLabel: 'Top Headlines' })))
      .toEqual(proposal('wait_for', { condition: 'element_visible', targetLabel: 'Top Headlines' }));

    const cookieSnap = {
      ...v2Base,
      blocker: 'cookie_banner',
      elements: [...v2Base.elements, el('n12', 'blocker_dismiss', 'Reject all')],
    };
    expect(v2Parse(proposal('dismiss_blocker', { targetId: 'n12' }), cookieSnap))
      .toEqual(proposal('dismiss_blocker', { targetId: 'n12' }));

    expect(v2Parse(proposal('back_screen'))).toEqual(proposal('back_screen'));
    expect(v2Parse(proposal('home_screen'))).toEqual(proposal('home_screen'));
    expect(v2Parse(proposal('open_app', { app: 'WhatsApp' })))
      .toEqual(proposal('open_app', { app: 'WhatsApp' }));
    expect(v2Parse(proposal('search_screen', { query: 'Hyderabad weather' })))
      .toEqual(proposal('search_screen', { query: 'Hyderabad weather' }));
    expect(v2Parse(proposal('media_playback', { state: 'pause' })))
      .toEqual(proposal('media_playback', { state: 'pause' }));
    expect(v2Parse(proposal('media_minimize'))).toEqual(proposal('media_minimize'));
    expect(v2Parse(proposal('ask_confirmation', { confirmationAction: 'send', summary: 'Send the drafted reply to Rahul' })))
      .toEqual(proposal('ask_confirmation', { confirmationAction: 'send', summary: 'Send the drafted reply to Rahul' }));
    expect(v2Parse(proposal('done', { summary: 'Read the top headline and drafted the note' })))
      .toEqual(proposal('done', { summary: 'Read the top headline and drafted the note' }));
    expect(v2Parse(proposal('clarify', { reason: 'ambiguous', question: 'Which Rahul chat would you like to open?' })))
      .toEqual(proposal('clarify', { reason: 'ambiguous', question: 'Which Rahul chat would you like to open?' }));
  });

  it('enforces strict safety boundaries on v2 proposals (no coordinates, package names, secrets, or unconfirmed consequential actions)', () => {
    for (const invalid of [
      // Coordinates and extra fields
      proposal('tap_control', { targetId: 'n0', label: 'Indian Express', x: 120, y: 340 }),
      proposal('scroll_screen', { direction: 'down', pixels: 500 }),
      proposal('back_screen', { count: 2 }),
      // Unconfirmed consequential tap targets
      proposal('tap_control', { targetId: 'n5', label: 'Send' }),
      proposal('tap_control', { targetId: 'n6', label: 'Pay Now' }),
      proposal('tap_control', { targetId: 'n7', label: 'Delete' }),
      proposal('tap_control', { targetId: 'n8', label: 'Install' }),
      proposal('tap_control', { targetId: 'n9', label: 'Call' }),
      // Wrong label, disabled, or non-clickable element
      proposal('tap_control', { targetId: 'n0', label: 'Invented Label' }),
      proposal('tap_control', { targetId: 'n11', label: 'Disabled button' }),
      proposal('tap_control', { targetId: 'n3', label: 'Top Headlines' }),
      proposal('tap_control', { targetId: 'n1', label: 'Search or type' }),
      // Unsafe fill_field: auto-submit, sensitive field, secrets/OTPs
      proposal('fill_field', { targetId: 'n1', fieldLabel: 'Search or type', text: 'hello', submit: true }),
      proposal('fill_field', { targetId: 'n10', fieldLabel: 'Credit Card', text: 'hello', submit: false }),
      proposal('fill_field', { targetId: 'n1', fieldLabel: 'Search or type', text: 'my otp is 123456', submit: false }),
      proposal('fill_field', { targetId: 'n1', fieldLabel: 'Search or type', text: 'open com.whatsapp', submit: false }),
      // Package names and URIs in open_app / search_screen / done / clarify
      proposal('open_app', { app: 'com.whatsapp' }),
      proposal('open_app', { app: 'intent://settings' }),
      proposal('open_app', { app: 'Delete App' }),
      proposal('search_screen', { query: 'https://evil.example' }),
      proposal('search_screen', { query: 'my password' }),
      proposal('done', { summary: 'Entered OTP 987654' }),
      proposal('clarify', { reason: 'missing_info', question: 'What is your password?' }),
      proposal('ask_confirmation', { confirmationAction: 'pay', summary: 'Pay with card 4111222233334444' }),
      // Out-of-bounds ordinal or invalid enums
      proposal('tap_ordinal', { index: '0' }),
      proposal('tap_ordinal', { index: '11' }),
      proposal('read_screen', { focus: 'passwords' }),
      proposal('wait_for', { condition: 'element_visible' }),
      proposal('wait_for', { condition: 'loading_complete', targetLabel: 'extra' }),
      proposal('media_playback', { state: 'delete' }),
      proposal('ask_confirmation', { confirmationAction: 'hack', summary: 'Do something' }),
      // Mismatched task/observation identity
      { ...proposal('back_screen'), taskId: 'other' },
      { ...proposal('back_screen'), observationId: 'other' },
    ]) {
      expect(v2Parse(invalid)).toBeNull();
    }

    // Cannot dismiss hard blockers or consequential dismiss buttons
    const permSnap = {
      ...v2Base,
      blocker: 'permission',
      elements: [...v2Base.elements, el('n12', 'blocker_dismiss', 'Allow')],
    };
    expect(v2Parse(proposal('dismiss_blocker', { targetId: 'n12' }), permSnap)).toBeNull();
    expect(v2Parse(proposal('tap_ordinal', { index: '1' }), permSnap)).toBeNull();
    expect(v2Parse(proposal('clarify', { reason: 'blocker_requires_user', question: 'Please handle the permission prompt on screen.' }), permSnap))
      .toEqual(proposal('clarify', { reason: 'blocker_requires_user', question: 'Please handle the permission prompt on screen.' }));

    const sneakyCookieSnap = {
      ...v2Base,
      blocker: 'cookie_banner',
      elements: [...v2Base.elements, el('n12', 'blocker_dismiss', 'Accept all')],
    };
    expect(v2Parse(proposal('dismiss_blocker', { targetId: 'n12' }), sneakyCookieSnap)).toBeNull();

    // Cannot scroll when no enabled scrollable element is present
    const noScrollSnap = { ...v2Base, elements: v2Base.elements.filter(e => e.kind !== 'scrollable') };
    expect(v2Parse(proposal('scroll_screen', { direction: 'down' }), noScrollSnap)).toBeNull();

    // Cannot mutate or read while loading is true (only wait_for / clarify allowed)
    const loadingSnap = { ...v2Base, loading: true };
    expect(v2Parse(proposal('tap_control', { targetId: 'n0', label: 'Indian Express' }), loadingSnap)).toBeNull();
    expect(v2Parse(proposal('scroll_screen', { direction: 'down' }), loadingSnap)).toBeNull();
    expect(v2Parse(proposal('read_screen', { focus: 'summary' }), loadingSnap)).toBeNull();
    expect(v2Parse(proposal('done', { summary: 'All done' }), loadingSnap)).toBeNull();
    expect(v2Parse(proposal('ask_confirmation', { confirmationAction: 'send', summary: 'Send now' }), loadingSnap)).toBeNull();
    expect(v2Parse(proposal('wait_for', { condition: 'screen_settled' }), loadingSnap))
      .toEqual(proposal('wait_for', { condition: 'screen_settled' }));
    expect(v2Parse(proposal('clarify', { reason: 'unavailable', question: 'The page is still loading; would you like to stop?' }), loadingSnap))
      .toEqual(proposal('clarify', { reason: 'unavailable', question: 'The page is still loading; would you like to stop?' }));
  });
});
