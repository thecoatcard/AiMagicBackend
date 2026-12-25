import {randomUUID} from 'node:crypto';
const TRACE_VERSION=1;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COMPONENTS=new Set(['renderer','main','workflow','gateway','provider','composio','artifact','scheduler','storage']);
const STAGES=new Set(['prepare','admission','queue','first_token','model','tool','retry','validate','repair','publish','cancel','terminal','heartbeat','poll','persist','render','recover']);
const OUTCOMES=new Set(['started','succeeded','failed','cancelled','unknown','blocked','unavailable']);
const REASONS=new Set(['none','invalid_contract','owner_changed','timeout','quota','rate_limited','provider_unavailable','provider_failed','permission_required','declined','invalid_evidence','validation_failed','connection_lost','cancelled','outcome_unknown','unsupported','storage_unavailable','capacity','stale','other']);
const KEYS=new Set(['v','traceId','spanId','parentSpanId','runRef','attemptRef','gatewayRequestRef','component','stage','outcome','reasonCode','durationMs','seq','timestamp']);
function plainValues(raw){
 if(!raw||typeof raw!=='object'||!([null,Object.prototype].includes(Object.getPrototypeOf(raw))))return null;
 const fields=Reflect.ownKeys(raw);
 if(fields.some(k=>typeof k!=='string'||!KEYS.has(k)))return null;
 const out={};
 for(const k of fields){const d=Object.getOwnPropertyDescriptor(raw,k);if(!d||!Object.hasOwn(d,'value')||!d.enumerable)return null;out[k]=d.value;}
 return out;
}
function validateTraceEvent(raw){
 const e=plainValues(raw);
 if(!e||e.v!==TRACE_VERSION||!UUID.test(typeof e.traceId==='string'?e.traceId:'')||!UUID.test(typeof e.spanId==='string'?e.spanId:'')||!COMPONENTS.has(e.component)||!STAGES.has(e.stage)||!OUTCOMES.has(e.outcome))return null;
 for(const field of ['parentSpanId','runRef','attemptRef','gatewayRequestRef'])if(Object.hasOwn(e,field)&&(typeof e[field]!=='string'||!UUID.test(e[field])))return null;
 if(e.parentSpanId===e.spanId)return null;
 if(!Number.isSafeInteger(e.seq)||e.seq<1||e.seq>1000000||!Number.isSafeInteger(e.timestamp)||e.timestamp<0||e.timestamp>8640000000000000)return null;
 if(Object.hasOwn(e,'durationMs')&&(!Number.isFinite(e.durationMs)||e.durationMs<0||e.durationMs>86400000||e.outcome==='started'))return null;
 if(Object.hasOwn(e,'reasonCode')&&!REASONS.has(e.reasonCode))return null;
 return Object.freeze({...e});
}
// Optional trace metadata is never authorization. Accept only host/server
// generated opaque refs. Never include identity, request contents or secrets.
function traceMetricLabels(raw){
 const e=validateTraceEvent(raw);
 return e?Object.freeze({component:e.component,stage:e.stage,outcome:e.outcome}):null;
}
function summarizeTraceDurations(rows,{minSamples=100}={}){
 const values=rows.map(validateTraceEvent).filter(e=>e&&e.outcome!=='started'&&Number.isFinite(e.durationMs)).map(e=>e.durationMs).sort((a,b)=>a-b);
 const p=q=>values[Math.max(0,Math.ceil(values.length*q)-1)];
 return {count:values.length,p50:values.length>=minSamples?p(.5):null,p95:values.length>=minSamples?p(.95):null,p99:values.length>=minSamples?p(.99):null,method:'nearest_rank'};
}


// Host-owned span recorder. A rejected/disabled sink never changes workflow
// execution, and unobserved stages must never be reported as successful.
function createRunTrace({runRef,attemptRef,traceId=randomUUID(),emit,now=Date.now,monotonic=()=>performance.now(),isCurrent=()=>true}={}){
 if(typeof emit!=='function'||!UUID.test(traceId)||runRef!==undefined&&(typeof runRef!=='string'||!UUID.test(runRef))||attemptRef!==undefined&&(typeof attemptRef!=='string'||!UUID.test(attemptRef)))throw Error('Invalid trace binding');
 let sequence=0;
 const current=()=>isCurrent()===true;
 function record(fields){
  try{
   if(!current())return null;
   const event=validateTraceEvent({v:TRACE_VERSION,traceId,...(runRef&&{runRef}),...(attemptRef&&{attemptRef}),...fields,seq:sequence+1,timestamp:Math.round(now())});
   if(!event||emit(event)===false)return null;
   sequence++;return event;
  }catch{return null;}
 }
 function begin({component,stage,parentSpanId,gatewayRequestRef}={}){
  const spanId=randomUUID(),start=monotonic();
  const fields={spanId,component,stage,...(parentSpanId&&{parentSpanId}),...(gatewayRequestRef&&{gatewayRequestRef})};
  const started=record({...fields,outcome:'started'});
  let finished=false;
  return Object.freeze({spanId,finish(outcome,reasonCode,extraGatewayRef){
   if(finished||!started||outcome==='started')return false;
   const durationMs=Math.max(0,Math.round(monotonic()-start));
   const end=record({...fields,outcome,durationMs,...(reasonCode&&{reasonCode}),...(extraGatewayRef&&{gatewayRequestRef:extraGatewayRef})});
   if(end)finished=true;return !!end;
  }});
 }
 return Object.freeze({traceId,begin});
}

export {TRACE_VERSION,validateTraceEvent,traceMetricLabels,summarizeTraceDurations,createRunTrace};


