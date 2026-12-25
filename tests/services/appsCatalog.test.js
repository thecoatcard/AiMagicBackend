import { describe, it, expect, beforeEach, vi } from 'vitest';
import { listApps, _resetAppsCache, createAppsCatalogReader } from '../../src/services/appsCatalog.js';
import { createPublicMetadataCache } from '../../src/redis/publicMetadataCache.js';

const testList=options=>listApps({token:null,...options});
const asset = (name, size = 10) => ({ name, size, browser_download_url: `https://example.test/${name}` });
const release = (tag, assets, extra = {}) => ({ tag_name: tag, html_url: `https://example.test/r/${tag}`, published_at: '2026-01-01T00:00:00Z', draft: false, prerelease: false, assets, ...extra });

const fetchFor = (byRepo) => async (url) => {
  const repo = /repos\/([^/]+\/[^/]+)\/releases/.exec(url)[1];
  const body = byRepo[repo];
  if (body === 404) return { ok: false, status: 404 };
  if (body === 500) return { ok: false, status: 500 };
  return { ok: true, status: 200, json: async () => Array.isArray(body)?body.map(rel=>{
    if(!rel||typeof rel!=='object'||!Array.isArray(rel.assets))return rel;
    return {...rel,html_url:rel.html_url?.startsWith('https://example.test/')?`https://github.com/${repo}/releases/tag/${rel.tag_name}`:rel.html_url,
      assets:rel.assets.map(a=>a&&typeof a==='object'&&a.browser_download_url?.startsWith('https://example.test/')?{...a,browser_download_url:`https://github.com/${repo}/releases/download/${rel.tag_name}/${a.name}`}:a)};
  }):body };
};

describe('listApps', () => {
  it('finds stable installers beyond the first provider page without following link URLs', async () => {
    const requests = [];
    const asset = { name: 'AiMagic-Flow-Setup-1.2.3-x64.exe', browser_download_url: 'https://github.com/thecoatcard/AiMagic-Flow/releases/download/v1.2.3/AiMagic-Flow-Setup-1.2.3-x64.exe' };
    const fetchImpl = vi.fn(async raw => {
      const url = new URL(raw);
      if (!url.pathname.includes('/AiMagic-Flow/')) return { ok: true, json: async () => [] };
      requests.push(url);
      return url.searchParams.get('page') === '2'
        ? { ok: true, json: async () => [{ assets: [asset] }] }
        : { ok: true, headers: new Headers({ link: '<https://example.test/do-not-follow>; rel="next"' }),
            json: async () => Array.from({ length: 50 }, () => ({ prerelease: true, assets: [] })) };
    });
    const flow = (await testList({ fetchImpl })).find(app => app.id === 'aimagic-flow');
    expect(flow).toMatchObject({ latest: '1.2.3', history_complete: true });
    expect(requests.map(url => url.origin)).toEqual(['https://api.github.com', 'https://api.github.com']);
  });

  it('marks the history incomplete when a repository reaches the page budget', async () => {
    const fetchImpl = vi.fn(async raw => ({
      ok: true,
      json: async () => raw.includes('/AiMagic-Flow/')
        ? Array.from({ length: 50 }, () => ({ assets: [] })) : [],
    }));
    const flow = (await testList({ fetchImpl })).find(app => app.id === 'aimagic-flow');
    expect(flow).toMatchObject({ available: true, history_complete: false });
    expect(fetchImpl.mock.calls.filter(([url]) => url.includes('/AiMagic-Flow/'))).toHaveLength(4);
  });
  beforeEach(() => _resetAppsCache());

  it('splits one repo into its apps and sorts versions newest first', async () => {
    const items = await testList({ fetchImpl: fetchFor({
      'thecoatcard/flow-dictation': [
        release('v0.1.31', [asset('Flow.Setup.0.0.27.exe'), asset('Flow-Android-0.1.24.apk'), asset('Flow-Android-0.1.24.apk.sha256')]),
        release('v0.1.30', [asset('Flow.Setup.0.0.26.exe'), asset('Flow-Android-0.1.24.apk')]),
        release('v0.1.9', [asset('Flow.Setup.0.0.10.exe')]),
      ],
      'thecoatcard/AiMagic-Flow': [release('v1.0.1', [asset('AiMagic-Flow-Setup-1.0.1-x64.exe'), asset('latest.yml')])],
      'thecoatcard/interview': 404,
    }) });
    const byId = Object.fromEntries(items.map((a) => [a.id, a]));
    expect(byId['flow-dictation-desktop'].versions.map((v) => v.version)).toEqual(['0.0.27', '0.0.26', '0.0.10']);
    expect(byId['flow-dictation-android'].versions).toHaveLength(1);expect(byId['flow-dictation-android'].versions[0].signature).toBe('unverified'); // same APK on two releases appears once
    expect(byId['flow-dictation-android'].versions[0].sha256_url).toBe('https://github.com/thecoatcard/flow-dictation/releases/download/v0.1.31/Flow-Android-0.1.24.apk.sha256');
    expect(byId['aimagic-flow'].latest).toBe('1.0.1');
    expect(byId['interview-copilot']).toMatchObject({ versions: [], latest: null, available: true });
  });

  it.each([{ message: 'fixture' }, [null], [{ assets: {} }], [{ assets: [null] }]])(
    'isolates invalid release data without poisoning other repositories (%j)', async malformed => {
      const base = {
        'thecoatcard/AiMagic-Flow': [release('v1.0.1', [asset('AiMagic-Flow-Setup-1.0.1-x64.exe')])],
        'thecoatcard/interview': 404,
      };
      const initial = await testList({ fetchImpl: fetchFor({ ...base, 'thecoatcard/flow-dictation': malformed }) });
      expect(initial.find(a => a.id === 'aimagic-flow')).toMatchObject({ available: true, latest: '1.0.1' });
      expect(initial.find(a => a.id === 'flow-dictation-desktop')).toMatchObject({
        available: false, latest: null, error: 'Invalid GitHub release data',
      });
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30_001);
      try {
        const recovered = await testList({ fetchImpl: fetchFor({
          ...base, 'thecoatcard/flow-dictation': [release('v1.0.0', [asset('Flow.Setup.1.0.0.exe')])],
        }) });
        expect(recovered.find(a => a.id === 'flow-dictation-desktop')).toMatchObject({ available: true, latest: '1.0.0' });
      } finally { clock.mockRestore(); }
    },
  );

  it('serves the last valid release data when a refresh returns malformed JSON shape', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000_000);
    try {
      const base = { 'thecoatcard/interview': 404, 'thecoatcard/flow-dictation': 404 };
      await testList({ fetchImpl: fetchFor({
        ...base, 'thecoatcard/AiMagic-Flow': [release('v1.0.1', [asset('AiMagic-Flow-Setup-1.0.1-x64.exe')])],
      }) });
      clock.mockReturnValue(10_600_001);
      const apps = await testList({ fetchImpl: fetchFor({ ...base, 'thecoatcard/AiMagic-Flow': { invalid: true } }) });
      expect(apps.find(a => a.id === 'aimagic-flow')).toMatchObject({ available: true, latest: '1.0.1' });
    } finally { clock.mockRestore(); }
  });

  it('shares each cold repository read across concurrent catalogue requests', async () => {
    const fetchImpl = vi.fn(fetchFor({
      'thecoatcard/AiMagic-Flow': 404, 'thecoatcard/interview': 404, 'thecoatcard/flow-dictation': 404,
    }));
    await Promise.all(Array.from({ length: 10 }, () => testList({ fetchImpl })));
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('keeps the last known release and backs off transient refresh failures', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000_000);
    const base = { 'thecoatcard/interview': 404, 'thecoatcard/flow-dictation': 404 };
    try {
      await testList({ fetchImpl: fetchFor({
        ...base, 'thecoatcard/AiMagic-Flow': [release('v1.0.1', [asset('AiMagic-Flow-Setup-1.0.1-x64.exe')])],
      }) });
      clock.mockReturnValue(10_600_001);
      const failed = vi.fn(fetchFor({ ...base, 'thecoatcard/AiMagic-Flow': 500 }));
      await testList({ fetchImpl: failed });
      const cached = await testList({ fetchImpl: failed });
      expect(cached.find(a => a.id === 'aimagic-flow')).toMatchObject({ available: true, latest: '1.0.1' });
      expect(failed.mock.calls.filter(([url]) => url.includes('/AiMagic-Flow/'))).toHaveLength(1);
      clock.mockReturnValue(10_630_001);
      const recovery = await testList({ fetchImpl: fetchFor({
        ...base, 'thecoatcard/AiMagic-Flow': [release('v1.0.2', [asset('AiMagic-Flow-Setup-1.0.2-x64.exe')])],
      }) });
      expect(recovery.find(a => a.id === 'aimagic-flow')).toMatchObject({ latest: '1.0.2' });
    } finally { clock.mockRestore(); }
  });

  it('skips drafts and prereleases, and reports unreachable repos as unavailable', async () => {
    const items = await testList({ fetchImpl: fetchFor({
      'thecoatcard/AiMagic-Flow': [release('v2.0.0', [asset('AiMagic-Flow-Setup-2.0.0-x64.exe')], { draft: true }), release('v1.0.1', [asset('AiMagic-Flow-Setup-1.0.1-x64.exe')])],
      'thecoatcard/flow-dictation': 500,
      'thecoatcard/interview': 404,
    }) });
    expect(items.find((a) => a.id === 'aimagic-flow').versions.map((v) => v.version)).toEqual(['1.0.1']);
    expect(items.find((a) => a.id === 'flow-dictation-desktop').available).toBe(false);
  });
});


describe('shared public replica catalogue',()=>{
  function fakeRedis(now){
    const values=new Map();
    return {status:'ready',values,get:vi.fn(async key=>{const x=values.get(key);return x&&x.expires>now()?x.raw:null;}),
      eval:vi.fn(async(_script,_keys,key,observed,raw,ttl,current,revoked)=>{
        const prior=values.get(key);if(prior&&prior.expires>now()){
          let x;try{x=JSON.parse(prior.raw);}catch{}
          if(x?.v===1&&typeof x.observedAt==='number'&&x.observedAt<=Number(current)&&(x.observedAt>Number(observed)||x.observedAt===Number(observed)&&(x.revoked===true||revoked!=='1')))return 0;
        }
        values.set(key,{raw,expires:now()+Number(ttl)});return 1;
      })};
  }
  it('shares positive public results across replica readers without sharing draft data or warming misses',async()=>{
    let time=10_000;const now=()=>time,redis=fakeRedis(now);
    const shared=createPublicMetadataCache({redis:()=>redis,namespace:'fixture:public:apps',now});
    const a=createAppsCatalogReader({sharedCache:shared,now}),b=createAppsCatalogReader({sharedCache:shared,now});
    const base={
      'thecoatcard/AiMagic-Flow':[release('v1.0.1',[asset('AiMagic-Flow-Setup-1.0.1-x64.exe')],{body:'PRIVATE-FIXTURE-NEVER-CACHE'}),release('draft',[asset('AiMagic-Flow-Setup-9.9.9-x64.exe')],{draft:true})],
      'thecoatcard/flow-dictation':[release('v1.0.1',[asset('Flow.Setup.1.0.1.exe'),asset('Flow-Android-1.0.1.apk')])],
      'thecoatcard/interview':[release('v1.0.1',[asset('Interview-Copilot-Setup-1.0.1-x64.exe')])],
    };
    const fetchImpl=vi.fn(fetchFor(base)),opts={fetchImpl,sharedCache:shared,token:null};
    expect((await a.list(opts))[0].latest).toBe('1.0.1');expect(fetchImpl).toHaveBeenCalledTimes(3);
    const warm=await b.list(opts);expect(warm[0]).toMatchObject({latest:'1.0.1',stale:false});expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(redis.values.size).toBe(3);for(const v of redis.values.values()){expect(v.raw).not.toContain('PRIVATE-FIXTURE');expect(v.raw).not.toContain('9.9.9');}
    time+=600_001;const fail=vi.fn(fetchFor(Object.fromEntries(Object.keys(base).map(k=>[k,500]))));
    expect((await b.list({...opts,fetchImpl:fail}))[0]).toMatchObject({latest:'1.0.1',available:true,stale:true,observed_at:new Date(10_000).toISOString()});
    expect(fail).toHaveBeenCalledTimes(3);
    time=10_000+3_600_001;
    const expired=await b.list({...opts,fetchImpl:fail});
    expect(expired[0]).toMatchObject({available:false,latest:null,stale:false,observed_at:null});
  });
  it('confirmed repository removal tombstone fences older cached releases and stale fallback across readers',async()=>{
    let time=10_000;const now=()=>time,redis=fakeRedis(now);
    const shared=createPublicMetadataCache({redis:()=>redis,namespace:'fixture:public:visibility',now});
    const a=createAppsCatalogReader({sharedCache:shared,now}),b=createAppsCatalogReader({sharedCache:shared,now});
    const base={'thecoatcard/AiMagic-Flow':[release('v1.0.1',[asset('AiMagic-Flow-Setup-1.0.1-x64.exe')])],'thecoatcard/flow-dictation':404,'thecoatcard/interview':404};
    const opts={token:null,sharedCache:shared,fetchImpl:fetchFor(base)};
    expect((await a.list(opts))[0].latest).toBe('1.0.1');
    expect((await b.list(opts))[0].latest).toBe('1.0.1');
    time+=600_001;
    const removed=await a.list({...opts,fetchImpl:fetchFor({...base,'thecoatcard/AiMagic-Flow':404})});
    expect(removed[0].latest).toBeNull();
    const tomb=await shared.read('thecoatcard/AiMagic-Flow',()=>true);expect(tomb.revoked).toBe(true);
    expect(await shared.put('thecoatcard/AiMagic-Flow',{fake:'prior'},()=>true,time-1)).toBe(false);
    const failed=await b.list({...opts,fetchImpl:fetchFor({...base,'thecoatcard/AiMagic-Flow':500})});
    expect(failed[0]).toMatchObject({available:false,latest:null,stale:false});
  });
  it('rejects private/authenticated repo visibility and untrusted release link; falls back to provider on Redis outage',async()=>{
    const remote={status:'ready',get:vi.fn(async()=>{throw Error('Redis off')}),eval:vi.fn(async()=>{throw Error('Redis off')})};
    const shared=createPublicMetadataCache({redis:()=>remote,namespace:'fixture:public:apps'});
    const reader=createAppsCatalogReader({sharedCache:shared});
    const fetchImpl=vi.fn(async url=>{
      if(!url.includes('/releases'))return {ok:true,json:async()=>({private:true,visibility:'private'})};
      throw Error('A private repository must not request releases');
    });
    const hidden=await reader.list({fetchImpl,token:'synthetic',sharedCache:shared});
    expect(hidden.every(a=>!a.available&&a.latest===null)).toBe(true);expect(remote.eval).toHaveBeenCalledTimes(3); // denial timestamps only, never private releases
    const fresh=createAppsCatalogReader({sharedCache:shared});
    const allowed=await fresh.list({token:null,sharedCache:shared,fetchImpl:fetchFor({
      'thecoatcard/AiMagic-Flow':[release('v1.0.1',[{name:'AiMagic-Flow-Setup-1.0.1-x64.exe',size:1,browser_download_url:'https://evil.invalid/file'}]),release('v1.0.0',[asset('AiMagic-Flow-Setup-1.0.0-x64.exe')])],
      'thecoatcard/flow-dictation':404,'thecoatcard/interview':404,
    })});
    expect(allowed[0]).toMatchObject({available:true,latest:'1.0.0',stale:false});
    expect(remote.eval).toHaveBeenCalledTimes(6);
  });
});
