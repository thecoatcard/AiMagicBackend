// Only these fixed public feeds may be fetched by an unattended task. Feed
// text is untrusted metadata, not instructions. No publisher pages are fetched.
import { SCHEDULED_INDIA_NEWS_SCOPE, validatedCloudScope } from './flowScheduledCapabilities.js';
import {publicTopicAllowed,makeResearchEvidence} from './publicResearchEvidence.js';
export const FLOW_SCHEDULED_NEWS_SCOPE = SCHEDULED_INDIA_NEWS_SCOPE;
const topics=[
  ['Politics','India national politics parliament'],
  ['Policy','India government policy economy'],
  ['Current affairs','India latest national news'],
];
const endpoint='https://news.google.com/rss/search';
const maxBytes=750*1024;
const maxSummary=1150;
const ist=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'});
const day=ms=>ist.format(new Date(ms));
const india=/\b(india|indian|delhi|mumbai|bengaluru|hyderabad|chennai|kolkata|parliament|lok sabha|rajya sabha|modi|bjp|congress|uttar pradesh|maharashtra|bihar|karnataka|kerala|gujarat|tamil nadu|punjab|rajasthan|assam|telangana|andhra pradesh|odisha|west bengal|jammu|kashmir|rbi|sebi|niti aayog)\b/i;
const xmlText=(value)=>String(value||'').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1')
  .replace(/<[^>]*>/g,' ').replace(/&(amp|lt|gt|quot|apos|#39|nbsp);/gi,(_,entity)=>({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'","#39":"'",nbsp:' '})[entity.toLowerCase()])
  .replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\s+/g,' ').trim();
const tag=(xml,name)=>xml.match(new RegExp('<'+name+'(?:\\s[^>]*)?>([\\s\\S]*?)<\\/'+name+'>','i'))?.[1]||'';
const publicText=(value,max)=>xmlText(value).replace(/[*_\x60\[\]<>]/g,' ').slice(0,max).trim();
function articleLink(raw) {
  try {
    const url=new URL(xmlText(raw));
    if(url.origin!=='https://news.google.com'||url.username||url.password||!/^\/(?:rss\/)?articles\/[A-Za-z0-9_-]{20,600}\/?$/.test(url.pathname))return null;
    url.hash='';url.search='';return url.href;
  }catch{return null;}
}
function parse(xml,topic,now,{publicationDay=day,relevant=title=>india.test(title)}={}) {
  if(!/<rss\b/i.test(xml)||/<!DOCTYPE|<!ENTITY/i.test(xml))return [];
  const rows=[];
  for(const item of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)){
    const content=item[1],publisher=publicText(tag(content,'source'),65),url=articleLink(tag(content,'link'));
    let title=publicText(tag(content,'title'),180);
    if(publisher&&title.endsWith(' - '+publisher))title=title.slice(0,-publisher.length-3).trim();
    const published=Date.parse(xmlText(tag(content,'pubDate')));
    if(!url||!publisher||title.length<24||!Number.isFinite(published)||published>now+60_000||publicationDay(published)!==publicationDay(now)||!relevant(title)||/\b(latest news|all news|news headlines|news updates|live updates|top stories)\s*$/i.test(title))continue;
    rows.push({title,publisher,url,published,topic});
    if(rows.length>=12)break;
  }
  return rows;
}
async function boundedText(response,signal){
  if(!response.ok||!response.body?.getReader)throw Error('Feed unavailable');
  const declared=Number(response.headers?.get?.('content-length')||0);
  if(declared>maxBytes)throw Error('Feed too large');
  const reader=response.body.getReader(),decoder=new TextDecoder();let length=0,xml='';
  try {
    while(true){
      if(signal.aborted)throw Error('Feed cancelled');
      const {value,done}=await reader.read();if(done)break;
      length+=value.byteLength;if(length>maxBytes)throw Error('Feed too large');
      xml+=decoder.decode(value,{stream:true});
    }
    return xml+decoder.decode();
  }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
function sameStory(a,b){
  if(a.url===b.url)return true;
  const words=t=>new Set(t.toLowerCase().match(/[a-z0-9]{4,}/g)||[]);
  const x=words(a.title),y=words(b.title);
  return Math.min(x.size,y.size)>2&&[...x].filter(w=>y.has(w)).length/Math.max(x.size,y.size)>=0.75;
}
async function researchNews({signal,now,fetchImpl,queryTopics=topics,publicLocale={hl:"en-IN",gl:"IN",ceid:"IN:en"},publicationDay=day,relevant,label="India",zone="IST"}){
  const timeout=AbortSignal.timeout(8000),combined=signal?AbortSignal.any([signal,timeout]):timeout;
  if(combined.aborted)throw Error('Feed cancelled');
  const result=await Promise.allSettled(queryTopics.map(async ([topic,query])=>{
    const url=new URL(endpoint);
    url.search=new URLSearchParams({q:query+' when:1d',...publicLocale}).toString();
    const response=await fetchImpl(url.href,{signal:combined,redirect:'error',credentials:'omit',headers:{accept:'application/rss+xml, application/xml;q=0.9,text/xml;q=0.8'}});
    return parse(await boundedText(response,combined),topic,now,{publicationDay,relevant});
  }));
  if(signal?.aborted)throw Error('Feed cancelled');
  const picked=[],publishers=new Map();
  const sorted=result.map(r=>r.status==='fulfilled'?r.value.sort((a,b)=>b.published-a.published):[]);
  // Round-robin topics, at most two articles per publisher, no duplicate issue.
  for(let round=0;round<2;round++)for(const rows of sorted){
    const item=rows.find(r=>!picked.some(x=>sameStory(r,x))&&(publishers.get(r.publisher.toLowerCase())||0)<2);
    if(item){picked.push(item);const key=item.publisher.toLowerCase();publishers.set(key,(publishers.get(key)||0)+1);}
  }
  if(!picked.length)return {status:'failed',summary:'No article-level '+label+' headlines dated today ('+zone+') could be verified from the public news feeds. No current-news facts are asserted.',error:'FLOW_SCHEDULED_NEWS_UNAVAILABLE',retryable:true};
  const evidence=[];
  const lines=[label+' headlines for '+publicationDay(now)+' ('+zone+'), from dated publisher entries in Google News. Headlines only; article bodies were not fetched.'];let shown=0;
  for(const item of picked){
    const record=makeResearchEvidence({kind:'feed_metadata',url:item.url,title:item.title,publisher:item.publisher,provider:'Google News RSS',subject:label==='India'?'India news':label,retrievedAt:now,dates:{publication:{day:publicationDay(item.published),span:'Feed pubDate '+new Date(item.published).toISOString()}}});
    if(!record)continue;
    const line='- '+item.topic+': '+record.title+' - '+record.publisher+' [Open article via Google News]('+record.url+')';
    if(Buffer.byteLength([...lines,line].join('\n'))>maxSummary-100)continue;
    lines.push(line);evidence.push(record);shown++;
  }
  if(!shown)return {status:"failed",summary:"Today's "+label+" news entries could not be displayed within the result limit.",error:"FLOW_SCHEDULED_NEWS_UNAVAILABLE",retryable:true};
  if(shown<picked.length||result.some(r=>r.status!=='fulfilled'||!r.value.length)||shown<3)lines.push('Coverage is limited; this is not a comprehensive news briefing.');
  return {status:'succeeded',summary:lines.join('\n'),retryable:false,evidence,coverage:{kind:'feed_metadata',verifiedPages:0,shown,available:picked.length}};
}


export async function researchScheduledIndiaNews({signal,now=Date.now(),fetchImpl=globalThis.fetch}={}){
  return researchNews({signal,now,fetchImpl});
}
const ignored=new Set(['the','of','and','in','for','about','industry','news','latest','recent','updates']);
const utcDay=ms=>new Date(ms).toISOString().slice(0,10);
export async function researchScheduledTopicNews({scope,signal,now=Date.now(),fetchImpl=globalThis.fetch}={}){
  const verified=validatedCloudScope(scope);
  if(verified?.operation!=='public_topic_news'||!publicTopicAllowed(verified.topic))throw Error('Unsupported public news scope');
  const topic=verified.topic;
  const words=[...new Set((topic.toLowerCase().match(/[a-z0-9]{2,}/g)||[]).filter(word=>!ignored.has(word)))];
  // Topic terms must all occur in publisher headline metadata. No account
  // data, URLs, article bodies or private connected data enter the query.
  if(!words.length)throw Error('Public topic needs a meaningful subject');
  const relevant=title=>{
    const heading=new Set(title.toLowerCase().match(/[a-z0-9]{2,}/g)||[]);
    return words.every(word=>heading.has(word));
  };
  const queryTopics=[['Headline',topic],['Developments',topic+' developments'],['Reports',topic+' reports']];
  return researchNews({signal,now,fetchImpl,queryTopics,
    publicLocale:{hl:'en-US',gl:'US',ceid:'US:en'},publicationDay:utcDay,relevant,label:topic,zone:'UTC'});
}

