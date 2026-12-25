import { getRedis } from '../redis/client.js';
import { createPublicMetadataCache } from '../redis/publicMetadataCache.js';
// Release catalog for the downloadable apps. Each app is one asset pattern on a public GitHub repo's releases.
// Versions come from the asset file name, so one repo can carry several apps (Flow Dictation: Windows and Android).

export const APPS = [
  {
    id: 'aimagic-flow',
    name: 'AiMagic Flow',
    description: 'Voice dictation, chat and quick answers for Windows.',
    platform: 'windows',
    repo: 'thecoatcard/AiMagic-Flow',
    asset: /^AiMagic-Flow-Setup-(\d+\.\d+\.\d+)-x64\.exe$/,
  },
  {
    id: 'flow-dictation-desktop',
    name: 'Flow Dictation',
    description: 'Push-to-talk dictation for Windows.',
    platform: 'windows',
    repo: 'thecoatcard/flow-dictation',
    asset: /^Flow\.Setup\.(\d+\.\d+\.\d+)\.exe$/,
  },
  {
    id: 'flow-dictation-android',
    name: 'Flow Dictation',
    description: 'Push-to-talk dictation for Android (sideload APK).',
    platform: 'android',
    repo: 'thecoatcard/flow-dictation',
    asset: /^Flow-Android-(\d+\.\d+\.\d+)\.apk$/,
  },
  {
    id: 'interview-copilot',
    name: 'Interview Copilot',
    description: 'Interview practice copilot for Windows.',
    platform: 'windows',
    repo: 'thecoatcard/interview',
    asset: /^Interview-Copilot-Setup-(\d+\.\d+\.\d+)-x64\.exe$/,
  },
];

const TTL_MS = 10 * 60 * 1000;
const RELEASES_PER_PAGE = 50;
const MAX_RELEASE_PAGES = 4;
const HARD_TTL_MS=60*60_000;
const EMPTY_TTL_MS=30_000;
const defaultShared=createPublicMetadataCache({redis:getRedis,namespace:'aimagic:public:apps:v1',hardTtlMs:HARD_TTL_MS});
const RETRY_COOLDOWN_MS = 30_000;

const cmp = (a, b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i];
  return 0;
};

function validReleaseList(value) {
  return Array.isArray(value) && value.every(release => {
    if (!release || typeof release !== 'object' || Array.isArray(release)) return false;
    const assets = release.assets ?? [];
    return Array.isArray(assets) && assets.every(asset =>
      asset && typeof asset === 'object' && !Array.isArray(asset) &&
      typeof asset.name === 'string' && typeof asset.browser_download_url === 'string');
  });
}

async function requestReleases(repo, { fetchImpl = fetch, token = process.env.GITHUB_TOKEN } = {}) {
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'aimagic-backend',
    ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const signal = AbortSignal.timeout(8_000);
  // An authenticated GitHub token can see private repositories. Re-check
  // visibility before using that credential for a public download catalogue.
  if(token){
    const visibility=await fetchImpl(`https://api.github.com/repos/${repo}`,{headers,signal});
    if(!visibility.ok){if(visibility.status===404)throw Object.assign(new Error('Public repository is unavailable'),{code:'PUBLIC_REPO_MISSING'});throw new Error('Public repository visibility could not be verified');}
    const repoInfo=await visibility.json();
    if(repoInfo?.private===true||['private','internal'].includes(repoInfo?.visibility))throw Object.assign(new Error('Public repository is unavailable'),{code:'PUBLIC_REPO_MISSING'});
    if(repoInfo?.private!==false||repoInfo?.visibility!=='public')throw new Error('Public repository visibility could not be verified');
  }
  const releases = [];
  for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
    const url = `https://api.github.com/repos/${repo}/releases?per_page=${RELEASES_PER_PAGE}${page === 1 ? '' : '&page=' + page}`;
    const res = await fetchImpl(url, { headers, signal });
    if (res.status === 404 && page === 1) return { releases: [], historyComplete: false, missing:true };
    if (!res.ok) throw new Error(`GitHub ${res.status}`);
    const batch = await res.json();
    if (!validReleaseList(batch) || batch.length > RELEASES_PER_PAGE) throw new Error('Invalid GitHub release data');
    releases.push(...batch);
    // Use the header only as a continuation hint; never fetch a provider-supplied URL.
    const hasNext = /rel="next"/i.test(res.headers?.get?.('link') ?? '');
    if (!hasNext && batch.length < RELEASES_PER_PAGE) return { releases, historyComplete: true };
  }
  return { releases, historyComplete: false };
}

// Redis stores only bounded, published download metadata derived from the
// three configured public repositories. Never share raw GitHub releases,
// authentication, draft records, arbitrary URLs, or release-note bodies.
function safeAssetUrl(repo,url,fileName){
  if(typeof url!=='string'||url.length>1024||typeof fileName!=='string'||fileName.length>180)return null;
  try{
    const u=new URL(url),parts=u.pathname.split('/').filter(Boolean),r=repo.split('/');
    if(u.protocol!=='https:'||u.hostname!=='github.com'||u.port||u.username||u.password||u.search||u.hash||
       parts.length!==6||parts[0].toLowerCase()!==r[0].toLowerCase()||parts[1].toLowerCase()!==r[1].toLowerCase()||parts[2]!=='releases'||parts[3]!=='download'||!parts[4]||decodeURIComponent(parts[5])!==fileName)return null;
    return u.href;
  }catch{return null;}
}
function safeNotesUrl(repo,url){
  if(typeof url!=='string'||url.length>1024)return null;
  try{
    const u=new URL(url),parts=u.pathname.split('/').filter(Boolean),r=repo.split('/');
    if(u.protocol!=='https:'||u.hostname!=='github.com'||u.port||u.username||u.password||u.search||u.hash||
      parts.length!==5||parts[0].toLowerCase()!==r[0].toLowerCase()||parts[1].toLowerCase()!==r[1].toLowerCase()||parts[2]!=='releases'||parts[3]!=='tag'||!parts[4])return null;
    return u.href;
  }catch{return null;}
}
const validVersion=v=>typeof v==='string'&&v.length<=32&&/^\d+\.\d+\.\d+$/.test(v)&&v.split('.').every(x=>Number.isSafeInteger(Number(x)));
const validDate=v=>v===null||typeof v==='string'&&v.length<=40&&Number.isFinite(Date.parse(v));
const validSize=v=>v===null||Number.isSafeInteger(v)&&v>=0;
const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
function normalizeRepo(repo,catalog){
  const items=APPS.filter(a=>a.repo===repo).map(app=>{
    const byVersion=new Map();
    for(const rel of catalog.releases){
      if(rel.draft||rel.prerelease)continue;
      for(const a of rel.assets??[]){
        const m=app.asset.exec(a.name),url=safeAssetUrl(repo,a.browser_download_url,a.name);
        if(!m||!validVersion(m[1])||!url||byVersion.has(m[1]))continue;
        const sha=(rel.assets??[]).find(s=>s.name===a.name+'.sha256');
        byVersion.set(m[1],{version:m[1],published_at:validDate(rel.published_at)?rel.published_at:null,
          notes_url:safeNotesUrl(repo,rel.html_url),file_name:a.name,size:validSize(a.size)?a.size:null,
          url,sha256_url:sha?safeAssetUrl(repo,sha.browser_download_url,sha.name):null});
      }
    }
    return {id:app.id,versions:[...byVersion.values()].sort((a,b)=>cmp(a.version,b.version))};
  });
  return {items,historyComplete:catalog.historyComplete===true,missing:catalog.missing===true};
}
function validRepoSnapshot(repo,data){
  if(!plain(data)||Object.keys(data).some(k=>!['items','historyComplete','missing'].includes(k))||typeof data.historyComplete!=='boolean'||data.missing!==false||!Array.isArray(data.items))return false;
  const expected=APPS.filter(a=>a.repo===repo);
  if(data.items.length!==expected.length)return false;
  let count=0;
  for(const app of expected){
    const row=data.items.find(x=>x?.id===app.id);
    if(!plain(row)||Object.keys(row).some(k=>!['id','versions'].includes(k))||!Array.isArray(row.versions)||row.versions.length>200)return false;
    const seen=new Set();
    for(const v of row.versions){
      if(!plain(v)||Object.keys(v).some(k=>!['version','published_at','notes_url','file_name','size','url','sha256_url'].includes(k))||
        !validVersion(v.version)||seen.has(v.version)||typeof v.file_name!=='string'||app.asset.exec(v.file_name)?.[1]!==v.version||
        !validDate(v.published_at)||!validSize(v.size)||typeof v.url!=='string'||safeAssetUrl(repo,v.url,v.file_name)!==v.url||
        !(v.notes_url===null||safeNotesUrl(repo,v.notes_url)===v.notes_url)||
        !(v.sha256_url===null||safeAssetUrl(repo,v.sha256_url,v.file_name+'.sha256')===v.sha256_url))return false;
      seen.add(v.version);count++;
    }
  }
  return count>0; // no negative/empty result retained across replicas
}
const snapshotPositive=data=>data.items.some(x=>x.versions.length>0);
function withinAge(hit,now,limit){return !!hit&&now>=hit.observedAt&&now-hit.observedAt<limit;}

export function createAppsCatalogReader({sharedCache=defaultShared,now=()=>Date.now()}={}){
  const cache=new Map(),inFlight=new Map(),failed=new Map();
  async function fetchRepo(repo,options){
    // Explicit injected HTTP clients never accidentally touch the deployed
    // shared Redis. Tests/other isolated readers opt into a fixture cache.
    const shared=Object.hasOwn(options,'sharedCache')?options.sharedCache:options.fetchImpl?null:sharedCache;
    const clock=now(),hit=cache.get(repo),freshLimit=hit&&snapshotPositive(hit.data)?TTL_MS:EMPTY_TTL_MS;
    if(withinAge(hit,clock,freshLimit))return {...hit,stale:false};
    const previousFailure=failed.get(repo);
    if(previousFailure&&clock>=previousFailure.at&&clock-previousFailure.at<RETRY_COOLDOWN_MS){
      if(withinAge(hit,clock,HARD_TTL_MS))return {...hit,stale:true};
      cache.delete(repo);throw previousFailure.error;
    }
    let pending=inFlight.get(repo);
    if(!pending){
      pending=(async()=>{
        let fallback=withinAge(hit,now(),HARD_TTL_MS)?hit:null;
        let fromRedis;try{fromRedis=await shared?.read(repo,d=>validRepoSnapshot(repo,d));}catch{/* optional shared cache */}
        if(fromRedis?.revoked){if(fallback&&fromRedis.observedAt>=fallback.observedAt)fallback=null;cache.delete(repo);}
        else if(fromRedis&&withinAge(fromRedis,now(),HARD_TTL_MS)&&(!fallback||fromRedis.observedAt>fallback.observedAt))fallback=fromRedis;
        if(fromRedis&&!fromRedis.revoked&&withinAge(fromRedis,now(),TTL_MS)){
          if(inFlight.get(repo)===pending){cache.set(repo,fromRedis);failed.delete(repo);}
          return {...fromRedis,stale:false};
        }
        try{
          const data=normalizeRepo(repo,await requestReleases(repo,options));
          const snapshot={observedAt:now(),data};
          if(inFlight.get(repo)===pending){
            failed.delete(repo);cache.set(repo,snapshot);
            if(data.missing){try{await shared?.invalidate(repo,snapshot.observedAt);}catch{/* optional shared cache */}}
            else if(validRepoSnapshot(repo,data)){try{await shared?.put(repo,data,d=>validRepoSnapshot(repo,d),snapshot.observedAt);}catch{/* optional shared cache */}}
          }
          return {...snapshot,stale:false};
        }catch(error){
          if(error?.code==='PUBLIC_REPO_MISSING'){
            if(inFlight.get(repo)===pending){cache.delete(repo);failed.set(repo,{at:now(),error});try{await shared?.invalidate(repo,now());}catch{/* optional shared cache */}}
            throw error;
          }
          if(inFlight.get(repo)===pending){failed.set(repo,{at:now(),error});if(withinAge(fallback,now(),HARD_TTL_MS))cache.set(repo,fallback);else cache.delete(repo);}
          if(withinAge(fallback,now(),HARD_TTL_MS))return {...fallback,stale:true};
          throw error;
        }
      })().finally(()=>{if(inFlight.get(repo)===pending)inFlight.delete(repo);});
      inFlight.set(repo,pending);
    }
    return pending;
  }
  async function list(options={}){
    const failures=new Map(),repos=[...new Set(APPS.map(a=>a.repo))];
    const loaded=new Map(await Promise.all(repos.map(async repo=>{
      try{return [repo,await fetchRepo(repo,options)];}
      catch(error){failures.set(repo,error?.message??String(error));return [repo,null];}
    })));
    return APPS.map(({asset,repo,...app})=>{
      const snapshot=loaded.get(repo),versions=(snapshot?.data.items.find(x=>x.id===app.id)?.versions??[]).map(v=>({...v,signature:'unverified'})).sort((a,b)=>cmp(a.version,b.version));
      return {...app,repo,latest:versions[0]?.version??null,versions,
        available:snapshot!==null,history_complete:snapshot?.data.historyComplete===true,
        stale:snapshot?.stale===true,observed_at:snapshot?new Date(snapshot.observedAt).toISOString():null,
        error:snapshot?.stale?'GitHub release refresh unavailable; showing last confirmed catalogue.':failures.get(repo)??null};
    });
  }
  function reset(){cache.clear();inFlight.clear();failed.clear();}
  return {list,reset};
}
const defaultReader=createAppsCatalogReader();
/** Published stable versions, newest first, with explicit coverage/freshness. */
export const listApps=(options={})=>defaultReader.list(options);
export const _resetAppsCache=()=>defaultReader.reset();
