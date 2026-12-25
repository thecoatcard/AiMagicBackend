import {createHash} from 'node:crypto';
const schema='public-research-v1';
const topicVocabulary=new Set(('java javac openjdk jdk python javascript typescript rust golang go c cpp dotnet nodejs react spring springboot docker kubernetes linux redis postgresql mysql sqlite tcp http https ipv4 ipv6 dns tls css html webassembly git artificial intelligence ai machine learning deep neural networks computing technology tech software hardware cybersecurity cyber security semiconductors chips cloud data centers science scientific astronomy space climate renewable energy environment ecology geology botany tectonics climatology ocean biology physics chemistry mathematics research economics economy markets trade finance inflation central banks policy politics government elections global international world india indian united states uk europe health medicine public agriculture sports education literature history culture arts film music transport aviation automotive robotics industry sector developments public official release releases version news updates announcements reports headlines documentation docs guide guides reference specifications specification project pages page manual tutorial examples migration concurrency networking streams syntax collections generics exceptions performance threads security architecture latest recent current national daily today study paper report and of for in the on about from with technical').split(' '));
const qualifiers=new Set(['the','a','an','of','for','in','on','and','or','with','from','about','public','official','technical','latest','recent','current','daily','today','news','updates','developments','reports','headlines','industry','sector','research']);
function publicTopicAllowed(value){
 if(typeof value!=='string'||value.length>120||value.trim()!==value||!/^[-A-Za-z0-9 .&]+$/.test(value))return false;
 const words=value.toLowerCase().replace(/node\.js/g,'nodejs').replace(/[&-]/g,' ').split(/\s+/).filter(Boolean);
 if(!words.length||words.length>16||!words.some(w=>topicVocabulary.has(w)&&!qualifiers.has(w)))return false;
 return words.every((w,i)=>topicVocabulary.has(w)||(/^(?:v)?\d{1,2}(?:\.\d{1,2}){0,2}$/.test(w)&&i>0&&/^(?:java|jdk|openjdk|python|nodejs|http|version|release)$/.test(words[i-1])));
}
const clean=(v,max)=>typeof v==='string'&&v.trim()&&v.length<=max&&!/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(v)?v.trim():null;
function canonicalPublicUrl(value,{allowRedirect=false}={}){
 try{
 const u=new URL(value);
 if(u.protocol!=='https:'||u.username||u.password||u.port||!u.hostname.includes('.')||/^\[|^\d+(?:\.\d+){3}$/.test(u.hostname)||/(?:^|\.)(?:localhost|local|internal|lan|home)$/.test(u.hostname))return null;
 if(/%(?:00|0a|0d|2e|2f|5c)/i.test(u.pathname)||u.pathname.includes('//'))return null;
 for(const k of [...u.searchParams.keys()])if(/^utm_|^(?:gclid|fbclid)$/i.test(k))u.searchParams.delete(k);
 if(u.search)return null;
 u.hash='';
 if(!allowRedirect&&u.hostname==='news.google.com')return null;
 return u.href;
 }catch{return null;}
}
function isoDay(value){
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return null;
 const t=Date.parse(value+'T00:00:00Z');return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===value?value:null;
}
const digest=v=>createHash('sha256').update(v).digest('hex');
function makeResearchEvidence(input){
 const kind=input?.kind;
 if(!['feed_metadata','search_excerpt','opened_page'].includes(kind))return null;
 const url=canonicalPublicUrl(input.url,{allowRedirect:kind!=='opened_page'}),title=clean(input.title,300),publisher=clean(input.publisher,150),provider=clean(input.provider,100),subject=clean(input.subject,120);
 if(!url||!title||!publisher||!provider||!subject||!publicTopicAllowed(subject)||!Number.isSafeInteger(input.retrievedAt)||input.retrievedAt<0)return null;
 const passage=clean(input.passage,11000),dates={};
 if(kind==='opened_page'&&!passage)return null;
 for(const role of ['publication','event','updated']){
  const row=input.dates?.[role];if(row===undefined)continue;
  const day=isoDay(row?.day),span=clean(row?.span,600);
  if(!day||!span||kind==='opened_page'&&!passage.includes(span))return null;
  dates[role]={day,span};
 }
 if(kind!=='opened_page'&&dates.event)return null;
 const sourceId='S-'+digest(url).slice(0,24);
 const storyId='T-'+digest(title.toLowerCase().replace(/[^a-z0-9]+/g,' ').trim()).slice(0,24);
 if(input.claims!==undefined&&!Array.isArray(input.claims))return null;
 const claims=kind==='opened_page'?(input.claims||[]).map(span=>clean(span,600)): [];
 if(claims.length>8||claims.some(x=>!x||!passage.includes(x)))return null;
 return {schema,sourceId,storyId,kind,url,publisher,title,provider,subject,retrievedAt:input.retrievedAt,dates,claims:claims.map((span,i)=>({claimId:sourceId+'-'+(i+1),span})),...(passage&&{passage})};
}
function validateResearchEvidence(row){
 if(!row||!Array.isArray(row.claims))return false;
 const rebuilt=makeResearchEvidence({...row,claims:row.claims.map(c=>c?.span)});
 return !!rebuilt&&JSON.stringify(rebuilt)===JSON.stringify(row);
}
export {schema,publicTopicAllowed,canonicalPublicUrl,isoDay,makeResearchEvidence,validateResearchEvidence};

