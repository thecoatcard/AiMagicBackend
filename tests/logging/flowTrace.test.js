import {describe,it,expect} from 'vitest';
import {randomUUID} from 'node:crypto';
import {validateTraceEvent,traceMetricLabels,summarizeTraceDurations} from '../../src/logging/flowTrace.js';
const base={v:1,traceId:randomUUID(),spanId:randomUUID(),runRef:randomUUID(),attemptRef:randomUUID(),component:'workflow',stage:'prepare',outcome:'started',seq:1,timestamp:1000};
it('shared version-1 trace contract rejects all private canaries and accessor fields',()=>{
 expect(validateTraceEvent(base)).toEqual(base);
 for(const field of ['prompt','email','ownerId','url','headers','providerResponse','idempotencyKey','payloadDigest','toolResult','attachment'])expect(validateTraceEvent({...base,[field]:'PRIVATE-CANARY'})).toBeNull();
 expect(validateTraceEvent({...base,reasonCode:'PRIVATE-CANARY'})).toBeNull();
 let calls=0;const e={...base};Object.defineProperty(e,'component',{enumerable:true,get(){calls++;return 'main';}});expect(validateTraceEvent(e)).toBeNull();expect(calls).toBe(0);
 expect(traceMetricLabels(base)).toEqual({component:'workflow',stage:'prepare',outcome:'started'});
 expect(summarizeTraceDurations(Array.from({length:100},(_,n)=>({...base,outcome:'succeeded',durationMs:n+1}))).p99).toBe(99);
 expect(summarizeTraceDurations([{...base,outcome:'succeeded',durationMs:2}]).p95).toBeNull();
});

it('host span recorder measures real start/finish intervals and rejects stale completion',async()=>{
 const {createRunTrace}=await import('../../src/logging/flowTrace.js');let t=1000,current=true;const rows=[];
 const trace=createRunTrace({runRef:randomUUID(),attemptRef:randomUUID(),now:()=>t,monotonic:()=>t,isCurrent:()=>current,emit:e=>rows.push(e)});
 const prep=trace.begin({component:'gateway',stage:'prepare'});t+=5;expect(prep.finish('succeeded')).toBe(true);
 const tool=trace.begin({component:'provider',stage:'model',parentSpanId:prep.spanId});t+=10;expect(tool.finish('unknown','outcome_unknown')).toBe(true);expect(tool.finish('succeeded')).toBe(false);
 const terminal=trace.begin({component:'gateway',stage:'terminal'});current=false;expect(terminal.finish('succeeded')).toBe(false);
 expect(rows.map(x=>x.seq)).toEqual([1,2,3,4,5]);expect(rows.filter(x=>x.durationMs!==undefined).map(x=>x.durationMs)).toEqual([5,10]);expect(rows.every(x=>x.traceId===trace.traceId&&validateTraceEvent(x))).toBe(true);
});
