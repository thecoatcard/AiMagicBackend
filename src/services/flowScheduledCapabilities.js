import { publicTopicAllowed } from './publicResearchEvidence.js';
// Shared, closed registry: preview and worker derive identical scopes; no model
// output, arbitrary tools, URLs, externally supplied queries or writes execute.
export const SCHEDULED_JOB_EMAIL_SCOPE=Object.freeze({
  kind:'cloud_read', app:'gmail', operation:'check_job_application_emails',
  query:'newer_than:1d {subject:application subject:interview subject:assessment subject:recruiter}',limit:25,
});
export const SCHEDULED_INDIA_NEWS_SCOPE=Object.freeze({
  kind:'cloud_read',app:'web',operation:'india_daily_news',region:'IN',period:'today',limit:6,
});
const literalSubject=/^[A-Za-z0-9][A-Za-z0-9 ._&-]{0,79}$/;
const literalSender=/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,100})\.[A-Za-z]{2,24}$/;
const literalTopic=/^[A-Za-z0-9][A-Za-z0-9 .&()-]{0,79}$/;
const unsafeTopic=/\b(?:my|our|your|any|all|private|personal|confidential|secret|password|token|credential|customer|employee|patient|bank account|address|send|delete|execute|ignore|prompt|instructions)\b/i;
const exact=(scope,expected)=>scope!==null&&typeof scope==='object'&&!Array.isArray(scope)
  && Object.keys(scope).length===Object.keys(expected).length
  && Object.entries(expected).every(([k,v])=>Object.hasOwn(scope,k)&&scope[k]===v);
export function gmailMetadataScope(filter,value){
  if(typeof value!=='string'||value.trim()!==value)return null;
  if(filter==='subject'&&!literalSubject.test(value)||filter==='sender'&&!literalSender.test(value)||!['subject','sender'].includes(filter))return null;
  // Quote the literal; grammar excludes quotes, braces, colon and whitespace
  // operators for a sender. The fixed time bound cannot be expanded by input.
  return {kind:'cloud_read',app:'gmail',operation:'check_gmail_metadata',filter,value,
    query:'newer_than:1d '+(filter==='subject'?'subject':'from')+':"'+value+'"',limit:25};
}
export function publicTopicScope(topic){
  if(typeof topic!=='string'||topic.trim()!==topic||!literalTopic.test(topic)||unsafeTopic.test(topic)||!publicTopicAllowed(topic)
      ||!/[A-Za-z]{2}/.test(topic))return null;
  return {kind:'cloud_read',app:'web',operation:'public_topic_news',topic,period:'today_utc',limit:6};
}
export function validatedCloudScope(scope){
  if(exact(scope,SCHEDULED_JOB_EMAIL_SCOPE))return SCHEDULED_JOB_EMAIL_SCOPE;
  if(exact(scope,SCHEDULED_INDIA_NEWS_SCOPE))return SCHEDULED_INDIA_NEWS_SCOPE;
  let expected;
  if(scope?.operation==='check_gmail_metadata')expected=gmailMetadataScope(scope.filter,scope.value);
  if(scope?.operation==='public_topic_news')expected=publicTopicScope(scope.topic);
  return expected&&exact(scope,expected)?expected:null;
}
export function matchAdditionalRead(action){
  const read=/^(?:check|review|find|look for|summari[sz]e) (?:my )?(?:gmail|emails?|gmail emails?|inbox)(?: (?:for|with))? (?:subject(?: containing| matching| contains)?|from|sender)\s+(.+)$/i;
  const subject=/^(?:check|review|find|look for|summari[sz]e) (?:my )?(?:gmail|emails?|gmail emails?|inbox)(?: (?:for|with))? subject(?: containing| matching| contains)?\s+(.+)$/i;
  const match=read.exec(action);
  if(match){
    const supplied=match[1].replace(/^"([^"]+)"$/,'$1');
    if(!match[1].startsWith('"')&&/\b(?:and|then) (?:send|forward|reply|delete|mark|move|archive|change|modify)\b/i.test(supplied))return null;
    const scope=gmailMetadataScope(subject.test(action)?'subject':'sender',supplied);
    if(scope)return {scope,title:scope.filter==='subject'?'Check Gmail by subject':'Check Gmail by sender'};
  }
  const news=/^(?:check|find|summari[sz]e|review|show me) (?:today['â€™]s )?(?:public )?news (?:about|on) (.+)$/i.exec(action);
  const scope=news&&publicTopicScope(news[1]);
  if(scope)return {scope,title:'Public news: '+scope.topic};
  return null;
}

// Public capability descriptors describe the fixed grammar, not provider
// connection state, grants, device availability or authorization.
const commonFields=['time','recurrence','timezone'];
export function scheduledCapabilityCatalog(){
  return {version:1,capabilities:[
    ['check_job_application_emails','cloud_read','read_only',25,'last_day'],
    ['check_gmail_metadata','cloud_read','read_only',25,'last_day','filter'],
    ['india_daily_news','cloud_read','read_only',6,'today_in'],
    ['public_topic_news','cloud_read','read_only',6,'today_utc','topic'],
    ['review_reminder','device','manual_review',null,null,'reminder_text'],
    ['review_handoff','device','manual_review',null,null,'device_draft'],
  ].map(([id,scopeKind,permission,maxRecords,period,extra])=>({id,scopeKind,requiredFields:[...commonFields,...(extra?[extra]:[])],permission,limits:{maxRecords,period},availability:'advisory'})),recurrence:['daily','weekdays','weekly','once'],clock:'12_or_24h',timezone:'iana',dst:{fold:'earlier',gap:'forward'}};
}
