import {describe,it,expect} from 'vitest';
import {mapProviderMessage} from '../../../src/gateway/live/geminiLiveUpstream.js';
import {toClientFrame} from '../../../src/gateway/live/liveFrames.js';
const options={maxMessageBytes:65536,toolNames:new Set(['web_search']),allowVoiceActivity:true};
describe('provider-owned public voice activity evidence',()=>{
 it('preserves normal transcript timing and explicit provider activity, not inferred finality',()=>{
  const [normal]=mapProviderMessage({serverContent:{inputTranscription:{text:'Public fixture',startOffset:'1.000s',endOffset:'2.500s'}}});
  expect(normal).toEqual({type:'transcript',role:'input',text:'Public fixture',final:true,start_ms:1000,end_ms:2500});
  expect(toClientFrame(normal,options).json).toEqual(normal);
  expect(toClientFrame(normal,{...options,allowVoiceActivity:false}).json).toEqual({type:'transcript',role:'input',text:'Public fixture',final:true});
  const [interim]=mapProviderMessage({serverContent:{interimInputTranscription:{text:'partial',startOffset:'1s',endOffset:'2.5s'}}});
  expect(interim).toEqual({type:'transcript',role:'input',text:'partial',final:false});
  const [start]=mapProviderMessage({voiceActivity:{type:'ACTIVITY_START',audioOffset:'1s',privateField:'ignore'}});
  const [end]=mapProviderMessage({voiceActivity:{type:'ACTIVITY_END',audioOffset:'2.500s'}});
  expect(start).toEqual({type:'voice_activity',phase:'start',offset_ms:1000});
  expect(end).toEqual({type:'voice_activity',phase:'end',offset_ms:2500});
  expect(toClientFrame(end,options).json).toEqual(end);
  expect(toClientFrame(end,{...options,allowVoiceActivity:false})).toBeNull();
 });
 it('drops malformed offsets/activity without fabricating evidence',()=>{
  for(const audioOffset of ['invalid','-3s','9999s',1,undefined]){
   expect(mapProviderMessage({voiceActivity:{type:'ACTIVITY_END',audioOffset}})).toEqual([]);
  }
  expect(mapProviderMessage({serverContent:{inputTranscription:{text:'fixture',startOffset:'5s',endOffset:'4s'}}})).toEqual([{type:'transcript',role:'input',text:'fixture',final:true}]);
  expect(toClientFrame({type:'voice_activity',phase:'end',offset_ms:-1},options)).toBeNull();
 });
});
