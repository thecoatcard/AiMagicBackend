import {describe,it,expect,vi} from 'vitest';
import {researchScheduledIndiaNews,FLOW_SCHEDULED_NEWS_SCOPE} from '../../src/services/flowScheduledNews.js';
import {createFlowScheduledExecutor} from '../../src/services/flowScheduledExecution.js';
const accountId='0123456789abcdef01234567',accountEmail='owner@example.invalid';
const now=Date.parse('2026-12-22T12:00:00Z');
const entry=(title,publisher,id,date='Tue, 22 Dec 2026 08:00:00 GMT',host='https://news.google.com/rss/articles/')=>'<item><title>'+title+' - '+publisher+'</title><source>'+publisher+'</source><link>'+host+id.repeat(25)+'</link><pubDate>'+date+'</pubDate><description>DO_NOT_COPY_THIS</description></item>';
const feed=(...items)=>new Response('<rss><channel>'+items.join('')+'</channel></rss>');
const fixtures=[
  entry('India parliament reviews proposed national legislation','Publisher A','a'),
  entry('India government sets out new energy policy priorities','Publisher B','b'),
  entry('Delhi public agencies publish national infrastructure review','Publisher C','c'),
];
const setup=()=>{
  const fetchImpl=vi.fn().mockImplementation(()=>Promise.resolve(feed(...fixtures)));
  const getAccount=vi.fn().mockResolvedValue({_id:accountId,email:accountEmail,status:'active'}),getSdk=vi.fn();
  const executor=createFlowScheduledExecutor({enabled:()=>true,getAccount,getSdk,now:()=>now,fetchImpl});
  const task={accountId,accountEmail,scope:FLOW_SCHEDULED_NEWS_SCOPE};const assertLease=vi.fn().mockResolvedValue(true);
  return {fetchImpl,getAccount,getSdk,assertLease,task,executor,run:changes=>executor.executeFlowScheduledRun({task,assertLease,beginDispatch:async()=>true,...changes})};
};
describe('fixed scope scheduled public news',()=>{
 it('uses three fixed public requests only, no account data, dated article metadata and no duplicated story',async()=>{
  const h=setup(),r=await h.run();expect(r.status).toBe('succeeded');
  expect(h.fetchImpl).toHaveBeenCalledTimes(3);expect(h.getSdk).not.toHaveBeenCalled();expect(h.assertLease).toHaveBeenCalledTimes(3);
  for(const [raw,options] of h.fetchImpl.mock.calls){const url=new URL(raw);expect(url.origin+url.pathname).toBe('https://news.google.com/rss/search');expect(url.searchParams.get('q')).toMatch(/^India .+ when:1d$/);expect(url.searchParams.get('gl')).toBe('IN');expect(raw).not.toContain(accountId);expect(raw).not.toContain(accountEmail);expect(options).toMatchObject({redirect:'error',credentials:'omit',signal:expect.any(AbortSignal)});}
  expect((r.summary.match(/Open article/g)||[]).length).toBe(3);expect(r.summary).toContain('2026-12-22');expect(r.summary).toContain('Headlines only');expect(r.summary).not.toContain('DO_NOT_COPY_THIS');
 });
 it('fails without article evidence: off-date, directory, irrelevant or malicious link',async()=>{
  const fetchImpl=vi.fn(()=>Promise.resolve(feed(entry('India national parliament legislation review','Publisher A','a','Mon, 21 Dec 2026 12:00:00 GMT'),entry('India parliament discusses new national legislation','Publisher A','b',undefined,'https://evil.example/'),entry('India parliament discusses new national legislation','Publisher A','c',undefined,'https://news.google.com/topics/'),entry('International athlete sets new world record abroad','Publisher B','d'))));
  const r=await researchScheduledIndiaNews({fetchImpl,now});expect(r.status).toBe('failed');expect(r.summary).toContain('No article-level');expect(r.retryable).toBe(true);
 });
 it('rejects unrelated or expanded scope, changed owner, cancellation and attached account ID before fetching',async()=>{
  for(const extra of [{scope:{...FLOW_SCHEDULED_NEWS_SCOPE,query:'private'}},{scope:{...FLOW_SCHEDULED_NEWS_SCOPE,region:'US'}},{connectionId:'private'}]){const h=setup();expect((await h.run({task:{...h.task,...extra}})).status).toBe('failed');expect(h.fetchImpl).not.toHaveBeenCalled();}
  const h=setup();h.getAccount.mockResolvedValue({_id:'abc',email:accountEmail,status:'active'});expect((await h.run()).status).toBe('failed');expect(h.fetchImpl).not.toHaveBeenCalled();
  const x=setup();x.assertLease.mockResolvedValueOnce(true).mockResolvedValueOnce(false);expect((await x.run()).status).toBe('failed');expect(x.fetchImpl).not.toHaveBeenCalled();
 });
 it('uses IST rather than UTC for publication day',async()=>{
  const fetchImpl=vi.fn(()=>Promise.resolve(feed(entry('India parliament reviews proposed national legislation','Publisher A','a','Tue, 22 Dec 2026 19:00:00 GMT'))));
  const r=await researchScheduledIndiaNews({fetchImpl,now:Date.parse('2026-12-23T01:00:00Z')});expect(r.status).toBe('succeeded');expect(r.summary).toContain('2026-12-23');
 });
});


describe('public topical news scheduled executor',()=>{
  it('queries only the requested public topic and accepts only relevant same-day headlines',async()=>{
    const {publicTopicScope}=await import('../../src/services/flowScheduledCapabilities.js');
    const h=setup(),scope=publicTopicScope('Java release');
    h.fetchImpl.mockImplementation(async()=>feed(
      entry('Java release brings tools and language updates','Tech Publisher A','j'),
      entry('Java island weather warning unrelated','Other Publisher','k'),
      entry('Java release from last week is out of date','Tech Publisher B','l','Mon, 21 Dec 2026 08:00:00 GMT')));
    const result=await h.run({task:{...h.task,scope}});
    expect(result.status).toBe('succeeded');
    expect(result.summary).toContain('Java release brings tools');
    expect(result.summary).not.toContain('weather warning');
    expect(result.summary).not.toContain('last week');
    expect(result.summary).toContain('UTC');
    for(const [raw,options] of h.fetchImpl.mock.calls){
      const url=new URL(raw);
      expect(url.origin+url.pathname).toBe('https://news.google.com/rss/search');
      expect(url.searchParams.get('q')).toMatch(/^Java release(?: developments| reports)? when:1d$/);
      expect(raw).not.toContain(accountEmail);
      expect(options).toMatchObject({redirect:'error',credentials:'omit'});
    }
    expect(h.getSdk).not.toHaveBeenCalled();
  });
  it('rejects altered scope, injected private topic and malicious URL before fetching',async()=>{
    const {publicTopicScope}=await import('../../src/services/flowScheduledCapabilities.js');
    for(const scope of [{...publicTopicScope('Java release'),limit:99},{...publicTopicScope('Java release'),topic:'my private credentials'},{...publicTopicScope('Java release'),topic:'https://private.example'}]){
      const h=setup();expect((await h.run({task:{...h.task,scope}})).status).toBe('failed');expect(h.fetchImpl).not.toHaveBeenCalled();
    }
  });
});
it('scheduler emits feed-only validated DTO and independently rejects identifier scope before transport',async()=>{
 const {validateResearchEvidence}=await import('../../src/services/publicResearchEvidence.js');
 const {researchScheduledTopicNews}=await import('../../src/services/flowScheduledNews.js');
 const fetchImpl=vi.fn(()=>Promise.resolve(feed(...fixtures)));
 const result=await researchScheduledIndiaNews({fetchImpl,now});expect(result.coverage.verifiedPages).toBe(0);
 expect(result.evidence).toHaveLength(3);expect(result.evidence.every(validateResearchEvidence)).toBe(true);
 expect(result.evidence.every(x=>x.kind==='feed_metadata'&&x.claims.length===0&&!x.dates.event)).toBe(true);
 fetchImpl.mockClear();
 await expect(researchScheduledTopicNews({scope:{kind:'cloud_read',app:'web',operation:'public_topic_news',topic:'Aadhaar 1234 5678 9012',period:'today_utc',limit:6},fetchImpl,now})).rejects.toThrow('Unsupported public news scope');
 expect(fetchImpl).not.toHaveBeenCalled();
});

