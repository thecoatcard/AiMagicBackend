import { randomUUID } from 'node:crypto';
import { SCHEDULED_JOB_EMAIL_SCOPE, SCHEDULED_INDIA_NEWS_SCOPE, matchAdditionalRead } from './flowScheduledCapabilities.js';
const WEEKDAYS = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
const PAD = n => String(n).padStart(2,'0');
const dateString = d => d.toISOString().slice(0,10);
const formatter = zone => new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const parts = (date, zone) => Object.fromEntries(formatter(zone).formatToParts(date).filter(x=>x.type!=='literal').map(x=>[x.type,x.value]));
export function invalid(message) { return Object.assign(new Error(message),{statusCode:400,code:'INVALID_SCHEDULE'}); }
const CLARIFICATION_FIELDS=Object.freeze({missing_time:[['time']],missing_recurrence:[['recurrence']],missing_filter:[['filter'],['topic']],missing_date:[['date']],ambiguous_clock:[['time']],ambiguous_zone:[['timezone']],multiple_clocks:[['time']],conflict:[[],['time'],['date']],unsupported:[['capability']],prohibited:[[]],negated:[[]],unavailable:[[]],expired:[['date','time']]});
export const SCHEDULE_CLARIFICATION_MESSAGE='The schedule could not be previewed. Review the required details and try again.';
function clarify(message,reason,requiredFields=[]){
  if(!CLARIFICATION_FIELDS[reason]?.some(fields=>JSON.stringify(fields)===JSON.stringify(requiredFields)))throw Error('Invalid internal schedule clarification.');
  return Object.assign(invalid(message),{clarification:{version:1,reason,requiredFields:[...requiredFields]}});
}

function zoneName(zone) {
  if(typeof zone!=='string'||zone.length>100||!(/^[A-Za-z_]+(?:\/[A-Za-z0-9_+\-]+)+$/.test(zone)||zone==='UTC')) throw clarify('Choose a valid IANA timezone.','ambiguous_zone',['timezone']);
  try { formatter(zone); return zone; } catch { throw clarify('Choose a valid IANA timezone.','ambiguous_zone',['timezone']); }
}
// DST policy: earliest instant on a repeated local minute, shift forward to the
// first valid minute on a gap (never execute a duplicated local occurrence).
function utcForLocal(day,time,zone) {
  const [y,m,d]=day.split('-').map(Number),[h,min]=time.split(':').map(Number);
  const target=Date.UTC(y,m-1,d,h,min), want=day+'T'+time;
  // Sample possible zone offsets on both sides to avoid scanning entire days.
  const offsets=new Set();
  for(const hrs of [-36,-12,0,12,36]){
    const instant=target+hrs*3600_000,p=parts(new Date(instant),zone);
    offsets.add(Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute)-instant);
  }
  const compare = ms => { const p=parts(new Date(ms),zone); return p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute; };
  const exact=[...offsets].map(offset=>target-offset).filter(ms=>compare(ms)===want).sort((a,b)=>a-b);
  if(exact.length)return new Date(exact[0]);
  // Search only on a gap, bounded to 26 hours for date-line transitions.
  const guess=Math.min(...[...offsets].map(offset=>target-offset));
  for(let ms=guess-60_000;ms<=guess+26*3600_000;ms+=60_000) if(compare(ms)>=want)return new Date(ms);
  throw clarify('This date could not be scheduled in that timezone.','conflict',['date']);
}
export function nextOccurrence(schedule,timezone,after=new Date()){
  if(schedule.kind==='once'){
    const at=utcForLocal(schedule.localDate,schedule.time,timezone);
    return at>after?at:null;
  }
  const p=parts(after,timezone);
  const day=new Date(Date.UTC(+p.year,+p.month-1,+p.day));
  for(let i=0;i<8;i++){
    const text=dateString(day);
    if(schedule.kind==='daily'||(schedule.kind==='weekdays'&&day.getUTCDay()>=1&&day.getUTCDay()<=5)||(schedule.kind==='weekly'&&day.getUTCDay()===schedule.dayOfWeek)){
      const at=utcForLocal(text,schedule.time,timezone);
      if(at>after)return at;
    }
    day.setUTCDate(day.getUTCDate()+1);
  }
  throw clarify('Could not calculate the next run.','conflict',['date']);
}
export const EMAIL_SCOPE=SCHEDULED_JOB_EMAIL_SCOPE;
export const NEWS_SCOPE=SCHEDULED_INDIA_NEWS_SCOPE;
const DEVICE_SCOPE=Object.freeze({kind:'device',app:'device',operation:'review_reminder'});
const HANDOFF_SCOPE=Object.freeze({kind:'device',app:'device',operation:'review_handoff'});
const SENSITIVE=/\b(?:delete|erase|wipe|destroy|send|forward|reply|purchase|pay|transfer|password|credential|token|secret|private key|install|grant|permission|bank|credit card|medical|security|malware|execute|shell|terminal|command)\b/i;
// A bounded grammar, not a model or free-form time heuristic. Each supported
// recurrence/date and explicit clock must appear exactly once, at the edges
// of the action or together before/after it. Accept the same intent in any
// of the six orderings, never infer omitted clock or recurrence values.
const SCHEDULE_WHEN = `(?<when>(?:every|each) (?:day|weekday|morning|evening|night|${WEEKDAYS.join('|')})|daily|weekdays|weekly on (?:${WEEKDAYS.join('|')})|on (?:\\d{4}-\\d{2}-\\d{2}|${WEEKDAYS.join('|')})|tomorrow|today)`;
const SCHEDULE_CLOCK = '(?:at\\s+)?(?<h>\\d{1,2})(?::(?<m>\\d{2}))?\\s*(?<ap>am|pm)?';
const SCHEDULE_ACTION = '(?<action>.+?)';
const SCHEDULE_SEPARATOR = '(?:\\s*,\\s*|\\s+)';
const SCHEDULE_ORDERS = [
  [SCHEDULE_ACTION,SCHEDULE_WHEN,SCHEDULE_CLOCK],
  [SCHEDULE_ACTION,SCHEDULE_CLOCK,SCHEDULE_WHEN],
  [SCHEDULE_WHEN,SCHEDULE_CLOCK,SCHEDULE_ACTION],
  [SCHEDULE_CLOCK,SCHEDULE_WHEN,SCHEDULE_ACTION],
  [SCHEDULE_WHEN,SCHEDULE_ACTION,SCHEDULE_CLOCK],
  [SCHEDULE_CLOCK,SCHEDULE_ACTION,SCHEDULE_WHEN]
].map(order=>new RegExp('^'+order.join(SCHEDULE_SEPARATOR)+'$','i'));
function splitSchedule(clean){
  const text=clean.replace(/[.!]$/,'').trim();
  const candidates=new Map();
  for(const pattern of SCHEDULE_ORDERS){
    const parts=pattern.exec(text)?.groups;
    if(!parts)continue;
    const candidate={action:parts.action.trim().replace(/,$/,'').trim(),when:parts.when.toLowerCase().replace(/^each /,'every '),h:parts.h,m:parts.m,ap:parts.ap?.toLowerCase()};
    candidates.set(JSON.stringify(candidate),candidate);
  }
  if(candidates.size>1)throw clarify('Specify one clear task, recurrence and time.','multiple_clocks',['time']);
  if(!candidates.size){
    if([...text.matchAll(/\b(?:at\s+\d{1,2}(?::\d{2})?(?:\s*(?:am|pm)\b)?|\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|\d{2}:\d{2}\b)/gi)].length>1)throw clarify('Specify one clear time.','multiple_clocks',['time']);
    if(!/\b(?:at\s+\d{1,2}|\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|\d{2}:\d{2}\b)/i.test(text))throw clarify('Specify a time, for example every evening at 8 PM.','missing_time',['time']);
    if(/\b(?:once|on a date)\b/i.test(text)&&!new RegExp(SCHEDULE_WHEN,'i').test(text))throw clarify('Choose an explicit date.','missing_date',['date']);
    if(!new RegExp(SCHEDULE_WHEN,'i').test(text))throw clarify('Choose a recurrence or an explicit date.','missing_recurrence',['recurrence']);
    throw clarify('Use a daily, weekdays, weekly weekday, or explicit one-time date with one unambiguous time.','conflict');
  }
  const picked=[...candidates.values()][0];
  // A second clock attached to the action is ambiguous: do not treat an
  // apparent scheduling clause as part of a broad reminder or PC draft.
  if(/\bat\s+\d{1,2}(?::\d{2})?(?:\s*(?:am|pm)\b|\b)/i.test(picked.action)||new RegExp('(?:^|\\s)'+SCHEDULE_WHEN+'$','i').test(picked.action))throw clarify('Specify one clear task, recurrence and time.','multiple_clocks',['time']);
  return picked;
}
export function previewSchedule(instruction, timezone, now=new Date()){
  if(typeof instruction!=='string'||instruction.trim().length<5||instruction.length>500||/[\r\n\x00-\x1f]/.test(instruction))throw clarify('Enter one clear task and schedule.','conflict');
  const clean=instruction.trim().replace(/\s+/g,' ');
  let text=clean.replace(/^(?:could|would|can) you (.+)\?$/i,'$1').replace(/^(?:please |(?:could|would|can) you )/i,'');
  const zoneMatches=[...text.matchAll(/(\b(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{2}:\d{2}))\s+(UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+\-]+)+)\b/gi)];
  if(zoneMatches.length>1)throw clarify('Specify one clear timezone.','ambiguous_zone',['timezone']);
  const explicitZone=zoneMatches[0]?.[2];
  if(explicitZone){const match=zoneMatches[0];text=text.slice(0,match.index)+match[1]+text.slice(match.index+match[0].length);}
  const zone=zoneName(explicitZone?.toUpperCase()==='UTC'?'UTC':explicitZone??timezone);
  const {action:rawAction,when,h,m,ap}=splitSchedule(text),action=rawAction.replace(/^(?:please |(?:could|would|can) you )/i,'').replace(/^schedule (?:a )?reminder to /i,'remind me to ');let hour=Number(h),minute=Number(m??'00');
  if(minute>59||(ap&&(hour<1||hour>12))||(!ap&&(hour>23||h.length!==2||!m)))throw clarify('Use an unambiguous time such as 8 PM or 20:00.','ambiguous_clock',['time']);
  if(ap)hour=hour%12+(ap==='pm'?12:0);
  const time=PAD(hour)+':'+PAD(minute);
  let schedule;
  if(/^(weekdays|every weekday)$/.test(when)){
    schedule={kind:'weekdays',time};
  }else if(/^(daily|every (?:day|morning|evening|night))$/.test(when)){
    if((when.endsWith('morning')&&hour>=12)||(when.endsWith('evening')&&(hour<17||hour>23))||(when.endsWith('night')&&hour>=6&&hour<20))throw clarify('The time conflicts with the requested part of day.','conflict',['time']);
    schedule={kind:'daily',time};
  }else if(when.startsWith('on ')&&WEEKDAYS.includes(when.slice(3))){
    const upcoming=nextOccurrence({kind:'weekly',dayOfWeek:WEEKDAYS.indexOf(when.slice(3)),time},zone,now);
    const upParts=parts(upcoming,zone);
    schedule={kind:'once',time,localDate:`${upParts.year}-${upParts.month}-${upParts.day}`};
  }else{
    const weekday=WEEKDAYS.findIndex(day=>when.endsWith(day));
    if(weekday!==-1)schedule={kind:'weekly',dayOfWeek:weekday,time};
    else{
      const p=parts(now,zone),d=new Date(Date.UTC(+p.year,+p.month-1,+p.day));
      if(when==='tomorrow')d.setUTCDate(d.getUTCDate()+1);
      const localDate=when.startsWith('on ')?when.slice(3):dateString(d);
      if(!/^\d{4}-\d{2}-\d{2}$/.test(localDate)||!Number.isFinite(Date.parse(localDate))||dateString(new Date(localDate))!==localDate)throw clarify('Choose an actual calendar date.','conflict',['date']);
      schedule={kind:'once',time,localDate};
    }
  }
  let scope,title;
  // Normalize summary requests only for registered reads. Preserve device drafts verbatim.
  const readAction=action.replace(/^please /i,'')
    .replace(/(?:,? and (?:give|show|provide) me (?:a )?(?:brief )?summary|,? and summari[sz]e (?:them|the results|it))$/i,'')
    .replace(/^(?:give|show) me (?:a )?(?:brief )?summary of /i,'summarize ');
  const additional=matchAdditionalRead(readAction);
  if(/^(?:check|review|look for|find|summari[sz]e|check and summari[sz]e) (?:my )?(?:job application emails?|job application (?:email )?(?:updates|replies)|(?:gmail|emails?) (?:for|about) job applications?(?: emails?)?)$/i.test(readAction)){
    scope={...EMAIL_SCOPE};title='Check job application emails';
  }else if(/^(?:check|find|summari[sz]e|review|show me) (?:today['â€™]s )?(?:(?:india|indian) news|news (?:from|in|about) india)$/i.test(readAction)){
    scope={...NEWS_SCOPE};title='India daily news';
  }else if(additional){
    ({scope,title}=additional);
  }else if(/^remind me to [a-z0-9][a-z0-9 ,.'!?()/\-]{1,150}$/i.test(action)){
    scope={...DEVICE_SCOPE};title='Reminder: '+action.slice(13);
  }else if(/^on my (?:pc|computer),? [a-z0-9][a-z0-9 ,.'!?()/\-]{1,150}$/i.test(action)){
    if(SENSITIVE.test(action))throw clarify('This sensitive or high-impact action requires direct manual review and cannot be saved as a scheduled task.','prohibited');
    const resource=action.replace(/^on my (?:pc|computer),? /i,'');
    scope={...HANDOFF_SCOPE,resource};title='Device review: '+resource;
  }else {
    // Classify only rejected input. No normalization or transformation may
    // turn a failed/mixed command into an authorized scope.
    if(/^(?:do not|don't|don’t|never)\b/i.test(readAction))throw clarify('No scheduled action was requested.','negated');
    if(SENSITIVE.test(readAction))throw clarify('This action is not supported for scheduling.','prohibited');
    if(/^(?:check|review|find|look for|summari[sz]e) (?:my )?(?:gmail|emails?|gmail emails?|inbox)(?: (?:for|with))?$/i.test(readAction)||/^(?:check|review|find|look for|summari[sz]e) (?:my )?(?:gmail|emails?|gmail emails?|inbox) (?:subject|sender|from)$/i.test(readAction)||/^(?:check|review|find|look for|summari[sz]e) (?:my )?(?:gmail|emails?|gmail emails?|inbox) (?:for|with) .+$/i.test(readAction))
      throw clarify('Choose an explicit subject or sender.','missing_filter',['filter']);
    if(/^(?:check|find|summari[sz]e|review|show me) (?:public )?news(?: (?:about|on))?$/i.test(readAction))throw clarify('Choose an allowed public topic.','missing_filter',['topic']);
    throw clarify('This task is not supported.','unsupported',['capability']);
  }
  const nextRunAt=nextOccurrence(schedule,zone,now);
  if(!nextRunAt)throw clarify('Choose a future time.','expired',['date','time']);
  return {title,instruction:clean,timezone:zone,schedule,scope,nextRunAt:nextRunAt.toISOString(),
    warnings:scope.kind==='device'?(scope.operation==='review_handoff'?['Requires a signed-in device and explicit review; only hands off the draft, never executes it.']:['Requires a signed-in device and explicit review; no automatic control.']):(scope.app==='web'?(scope.operation==='india_daily_news'?['Reads only public India news dated today in India; no arbitrary browsing.']:['Reads only dated (UTC) public headlines about the specified topic; title and publisher metadata, no article browsing. The public topic is sent to the news provider.']):(scope.operation==='check_job_application_emails'?['Reads only matching job application emails; never sends or changes email.']:['Reads only matching last-day Gmail metadata using the displayed subject or sender filter; never sends, modifies or reads email bodies.']))};
}
export function makeId(){return randomUUID();}
