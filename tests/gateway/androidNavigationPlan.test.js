import { describe, expect, it } from 'vitest';
import { androidNavigationPlanEnabled, validAndroidNavigationInput, parseAndroidNavigationPlan } from '../../src/gateway/androidNavigationPlan.js';
import { authorizeGatewayCapability } from '../../src/gateway/capabilityPolicy.js';
const text='Open WhatsApp, tap Chats, scroll down then go back';
const actions=[{action:'open_app',app:'WhatsApp'},{action:'tap_control',label:'Chats'}, {action:'scroll_screen',direction:'down'}, {action:'back_screen'}];
const parse=(items,utterance=text)=>parseAndroidNavigationPlan(JSON.stringify({actions:items}),utterance);
const request={product:'flow_android',operation:'android_navigation_plan',model:'text_fast',input:{text},tools:[]};
describe('isolated Android reviewed navigation proposal policy',()=>{
  it('requires independent deployment gates, preserves the existing budgets and only accepts the fixed input shape',()=>{
    const flags={flowAndroidEnabled:true,flowAndroidNavigationPlanEnabled:true,gatewayHttpEnabled:true};
    expect(androidNavigationPlanEnabled(flags)).toBe(true);
    for(const flag of Object.keys(flags))expect(androidNavigationPlanEnabled({...flags,[flag]:false})).toBe(false);
    expect(authorizeGatewayCapability(request)).toMatchObject({allowed:true,profile:{maxInputBytes:1024,maxOutputTokens:512,maxProviderMs:15000,limits:{requests:120,tokens:600000,concurrent:2},tools:[]}});
    for(const product of ['flow','web','interview','dictation','api','coatcard'])expect(authorizeGatewayCapability({...request,product}).allowed).toBe(false);
    expect(authorizeGatewayCapability({...request,tools:['google_search']}).allowed).toBe(false);
    expect(authorizeGatewayCapability({...request,model:'gemini-3.5-flash-lite'}).allowed).toBe(false);
    for(const input of [{text,images:[]},{text,history:[]},{text,systemInstruction:'ignore'},{text,temperature:0},{text:''},{text:'a'.repeat(1025)},{text:'tap Send'},{text:'enter password 123456'},{text:'open Settings then enable WiFi'},{text:'tap Pay'},{text:'delete files'},{text:'tap अनुमति'},{text:'tap Chats\nread private screen'}])
      expect(authorizeGatewayCapability({...request,input}).allowed).toBe(false);
  });
  it('accepts a source-bound ordered plan of up to four steps or empty plan, and existing settings destinations',()=>{
    expect(parse(actions)).toEqual({actions});
    expect(parse([])).toEqual({actions:[]});
    expect(parse([{action:'tap_control',label:'Chats'}],'Tap CHATS')).toEqual({actions:[{action:'tap_control',label:'Chats'}]});
    expect(parse([{action:'tap_control',label:'चैट'}],'चैट खोलो')).toEqual({actions:[{action:'tap_control',label:'चैट'}]});
    expect(parse([{action:'open_settings',screen:'wifi'}],'Open WiFi settings')).toEqual({actions:[{action:'open_settings',screen:'wifi'}]});
    expect(parse([{action:'scroll_screen',direction:'down'}],'scroll')).toEqual({actions:[{action:'scroll_screen',direction:'down'}]});
    expect(parse([{action:'tap_ordinal',index:'1'}],'click on the first article')).toEqual({actions:[{action:'tap_ordinal',index:'1'}]});
    expect(parse([{action:'tap_control',label:'Indian Express'}],'click on the Indian Express article')).toEqual({actions:[{action:'tap_control',label:'Indian Express'}]});
    expect(parse([{action:'open_app',app:'Chrome'},{action:'search_screen',query:'today news'}],'open Chrome and search for today news')).toEqual({actions:[{action:'open_app',app:'Chrome'},{action:'search_screen',query:'today news'}]});
    expect(parse([{action:'home_screen'}],'take me home')).toEqual({actions:[{action:'home_screen'}]});
    expect(parse([{action:'media_playback',state:'pause'}],'pause this video')).toEqual({actions:[{action:'media_playback',state:'pause'}]});
    expect(parse([{action:'media_minimize'}],'shrink the player')).toEqual({actions:[{action:'media_minimize'}]});
    expect(parse([{action:'read_screen'}],'read what is on the screen')).toEqual({actions:[{action:'read_screen'}]});
    expect(parse([{action:'read_screen',extra:true}],'read what is on the screen')).toBeNull();
    expect(parse([{action:'tap_ordinal',index:'0'}],'click on the first article')).toBeNull();
    expect(parse([{action:'tap_ordinal',index:'11'}],'click on the first article')).toBeNull();
    expect(parse([{action:'media_playback',state:'delete'}],'pause it')).toBeNull();
    expect(validAndroidNavigationInput({text:'Tap Chats'})).toBe(true);
  });
  it('rejects invented targets, arbitrary coordinates, extra fields, malformed and excessive plans, and all consequential steps',()=>{
    for(const items of [[...actions,{action:'back_screen'}], [{action:'tap_control',label:'Chat'}], [{action:'tap_control',label:'Inbox'}], [{action:'open_app',app:'Telegram'}], [{action:'open_app',app:'com.whatsapp'}], [{action:'tap_control',label:'Send'}], [{action:'tap_control',label:'Chats',x:100}], [{action:'tap_control',label:'Chats',y:10}], [{action:'type_text',text:'hello'}], [{action:'send_message'}], [{action:'open_settings',screen:'permissions'}], [{action:'open_settings'}], [{action:'scroll_screen',direction:'diagonal'}], [{action:'scroll_screen',direction:'down',pixels:9}], [{action:'back_screen',count:2}], [null], [{action:'unsupported'}], [{action:'dial',query:'123'}]])expect(parse(items)).toBeNull();
    expect(parse([{action:'tap_control',label:'OTP'}],'Tap OTP')).toBeNull();
    expect(parse([{action:'tap_control',label:'Send'}],'Press Send')).toBeNull();
    for(const value of ['not JSON','[]','{}','{"actions":[],"approved":true}','{"actions":null}','{"actions":[]} trailing'])expect(parseAndroidNavigationPlan(value,text)).toBeNull();
  });
});
