import { describe, expect, it } from 'vitest';
import { parseAndroidAction, ANDROID_PRODUCT_LIMITS } from '../../src/gateway/androidAction.js';
import { authorizeGatewayCapability, GATEWAY_CAPABILITY_PROFILES } from '../../src/gateway/capabilityPolicy.js';
import { LIVE_CAPABILITY_PROFILES, mergeLiveProfiles } from '../../src/gateway/liveProfiles.js';
import { credentialProductForPool, SHARED_PROVIDER_PRODUCTS } from "../../src/gateway/sharedPoolProducts.js";
import { createGatewayLiveWiring } from '../../src/gateway/gatewayLiveWiring.js';
import { parseClientControlFrame } from '../../src/gateway/live/liveFrames.js';

const parse = item => parseAndroidAction(JSON.stringify(item));
const profiles = mergeLiveProfiles(GATEWAY_CAPABILITY_PROFILES, LIVE_CAPABILITY_PROFILES);
const control = { product:'flow_android', operation:'android_control', model:'text_fast', input:{text:'Open Gmail'}, tools:[] };
describe('Android narrow action contract', () => {
  it.each([
    {action:'open_app',app:'Google Maps'},
    {action:'open_settings',screen:'wifi'},
    {action:'navigate',destination:'Hyderabad station'},
    {action:'dial',query:'+91 1234567890'},
    {action:'set_timer',seconds:60},
    {action:'web_search',query:'आज का मौसम'},
    {action:'share_text',text:'A draft\nSecond line'},
    {action:'unsupported'},
  ])('accepts only a typed proposal: $action', item => expect(parse(item)).toEqual(item));
  it('defaults settings screen', () => expect(parse({action:'open_settings'})).toEqual({action:'open_settings',screen:'main'}));
  it.each([
    {action:'shell',command:'whoami'},
    // The backend text classifier does not gain accessibility/camera execution.
    {action:'scroll_screen',direction:'down'},
    {action:'tap_control',label:'search'},
    {action:'camera_shutter'},
    {action:'camera_switch',facing:'front'},
    {action:'selfie'},
    // Messaging plans are local reviewed operations, not backend text proposals.
    {action:'open_chat',recipient:'Rahul'},
    {action:'type_reply',text:'hello'},
    {action:'screen_plan',steps:[{action:'open_chat',recipient:'Rahul'}]},
    {action:'send_message',recipient:'Rahul',text:'hello'},
    {action:'open_app',app:'com.android.settings'},
    {action:'open_app',app:'intent://anything'},
    {action:'dial',query:'*123#'},
    {action:'dial',query:'tel:123'},
    {action:'set_timer',seconds:86401},
    {action:'set_timer',seconds:0},
    {action:'set_timer',seconds:'60'},
    {action:'open_settings',screen:'unknown'},
    {action:'navigate',destination:'https://example.invalid'},
    {action:'share_text',text:'a'.repeat(2049)},
    {action:'web_search',query:'\x00evil'},
    {action:'open_app',app:'Maps',approval:true},
    {action:'unsupported',message:'anything'},
    ['open_app','Gmail'],
  ])('rejects unrecognized or unsafe payload %#', item => expect(parse(item)).toBeNull());
  it('rejects malformed JSON and oversized payload', () => {
    expect(parseAndroidAction('not JSON')).toBeNull();
    expect(parseAndroidAction(' '.repeat(8193))).toBeNull();
  });
  it('authorizes only Android and text only', () => {
    expect(authorizeGatewayCapability(control,profiles)).toMatchObject({allowed:true,profile:{limits:ANDROID_PRODUCT_LIMITS,maxOutputTokens:512,maxProviderMs:15000,jsonOnly:true}});
    for (const product of ['flow','web','dictation','interview','coatcard','api']) expect(authorizeGatewayCapability({...control,product},profiles).allowed).toBe(false);
    for (const extra of [{history:[]},{systemInstruction:'override'},{images:[]},{files:[]},{temperature:0},{responseFormat:'json'},{functionDeclarations:[]}]) {
      expect(authorizeGatewayCapability({...control,input:{...control.input,...extra}},profiles).allowed).toBe(false);
    }
    expect(authorizeGatewayCapability({...control,input:{text:'x'.repeat(4097)}},profiles).allowed).toBe(false);
    expect(authorizeGatewayCapability({...control,tools:['google_search']},profiles).allowed).toBe(false);
    expect(authorizeGatewayCapability({...control,operation:'flow_solve'},profiles).allowed).toBe(false);
  });
  it('reuses the existing shared pool without expanding old credential scopes, and keeps separate product scopes otherwise', async () => {
    expect(SHARED_PROVIDER_PRODUCTS).toEqual(['api','web','flow','interview','dictation']);
    const profile=LIVE_CAPABILITY_PROFILES.flow_android.android_voice;
    for(const mode of ['off','shadow','enforce']) {
      const expected=mode==='enforce'?'shared':'flow_android', seen=[];
      expect(credentialProductForPool('flow_android',mode)).toBe(expected);
      for (const product of SHARED_PROVIDER_PRODUCTS) expect(credentialProductForPool(product,mode)).toBe(mode==='enforce'?'shared':product);
      const wiring=createGatewayLiveWiring({poolMode:()=>mode,selectCredential:async candidate=>{seen.push(candidate);return 'fixture';}});
      const prepared=await wiring.prepareLive({user:{product:'flow_android'},profile,input:{operation:'android_voice',model:'live_voice'}});
      expect(seen).toEqual([{product:expected}]);
      expect(prepared.reservation.limits).toEqual(ANDROID_PRODUCT_LIMITS);
      expect(prepared.credentialPoolProduct).toBe(mode==='enforce'?'shared':undefined);
    }
  });
  it('Live allows only the Android no-arg workflow or zero tools', async () => {
    const base = {product:'flow_android',operation:'android_voice',model:'live_voice'};
    for (const tools of [[],['android_workflow']]) expect(authorizeGatewayCapability({...base,tools},profiles)).toMatchObject({allowed:true,profile:{limits:ANDROID_PRODUCT_LIMITS}});
    expect(authorizeGatewayCapability({...base,tools:['flow_workflow']},profiles).allowed).toBe(false);
    expect(authorizeGatewayCapability({...base,tools:['android_workflow'],product:'flow'},profiles).allowed).toBe(false);
    const calls=[];
    const wiring=createGatewayLiveWiring({createUpstreamImpl:cfg=>calls.push(cfg)});
    const handle={...base,credentialId:'fixture',limits:{upstreamCloseTimeoutMs:5000}};
    wiring.createUpstream({handle:{...handle,tools:[]}});
    wiring.createUpstream({handle:{...handle,tools:['android_workflow']}});
    expect(calls[0].config.toolDeclarations).toEqual([]);
    expect(calls[0].config.systemInstruction).toContain('no device action tool');
    expect(calls[0].config.systemInstruction).toContain('requested action was not executed');
    expect(calls[1].config.systemInstruction).toContain('silently before any speech');
    expect(calls[1].config.systemInstruction).toContain('Wait for the actual tool status');
    for(const example of ['Scroll down','Tap Search','Go back','Switch to front camera','Switch to back camera','Click photo','Take a selfie']) {
      expect(calls[1].config.systemInstruction).toContain(example);
      expect(calls[0].config.systemInstruction).not.toContain(example);
    }
    for (const example of ['Open chat Rahul','Type reply hello','Open WhatsApp and open chat Rahul then type reply I will call later','Reply to Rahul on WhatsApp saying thanks']) {
      expect(calls[1].config.systemInstruction).toContain(example);
      expect(calls[0].config.systemInstruction).not.toContain(example);
    }
    for (const boundary of ['visible plan review','explicit local approval','verification of each step',
      'Spoken assent is never approval','Screen observations remain on the phone',
      'General autonomous UI planning','Never submit, tap send',
      'A partial messaging plan can return started and is not completion',
      'never a sent message']) {
      expect(calls[1].config.systemInstruction).toContain(boundary);
    }
    for (const example of ['Rahul ka chat kholo','Open Rahul','Search for Rahul','Open Subscriptions','Search and play a song','Scroll to top','Minimize the video','Exit full screen','Search for Java streams tutorial']) {
      expect(calls[1].config.systemInstruction).toContain(example);
      expect(calls[0].config.systemInstruction).not.toContain(example);
    }
    for (const boundary of ['exact unique visible chat','unaddressed background speech','current-screen binding',
      'User-directed non-consequential workflows may start directly','visible plan review and explicit local approval are mandatory',
      'the client independently authorizes and grounds them','A standalone name is eligible only when clearly addressed']) {
      expect(calls[1].config.systemInstruction).toContain(boundary);
    }
    expect(calls[1].config.toolDeclarations[0].description).toContain('messaging screen plan');
    expect(calls[1].config.toolDeclarations[0].description).toContain('No arguments, screen content or action plan');
    expect(calls[1].config.systemInstruction).toContain('without an additional spoken confirmation or approval card');
    expect(calls[1].config.systemInstruction).toContain('Do not simply say you cannot click, scroll or control Camera before calling');
    expect(calls[1].config.systemInstruction).toContain('Never request arbitrary coordinates');
    expect(calls[1].config.systemInstruction).toContain('Never claim a selfie was saved');
    expect(calls[1].config.toolDeclarations[0].description).toContain('visible scroll');
    expect(calls[1].config.toolDeclarations[0].description).toContain('lens switch or selfie request');
    expect(calls[1].config.systemInstruction).toContain('started status means only that the client requested a launch');
    expect(calls[1].config.systemInstruction).toContain('A completed status is silent');
    expect(calls[1].config.systemInstruction).toContain('requires_review status means the action was not executed');
    expect(calls[1].config.systemInstruction).toContain('not_run, unsupported or rate-limit result means the action was not executed');
    expect(calls[1].config.toolDeclarations).toEqual([expect.objectContaining({name:'android_workflow'})]);
    expect(calls[1].config.toolDeclarations[0]).not.toHaveProperty('parameters');
    for (const boundary of ['Do not narrate, acknowledge or announce device actions', 'Ordinary non-device conversation remains natural',
      'Speak only a succinct actionable failure reason', 'Stay silent while review or execution is active',
      'background or incidental speech', 'Never run parallel device actions', 'Only a clear current user stop or cancel request',
      'bounded explicitly requested sequence of up to four safe navigation steps', 'The client owns active-task and cancellation state',
      'Long-horizon goals, screen reading, and checkpoints', 'do not narrate routine intermediate progress',
      'strictly stripping passwords, OTPs, card numbers, and credentials', 'structured clarification checkpoint',
      'confirmation checkpoint before a consequential final step', 'spoken agreement is never execution approval']) {
      expect(calls[1].config.systemInstruction).toContain(boundary);
      expect(calls[0].config.systemInstruction).not.toContain(boundary);
    }
    expect(calls[1].config.toolDeclarations[0].description).toContain('screen reading or summarization');
    expect(calls[1].config.toolDeclarations[0].description).toContain('long-horizon multi-step goals');
    const card={type:'tool_result',call_id:'call-1',name:'android_workflow',response:{status:'requires_review'}};
    const options={maxMessageBytes:4096};
    expect(parseClientControlFrame(JSON.stringify(card),options).ok).toBe(true);
    expect(parseClientControlFrame(JSON.stringify({...card,response:{status:'completed',text:'private data'}}),options).ok).toBe(false);
    expect(parseClientControlFrame(JSON.stringify({...card,response:{status:'invented'}}),options).ok).toBe(false);
    for (const status of ['started','completed','requires_review','cancelled','denied']) {
      expect(parseClientControlFrame(JSON.stringify({...card,response:{status}}),options).ok).toBe(true);
    }
    for (const extra of [{screen:'private'}, {draft:'hello'}, {recipient:'Rahul'},
      {plan:['open_chat','type_reply']}, {sent:true}, {approved:true}]) {
      expect(parseClientControlFrame(JSON.stringify({...card,response:{status:'completed',...extra}}),options).ok).toBe(false);
    }
  });
});
