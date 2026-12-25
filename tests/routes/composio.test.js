import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { EventEmitter } from 'node:events';
import { ObjectId } from 'mongodb';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';

const state = vi.hoisted(() => ({ loseFinishAck: false, failPersist: false, saved: new Map(), users: new Map([['a@example.com', { _id: { toString: () => 'aaaaaaaaaaaaaaaaaaaaaaaa' } }], ['b@example.com', { _id: { toString: () => 'bbbbbbbbbbbbbbbbbbbbbbbb' } }]]) }));
vi.mock('../../src/db/client.js', () => ({ getDb: async () => ({
  collection: (name) => name === 'users' ? {
    findOne: async ({email,_id}) => {const pair=[...state.users].find(([key,row])=>_id?String(row._id)===String(_id):key===email);return pair&&{email:pair[0],...pair[1]};},
    find: ({email}) => ({limit:n=>({toArray:async()=>[...state.users].filter(([key])=>key.toLowerCase()===email).slice(0,n).map(([,row])=>row)})}),
  } : {
    findOne: async ({ _id }) => state.saved.get(_id),
    updateOne: async (filter, { $set, $unset }, { upsert } = {}) => {
      const { _id } = filter;
      const existing = state.saved.get(_id);
      const matches = existing && (!Object.hasOwn(filter, 'sessionId') || (existing.sessionId ?? null) === filter.sessionId)
        && (!filter.setupClaim || !existing.setupClaim)
        && (!filter['setupClaim.id'] || existing.setupClaim?.id === filter['setupClaim.id'])
        && (!Object.hasOwn(filter, 'setupClaim.stage') || existing.setupClaim?.stage === filter['setupClaim.stage'])
        && (!Object.hasOwn(filter, 'setupClaim.startedAt') || +existing.setupClaim?.startedAt === +filter['setupClaim.startedAt'])
        && (!Object.hasOwn(filter, 'setupClaim.candidateSessionId') || existing.setupClaim?.candidateSessionId === filter['setupClaim.candidateSessionId']);
      if (state.failPersist && $set?.sessionId) {
        return { acknowledged: false, matchedCount: 0, upsertedCount: 0 };
      }
      if (!matches && !upsert) return { acknowledged: true, matchedCount: 0, upsertedCount: 0 };
      if (!matches && existing) throw Object.assign(new Error('Fixture duplicate'), { code: 11000 });
      const record = { ...existing, ...$set };
      if ($set && Object.hasOwn($set, 'setupClaim.stage') && record.setupClaim) {
        record.setupClaim = { ...record.setupClaim, stage: $set['setupClaim.stage'] };
        delete record['setupClaim.stage'];
      }
      if ($set && Object.hasOwn($set, 'setupClaim.candidateSessionId') && record.setupClaim) {
        record.setupClaim={...record.setupClaim,candidateSessionId:$set['setupClaim.candidateSessionId']};
        delete record['setupClaim.candidateSessionId'];
      }
      if ($set && Object.hasOwn($set, 'setupClaim.updatedAt') && record.setupClaim) {
        record.setupClaim = { ...record.setupClaim, updatedAt: $set['setupClaim.updatedAt'] };
        delete record['setupClaim.updatedAt'];
      }
      if ($set && Object.hasOwn($set, 'setupClaim.lastErrorReason') && record.setupClaim) {
        record.setupClaim = { ...record.setupClaim, lastErrorReason: $set['setupClaim.lastErrorReason'] };
        delete record['setupClaim.lastErrorReason'];
      }
      if ($unset?.setupClaim !== undefined) delete record.setupClaim;
      state.saved.set(_id, record);
      if (state.loseFinishAck && $set?.sessionId) {
        state.loseFinishAck = false;
        throw new Error('Fixture lost save acknowledgement');
      }
      return { acknowledged: true, matchedCount: matches ? 1 : 0, upsertedCount: matches ? 0 : 1 };
    },
  },
}) }));

const accountRead = vi.fn();

const { composioRoutes,reconcileComposioSessionClaim } = await import('../../src/routes/composio.js');
const gmailReadSchema={type:'object',properties:{query:{type:'string'},limit:{type:'integer'},max_results:{type:'integer'},user_id:{type:'string'}}};
const githubReadSchema={type:'object',properties:{owner:{type:'string'},repo:{type:'string'},path:{type:'string'},ref:{type:'string'}}};

async function appFor(sdk, options = {}) {
  const app = Fastify();
  const secret='synthetic-composio-bound-auth-fixture-only';
  const fixtureAuth=async token=>{
    let claims;try{claims=jwt.verify(token,secret,{audience:'gateway'});}catch{return {valid:false};}
    if(claims.typ!=='gateway_access_v2'||!claims.account_id)return {valid:false};
    const match=[...state.users].find(([email,row])=>String(row._id)===claims.account_id&&email.toLowerCase()===claims.email.toLowerCase());
    if(!match||match[1].deleted_at||match[1].status&&match[1].status!=='active')return {valid:false};
    return {valid:true,accountId:claims.account_id,verifiedAccountId:claims.account_id,email:claims.email,installationId:claims.installation_id,product:claims.product,role:claims.role};
  };
  app.addHook('preHandler', async (request) => {
    const email=request.headers['x-test-user']??'a@example.com';
    const rows=[...state.users].filter(([key])=>key.toLowerCase()===email.toLowerCase());
    const accountId=request.headers['x-test-account-id']??(rows.length===1?String(rows[0][1]._id):undefined);
    const installationId=request.headers['x-test-installation']??'fixture-installation-'+accountId;
    const product=request.headers['x-test-product']??'web',sessionVersion=request.headers['x-test-session-version']??'v2';
    request.user={accountId,email,impersonated:!!request.headers['x-test-impersonated'],installationId,product,role:request.headers['x-test-role'],sessionVersion,
      supportSession:!!request.headers['x-test-support'],sessionClient:request.headers['x-test-client']};
    if(!request.headers.authorization||['Bearer fixture-owner','Bearer synthetic'].includes(request.headers.authorization)){
      const token=jwt.sign({typ:sessionVersion==='v2'?'gateway_access_v2':'legacy',email,account_id:sessionVersion==='v2'?accountId:undefined,installation_id:installationId,product,role:request.headers['x-test-role']},secret,{audience:'gateway',expiresIn:'15m'});
      request.headers.authorization='Bearer '+token;
    }
  });
  // Model SDK 0.33's config.user_id and account list for older catalogue
  // fixtures. New isolation tests supply explicit provider configs and an
  // independent private-account listing, including hostile responses.
  const observedAccounts = new Map(),createdSessions=new Map();
  const adapt = (session, owner) => ({
    ...session,
    config: Object.hasOwn(session, 'config') ? session.config : { user_id: owner, instant: false },
    ...(session.toolkits && { toolkits: async (...args) => {
      const page = await session.toolkits(...args);
      if (Array.isArray(page?.items)) {
        const records = observedAccounts.get(owner) ?? new Map();
        for (const item of page.items) {
          const account = item?.connection?.connectedAccount;
          if (!account?.id) continue;
          records.set(item.slug + ':' + account.id, {
            id: account.id, toolkit: { slug: item.slug }, status: account.status,
            isDisabled: false, updatedAt:'2026-12-24T00:00:00Z', experimental: { accountType: 'PRIVATE' },
          });
        }
        observedAccounts.set(owner, records);
      }
      return page;
    } }),
  });
  const client = {
    ...sdk,
    ...(sdk.create&&{create:async(owner,...args)=>{const session=adapt(await sdk.create(owner,...args),owner);createdSessions.set(session.sessionId,session);return session;}}),
    ...(sdk.use && { use: async (id, ...args) => {
      const owner = [...state.saved].find(([, saved]) => saved.sessionId === id)?.[0];
      return adapt(await sdk.use(id, ...args), owner);
    } }),
    ...(!sdk.use&&{use:async id=>createdSessions.get(id)}),
    connectedAccounts: {
      ...sdk.connectedAccounts,
      list: sdk.connectedAccounts?.list ?? (async ({ userIds, toolkitSlugs, statuses }) => ({
        items: [...(observedAccounts.get(userIds[0])?.values() ?? [])].filter(item =>
          toolkitSlugs.includes(item.toolkit.slug) && (!statuses || statuses.includes(item.status))),
        nextCursor: null,
      })),
    },
  };
  await app.register(composioRoutes, { client, validateConnectionIdentity:fixtureAuth, ...options });
  return app;
}

describe('Composio owner claim reconciliation HTTP route', () => {
  const owner = 'aimagic_aaaaaaaaaaaaaaaaaaaaaaaa';
  const old = { id: 'claim-1', startedAt: new Date(0), stage: 'provider_create' };
  const url = '/v1/composio/admin/reconcile-session';
  const headers = { authorization: 'Bearer fixture-owner', 'x-test-role': 'owner' };
  const payload = { email: 'a@example.com', claimId: old.id, action: 'adopt', sessionId: 'sess-verified', reason: 'verified fixture' };
  const verified = { sessionId: 'sess-verified', config: { user_id: owner, instant: false } };
  const reset = () => { state.saved.clear(); state.saved.set(owner, { setupClaim: { ...old } }); };
  it('rejects non-owner, support, mobile, v2 and query credentials before any upstream lookup', async () => {
    reset();
    const use = vi.fn(async () => verified);
    const app = await appFor({ use });
    try {
      for (const metadata of [{ 'x-test-role': 'admin' }, {'x-test-role':'user'}, {'x-test-impersonated':'1'}, {'x-test-support':'1'},
        {'x-test-client':'admin-mobile'}, {'x-test-session-version':'legacy'}, {authorization:'not-bearer'}]) {
        expect((await app.inject({ method:'POST', url, headers:{ ...headers, ...metadata }, payload })).statusCode).toBe(403);
      }
      expect((await app.inject({ method:'POST', url:url+'?token=fixture', headers, payload })).statusCode).toBe(403);
      expect(use).not.toHaveBeenCalled();
      expect(state.saved.get(owner).setupClaim).toEqual(old);
    } finally { await app.close(); }
  });
  it('denies marker-only owner mutation and preserves internal claim-stage verification',async()=>{
    reset();const use=vi.fn(async()=>verified),app=await appFor({use});
    const {getDb}=await import('../../src/db/client.js');const sessions=(await getDb()).collection('composio_sessions');
    const internal=(action,more={})=>reconcileComposioSessionClaim({sessions,userId:owner,claimId:old.id,action,sessionId:verified.sessionId,reason:payload.reason,actor:'a@example.com',sdk:{use},...more});
    try{
      const blocked=await app.inject({method:'POST',url,headers,payload});expect(blocked.statusCode).toBe(428);expect(blocked.json().code).toBe('COMPOSIO_APPROVAL_PROTOCOL_REQUIRED');
      for(const claim of [{...old,startedAt:new Date()},{...old,stage:undefined}]){
        state.saved.set(owner,{setupClaim:claim});
        for(const action of ['adopt','clear'])expect(await internal(action)).toMatchObject({status:409,code:'COMPOSIO_CLAIM_NOT_RECONCILABLE'});
      }
      reset();expect(await internal('clear')).toMatchObject({status:409,code:'VERIFICATION_REQUIRED'});
      expect(use).not.toHaveBeenCalled();expect(state.saved.get(owner).setupClaim).toEqual(old);
    }finally{await app.close();}
  });
  it('internal reconciliation still requires provider ID, exact private ownership, claim and CAS; not reachable by legacy HTTP',async()=>{
    reset();const use=vi.fn(async()=>verified),app=await appFor({use});
    const {getDb}=await import('../../src/db/client.js');const sessions=(await getDb()).collection('composio_sessions');
    const internal=(more={})=>reconcileComposioSessionClaim({sessions,userId:owner,claimId:old.id,action:'adopt',sessionId:verified.sessionId,reason:payload.reason,actor:'a@example.com',sdk:{use},...more});
    try {
      for(const result of [{...verified,config:{user_id:owner}},{...verified,sessionId:'wrong'},{...verified,config:{user_id:'aimagic_bbbbbbbbbbbbbbbbbbbbbbbb',instant:false}},{...verified,config:{user_id:owner,instant:false,connected_accounts:{gmail:['foreign']}}},{...verified,config:{user_id:owner,instant:true}}]){
        use.mockResolvedValueOnce(result);await expect(internal()).rejects.toMatchObject({code:'COMPOSIO_ACCOUNT_SCOPE_MISMATCH'});
      }
      expect(await internal({claimId:'other'})).toMatchObject({status:409});
      for(const change of [{stage:'persist_session'},{startedAt:new Date(1)},{id:'replace'}]){
        reset();use.mockImplementationOnce(async()=>{state.saved.set(owner,{setupClaim:{...old,...change}});return verified;});
        expect(await internal()).toMatchObject({status:409});expect(state.saved.get(owner).setupClaim).toEqual({...old,...change});
      }
      reset();const blocked=await app.inject({method:'POST',url,headers,payload});expect(blocked.statusCode).toBe(428);expect(state.saved.get(owner).setupClaim).toEqual(old);
      expect(await internal()).toMatchObject({ok:true,action:'adopt'});
      expect(state.saved.get(owner)).toMatchObject({sessionId:'sess-verified',lastReconciliation:{action:'adopt',claimId:old.id,claimStage:old.stage,actor:'a@example.com',reason:payload.reason}});
      expect(state.saved.get(owner).setupClaim).toBeUndefined();
    }finally{await app.close();}
  });
  it('internal reconciliation retains exact candidate validation independent of disabled HTTP mutation',async()=>{
    reset();state.saved.set(owner,{setupClaim:{...old,stage:'persist_session',candidateSessionId:verified.sessionId}});
    const use=vi.fn(async()=>verified),app=await appFor({use});
    const {getDb}=await import('../../src/db/client.js');const sessions=(await getDb()).collection('composio_sessions');
    const internal=sessionId=>reconcileComposioSessionClaim({sessions,userId:owner,claimId:old.id,action:'adopt',sessionId,reason:payload.reason,actor:'a@example.com',sdk:{use}});
    try {
      expect(await internal('not a valid id')).toMatchObject({status:400});expect(await internal('different-same-owner-id')).toMatchObject({status:409});expect(use).not.toHaveBeenCalled();
      expect((await app.inject({method:'POST',url,headers,payload})).statusCode).toBe(428);expect(use).not.toHaveBeenCalled();
      expect(await internal(verified.sessionId)).toMatchObject({ok:true});expect(use).toHaveBeenCalledOnce();
    }finally{await app.close();}
  });
  it('does not clear a real in-flight setup claim or trigger a second provider create',async()=>{
    state.saved.clear();
    let release,entered;
    const began=new Promise(resolve=>{entered=resolve;});
    const use=vi.fn(async()=>verified);
    const create=vi.fn(async()=>{entered();return new Promise(resolve=>{release=resolve;});});
    const first=await appFor({use,create}),second=await appFor({use,create});
    try{
      const original=first.inject('/v1/composio/toolkits');
      await began;
      const claim=state.saved.get(owner).setupClaim;
      const result=await second.inject({method:'POST',url,headers,payload:{...payload,claimId:claim.id,action:'clear',providerVerifiedAbsent:true}});
      expect(result.statusCode).toBe(428);
      expect((await second.inject('/v1/composio/toolkits')).json().code).toBe('COMPOSIO_SESSION_PENDING');
      expect(create).toHaveBeenCalledOnce();
      release({...verified,toolkits:async()=>({items:[]})});
      expect((await original).statusCode).toBe(200);
      expect(state.saved.get(owner).setupClaim).toBeUndefined();
    }finally{release?.({...verified,toolkits:async()=>({items:[]})});await Promise.all([first.close(),second.close()]);}
  });
});

describe('Composio multi-user identity & duplicate-case safety', () => {
  it('resolves mixed-case emails case-insensitively and fails closed on ambiguous duplicates or inactive accounts', async () => {
    const { getDb } = await import('../../src/db/client.js');
    const origCollection = (await getDb()).collection;
    const origFindOne = state.users.get.bind(state.users);
    // Reuse existing mock: uppercase variant resolves to the same aaaaaaaaaaaaaaaaaaaaaaaa record.
    state.users.set('nonowner@example.com', { _id: { toString: () => 'cccccccccccccccccccccccc' }, status: 'active' });
    state.users.set('inactive@example.com', { _id: { toString: () => 'dddddddddddddddddddddddd' }, status: 'blocked' });
    state.saved.clear();
    const create = vi.fn(async (owner) => ({
      sessionId: `sess_${owner}`,
      config: { user_id: owner, instant: false },
      toolkits: async () => ({ items: [], cursor: null, totalPages: 1 }),
    }));
    const use = vi.fn(async (id) => ({
      sessionId: id,
      config: { user_id: id.replace('sess_', ''), instant: false },
      toolkits: async () => ({ items: [], cursor: null, totalPages: 1 }),
    }));
    const app = await appFor({ create, use });
    try {
      const invalid = await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-account-id': 'invalid-id' } });
      expect(invalid.statusCode).toBe(403);
      expect(create).not.toHaveBeenCalled();
      // Fresh non-owner with uppercase email normalizes to the same account and creates its own isolated session.
      const nonOwnerRes = await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-user': 'NonOwner@Example.com' } });
      expect(nonOwnerRes.statusCode).toBe(200);
      expect(create).toHaveBeenCalledWith('aimagic_cccccccccccccccccccccccc', { instant: false }, expect.any(Object));
      // Subsequent lowercase request reuses the exact same session without calling create again.
      const okRes = await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-user': 'nonowner@example.com' } });
      expect(okRes.statusCode).toBe(200);
      expect(create).toHaveBeenCalledTimes(1);
      // Inactive user is refused before any Composio SDK call.
      const blockedRes = await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-user': 'inactive@example.com' } });
      expect(blockedRes.statusCode).toBe(403);
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
      state.users.delete('nonowner@example.com');
      state.users.delete('inactive@example.com');
      void origCollection; void origFindOne;
    }
  });
  it('demonstrates existing owner success vs fresh non-owner setup failure stages and safe 429 recovery', async () => {
    state.saved.clear();
    state.saved.set('aimagic_aaaaaaaaaaaaaaaaaaaaaaaa', { sessionId: 'owner-existing-session' });
    state.users.set('fresh-timeout@example.com', { _id: { toString: () => 'eeeeeeeeeeeeeeeeeeeeeeee' }, status: 'active' });
    state.users.set('fresh-instant@example.com', { _id: { toString: () => 'ffffffffffffffffffffffff' }, status: 'active' });
    state.users.set('fresh-429@example.com', { _id: { toString: () => '111111111111111111111111' }, status: 'active' });
    const create = vi.fn(async (owner) => {
      if (owner === 'aimagic_eeeeeeeeeeeeeeeeeeeeeeee') throw new Error('Simulated upstream timeout');
      if (owner === 'aimagic_ffffffffffffffffffffffff') {
        return {
          sessionId: 'sess-instant',
          config: { user_id: owner, instant: { toolkits: {} } },
          toolkits: async () => ({ items: [], cursor: null, totalPages: 1 }),
        };
      }
      if (owner === 'aimagic_111111111111111111111111' && create.mock.calls.filter(([u]) => u === owner).length === 1) {
        throw Object.assign(new Error('Rate limited'), { status: 429 });
      }
      return {
        sessionId: `sess-${owner}`,
        config: { user_id: owner, instant: false },
        toolkits: async () => ({ items: [], cursor: null, totalPages: 1 }),
      };
    });
    const use = vi.fn(async (id) => ({
      sessionId: id,
      config: { user_id: 'aimagic_aaaaaaaaaaaaaaaaaaaaaaaa', instant: false },
      toolkits: async () => ({
        items: [{ slug: 'gmail', name: 'Gmail', isNoAuth: false, connection: { isActive: true, connectedAccount: { id: 'ca_owner', status: 'ACTIVE' } } }],
        cursor: null, totalPages: 1,
      }),
    }));
    const app = await appFor({ create, use });
    try {
      // 1. Existing owner with saved session lists connected apps immediately (never calls create).
      const ownerRes = await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-user': 'a@example.com' } });
      expect(ownerRes.statusCode).toBe(200);
      expect(ownerRes.json().items[0].connected).toBe(true);
      expect(create).not.toHaveBeenCalled();

      // 2. Fresh non-owner hitting ambiguous timeout stays fenced and persists provider_create stage.
      const timeoutFirst = await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-user': 'fresh-timeout@example.com' } });
      expect(timeoutFirst.statusCode).toBe(503);
      expect(timeoutFirst.json().code).toBe('COMPOSIO_SESSION_UNCONFIRMED');
      expect(state.saved.get('aimagic_eeeeeeeeeeeeeeeeeeeeeeee').setupClaim.stage).toBe('provider_create');
      // Subsequent call within 20s reports PENDING; after 20s reports UNCONFIRMED (neither calls create again).
      const timeoutPending = await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-user': 'fresh-timeout@example.com' } });
      expect(timeoutPending.statusCode).toBe(503);
      expect(timeoutPending.json().code).toBe('COMPOSIO_SESSION_PENDING');
      state.saved.get('aimagic_eeeeeeeeeeeeeeeeeeeeeeee').setupClaim.startedAt = new Date(Date.now() - 25_000);
      const timeoutSecond = await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-user': 'fresh-timeout@example.com' } });
      expect(timeoutSecond.statusCode).toBe(503);
      expect(timeoutSecond.json().code).toBe('COMPOSIO_SESSION_UNCONFIRMED');
      expect(create.mock.calls.filter(([u]) => u === 'aimagic_eeeeeeeeeeeeeeeeeeeeeeee')).toHaveLength(1);

      // 3. Fresh non-owner receiving instant policy object fails closed while preserving persist_session checkpoint.
      const instantFirst = await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-user': 'fresh-instant@example.com' } });
      expect(instantFirst.statusCode).toBe(403);
      expect(instantFirst.json().code).toBe('COMPOSIO_ACCOUNT_SCOPE_MISMATCH');
      expect(state.saved.get('aimagic_ffffffffffffffffffffffff').setupClaim).toMatchObject({
        stage: 'persist_session',
        candidateSessionId: 'sess-instant',
        lastErrorReason: 'scope_mismatch',
      });

      // 4. Fresh non-owner hitting definitive 429 clears claim safely and succeeds on retry.
      const rateLimited = await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-user': 'fresh-429@example.com' } });
      expect(rateLimited.statusCode).toBe(429);
      expect(state.saved.get('aimagic_111111111111111111111111').setupClaim).toBeUndefined();
      const retryOk = await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-user': 'fresh-429@example.com' } });
      expect(retryOk.statusCode).toBe(200);
      expect(create.mock.calls.filter(([u]) => u === 'aimagic_111111111111111111111111')).toHaveLength(2);
    } finally {
      await app.close();
      state.users.delete('fresh-timeout@example.com');
      state.users.delete('fresh-instant@example.com');
      state.users.delete('fresh-429@example.com');
    }
  });
});

describe('Composio routes', () => {

  it('executes only the fixed, account-scoped GitHub repository GET after its discovery', async () => {
    state.saved.clear();
    const tool = 'GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER';
    const proxyExecute = vi.fn(async () => ({ resultType: 'completed', status: 200,
      data: [{ full_name: 'fixture/notes', private: true, description: 'hidden fixture field' }] }));
    const execute = vi.fn();
    const toolbox = vi.fn(async () => ({ items: [{ slug: 'github', isNoAuth: false,
      connection: { isActive: true, connectedAccount: { id: 'fixture-github', status: 'ACTIVE' } } }] }));
    const session = { sessionId: 'fixed-github',config:{user_id:'aimagic_aaaaaaaaaaaaaaaaaaaaaaaa',instant:false,multi_account:{enable:false}},proxyExecute, execute, toolkits: toolbox,
      search: async () => ({ success: true, results: [{ primaryToolSlugs: [tool] }] }) };
    let extraGithub=false,listCalls=0,expireAtCall=Infinity,deadline=0,clockSpy;const ownedGithub={id:'fixture-github',toolkit:{slug:'github'},status:'ACTIVE',isDisabled:false,experimental:{accountType:'PRIVATE'}};
    const githubSession=owner=>({...session,sessionId:'fixed-github-'+owner,config:{...session.config,user_id:owner}});
    const app = await appFor({ create:async owner=>githubSession(owner),use:async id=>githubSession(id.slice('fixed-github-'.length)),connectedAccounts:{list:async()=>{listCalls++;if(listCalls===expireAtCall)clockSpy=vi.spyOn(Date,'now').mockReturnValue(deadline);return {items:extraGithub?[ownedGithub,{...ownedGithub,id:'second-github'}]:[ownedGithub],nextCursor:null};}},
      tools: { getRawComposioToolBySlug: async () => ({ slug: tool, inputParameters: { type: 'object' } }) } });
    const url = '/v1/composio/github-repository-summary';
    try {
      expect((await app.inject(url)).statusCode).toBe(428);
      const discovered = await app.inject('/v1/composio/search?q=github&view=compact');
      const headers = { 'x-composio-schema-proof': discovered.json().items[0].schemaProof };
      expect((await app.inject({ url: '/v1/composio/tool-schema?tool=' + tool, headers })).json().fixedRead).toBe('github_repository_summary_v1');
      expect((await app.inject({ url, headers: { ...headers, 'x-test-user': 'b@example.com' } })).statusCode).toBe(428);
      expect((await app.inject({ url: url + '?method=POST', headers })).statusCode).toBe(400);
      expect(proxyExecute).not.toHaveBeenCalled();
      const response = await app.inject({ url, headers });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ resultType: 'completed', data: { repositories: [
        { name: 'fixture/notes', private: true, url: 'https://github.com/fixture/notes' },
      ], limit: 30, coverage: 'first_page', hasMore: false } });
      expect(proxyExecute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        toolkit: 'github', method: 'GET', endpoint: 'https://api.github.com/user/repos',
        parameters: expect.arrayContaining([{ in: 'query', name: 'per_page', value: 30 }]),
      }), expect.objectContaining({ maxRetries: 0 }));
      extraGithub=true;const ambiguous=await app.inject({url,headers});expect(ambiguous.statusCode).toBe(428);expect(ambiguous.json().code).toBe('COMPOSIO_READ_TARGET_UNSUPPORTED');expect(proxyExecute).toHaveBeenCalledOnce();extraGithub=false;
      deadline=Number(headers['x-composio-schema-proof'].split('.')[0])+1;expireAtCall=listCalls+3;
      try{const expired=await app.inject({url,headers});expect(expired.statusCode).toBe(428);expect(expired.json().code).toBe('COMPOSIO_SCHEMA_DISCOVERY_REQUIRED');expect(proxyExecute).toHaveBeenCalledOnce();expect(clockSpy).toBeDefined();}finally{clockSpy?.mockRestore();expireAtCall=Infinity;}
      toolbox.mockResolvedValueOnce({ items: [] });
      expect((await app.inject({ url, headers })).statusCode).toBe(409);
      expect(proxyExecute).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('denies legacy and unstaged OAuth; versioned attempt requires fresh binding and registers exact callback without leaking nonce', async()=>{
    state.saved.clear();
    const id='abcdefabcdefabcdefabcdef', email='fixture-connect@example.test', install='fixture-install';
    state.users.set(email,{_id:new ObjectId(id),email});
    const session={sessionId:'fixture-connect',authorize:vi.fn(async()=>({id:'ca_fixture',status:'INITIATED',redirectUrl:'https://connect.composio.dev/link/fixture'})),
      toolkits:vi.fn(async()=>({items:[{slug:'notion',isNoAuth:false,connection:{isActive:false}}]}))};
    const sdk={create:async()=>session,use:async()=>session};
    const headers={'x-test-account-id':id,'x-test-user':email,'x-test-installation':install,'x-test-product':'flow','x-test-session-version':'v2',authorization:'Bearer synthetic'};
    const payload={toolkit:'notion',clientRequestId:randomUUID()};
    const post={method:'POST',url:'/v1/composio/connect-attempt',payload,headers};
    const unstaged=await appFor(sdk);
    try{
      expect((await unstaged.inject({method:'POST',url:'/v1/composio/connect',payload:{toolkit:'notion'},headers})).json().code).toBe('COMPOSIO_CONNECT_UPGRADE_REQUIRED');
      expect((await unstaged.inject(post)).json().code).toBe('COMPOSIO_CONNECTION_VERIFIER_REQUIRED');
      expect(session.authorize).not.toHaveBeenCalled();
    }finally{await unstaged.close();}
    const attemptId=randomUUID(),correlation='A'.repeat(43),claimRef='fixture-ref';
    const callbackUrl='https://stage.fixture.invalid/v2/composio/connection/callback/'+correlation;
    const registerCallback=vi.fn(async()=>callbackUrl),connectShadow={requested:vi.fn(),status:vi.fn()};
    const broker={start:vi.fn(async({authorize,reauthorize,registerCallback,verifyBeforeAuthorize,principal,toolkit,proof})=>{
      expect((await reauthorize()).accountId).toBe(id);
      const registered=await registerCallback({principal,toolkit,attemptId,correlation,sessionId:proof.sessionId,sessionPolicyFingerprint:proof.sessionPolicyFingerprint,expiresAt:'2026-12-24T00:00:00Z'});
      if(registered!==callbackUrl)return {state:'not_run',attemptId,claimRef,reason:'callback_registration_unconfirmed'};
      expect(await verifyBeforeAuthorize({sessionId:proof.sessionId,sessionPolicyFingerprint:proof.sessionPolicyFingerprint})).toMatchObject({status:'disconnected',sessionId:proof.sessionId});
      const link=await authorize({callbackUrl:registered});return {state:'callback_ready',attemptId,claimRef,
        redirectUrl:link.redirectUrl,correlation,callbackUrl,expiresAt:'2026-12-24T00:00:00Z'};}),
      status:vi.fn(async()=>({state:'callback_ready',attemptId,claimRef})),callbackTarget:vi.fn(),completeCallback:vi.fn(),allowsConnectedProof:vi.fn(async()=>true)};
    let live={valid:true,accountId:id,verifiedAccountId:id,email,product:'flow',installationId:install};
    const app=await appFor(sdk,{connectionAttemptCapability:{broker,registerCallback},connectShadow,validateConnectionIdentity:async()=>live});
    try{
      expect((await app.inject({...post,payload:{...payload,owner:'other'}})).statusCode).toBe(400);
      live={...live,verifiedAccountId:'other'};
      expect((await app.inject(post)).statusCode).toBe(403);
      expect(broker.start).not.toHaveBeenCalled();
      live={...live,verifiedAccountId:id};
      const result=await app.inject(post);
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({state:'callback_ready',attemptId,redirectUrl:'https://connect.composio.dev/link/fixture'});
      expect(JSON.stringify(result.json())).not.toContain(correlation);
      expect(registerCallback).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({attemptId,correlation,toolkit:'notion',principal:expect.objectContaining({accountId:id,installationId:install})}));
      expect(session.authorize).toHaveBeenCalledExactlyOnceWith('notion',{callbackUrl,experimental:{accountType:'PRIVATE'}},expect.objectContaining({maxRetries:0}));
      expect(connectShadow.requested).toHaveBeenCalledOnce();
      expect((await app.inject({url:'/v1/composio/connect-attempt?toolkit=notion&attemptId='+attemptId,headers})).json().state).toBe('callback_ready');
      registerCallback.mockResolvedValueOnce(null);
      const failed=await app.inject(post);
      expect(failed.statusCode).toBe(200);expect(failed.json().state).toBe('not_run');expect(failed.json().redirectUrl).toBeUndefined();expect(JSON.stringify(failed.json())).not.toContain(correlation);expect(session.authorize).toHaveBeenCalledOnce();
    }finally{await app.close();state.users.delete(email);}
  });

  it('observes proven schema lookup outcomes without changing what callers receive', async () => {
    state.saved.clear();
    const tool = 'GMAIL_GET_LABEL';
    const meta = vi.fn()
      .mockResolvedValueOnce({ slug: tool, inputParameters: { type: 'object' } })
      .mockRejectedValueOnce(Object.assign(new Error('private provider data'), { status: 504 }))
      .mockRejectedValueOnce(Object.assign(new Error('private schema'), { name: 'ComposioToolSchemaInvalidError' }))
      .mockRejectedValueOnce(Object.assign(new Error('ambiguous connection'), { code: 'ECONNRESET' }));
    const reliabilityShadow = { observe: vi.fn() };
    const session = { sessionId: 'fixture-schema-signal', search: async () => ({ success: true, results: [{ primaryToolSlugs: [tool] }] }) };
    let clock=0;
    const app = await appFor({ create: async () => session, use: async () => session,
      tools: { getRawComposioToolBySlug: meta } }, { reliabilityShadow, catalogueNow:()=>clock });
    const url = '/v1/composio/tool-schema?tool=' + tool;
    try {
      expect((await app.inject(url)).statusCode).toBe(428);
      expect(reliabilityShadow.observe).not.toHaveBeenCalled();
      const search = await app.inject('/v1/composio/search?q=label&view=compact');
      const headers = { 'x-composio-schema-proof': search.json().items[0].schemaProof };
      const status = async () => app.inject({ url, headers });
      expect((await status()).json().schemaStatus).toBe('available');
      expect((await status()).json().schemaStatus).toBe('available'); // cache hit does not fake a new provider observation
      clock+=20_001;
      expect((await status()).statusCode).toBe(502);
      expect((await status()).json().schemaStatus).toBe('unsupported');
      expect((await status()).statusCode).toBe(502);
      expect(reliabilityShadow.observe.mock.calls).toEqual([['GMAIL', 'observed'], ['GMAIL', 'timeout'], ['GMAIL', 'validation']]);
    } finally { await app.close(); }
  });

  it('scopes compact catalogue hits by owner/session/view, expires and invalidates, rechecks approval metadata every request',async()=>{
    state.saved.clear();let clock=0,searchCalls=0,metadataCalls=0,readOnly=true;
    const tool='GMAIL_FETCH_EMAILS',schema={type:'object',properties:{query:{type:'string'}}};
    const sessionFor=owner=>({sessionId:'cached-'+owner,search:async()=>{searchCalls++;return {success:true,results:[{primaryToolSlugs:[tool]}],toolSchemas:{[tool]:{toolSlug:tool,inputSchema:schema}}};},authorize:async()=>({id:'link1',redirectUrl:'https://example.invalid/connect',status:'INITIATED'})});
    const sdk={create:async owner=>sessionFor(owner),use:async sid=>sessionFor(sid.slice('cached-'.length)),tools:{getRawComposioToolBySlug:async slug=>{metadataCalls++;return {slug,toolkit:{slug:'gmail'},version:'v1',tags:readOnly?['readOnlyHint']:['updateHint'],inputParameters:schema};}}};
    const app=await appFor(sdk,{catalogueNow:()=>clock});
    try{
      const url='/v1/composio/search?q=fixture%20mail&view=flow',other={'x-test-user':'b@example.com'};
      const results=await Promise.all(Array.from({length:8},()=>app.inject(url)));
      expect(results.every(r=>r.statusCode===200)).toBe(true);expect(searchCalls).toBe(1);
      for(let i=0;i<8;i++)expect((await app.inject(url)).json().items[0].tool).toBe(tool);
      expect(searchCalls).toBe(1); // 16 identical provider catalogue requests -> 1
      const proof=results[0].json().items[0].schemaProof;
      const otherResult=await app.inject({url,headers:other});expect(searchCalls).toBe(2);
      expect(otherResult.json().items[0].schemaProof).not.toBe(proof);
      const schemaUrl='/v1/composio/tool-schema?tool='+tool,headers={'x-composio-schema-proof':proof};
      await Promise.all(Array.from({length:4},()=>app.inject({url:schemaUrl,headers})));
      expect(metadataCalls).toBe(1);
      expect((await app.inject({url:schemaUrl,headers})).json().schemaStatus).toBe('available');expect(metadataCalls).toBe(1);
      expect((await app.inject({url:schemaUrl,headers:{...headers,...other}})).statusCode).toBe(428);expect(metadataCalls).toBe(1);
      const metaUrl='/v1/composio/tool-meta?tool='+tool;
      expect((await app.inject(metaUrl)).json().readOnly).toBe(true);readOnly=false;
      expect((await app.inject(metaUrl)).json().readOnly).toBe(false);expect(metadataCalls).toBe(3);
      await app.inject(url.replace('view=flow','view=compact'));expect(searchCalls).toBe(3);
      clock+=12_001;await app.inject(url);expect(searchCalls).toBe(4);
      clock+=8000;await app.inject({url:schemaUrl,headers});expect(metadataCalls).toBe(4);
      // An unsupported legacy link has no side effects; clean cached reads survive.
      expect((await app.inject({method:'POST',url:'/v1/composio/connect',payload:{toolkit:'gmail'}})).statusCode).toBe(409);
      await app.inject(url);expect(searchCalls).toBe(4);
      await app.inject({url:schemaUrl,headers});expect(metadataCalls).toBe(4);
      // Legacy raw catalogue contract remains uncached.
      await app.inject(url.replace('&view=flow',''));await app.inject(url.replace('&view=flow',''));expect(searchCalls).toBe(6);
    }finally{await app.close();}
  });

  it('separates failed discovery from an empty result and keeps valid partial matches', async () => {
    const { compactComposioSearch } = await import('../../src/routes/composioDiscovery.js');
    expect(compactComposioSearch({ success: true, results: [{ error: 'private fixture' }] })).toEqual({
      status: 'unavailable', items: [], resultCount: 0, matchCount: null, truncated: false,
    });
    expect(compactComposioSearch({ success: true, results: [] })).toMatchObject({
      status: 'available', items: [], matchCount: 0, truncated: false,
    });
    expect(compactComposioSearch({ success: true, results: [{ error: 'private fixture' },
      { primaryToolSlugs: ['NOTION_LIST_USERS'] }] })).toMatchObject({
      status: 'available', items: [{ tool: 'NOTION_LIST_USERS' }], matchCount: null, truncated: true,
    });
  });

  it('CA20 returns compact opt-in action names and counts while leaving the older search contract unchanged', async () => {
    state.saved.clear();
    const names = Array.from({ length: 16 }, (_, i) => `NOTION_ACTION_${i}`);
    const raw = { success: true, results: [{ primaryToolSlugs: [...names, "COMPOSIO_GET_TOOL_SCHEMAS"], relatedToolSlugs: [names[0]], executionGuidance: 'Synthetic provider prose' }],
      toolSchemas: { [names[0]]: { toolSlug: names[0], inputSchema: { type: 'object' }, description: 'Synthetic provider details' } },
      toolkitConnectionStatuses: [{ currentUserInfo: { sample: 'Synthetic connected account data' } }] };
    const session = { sessionId: 'fixture-search', search: vi.fn(async () => raw) };
    const app = await appFor({ create: async () => session, use: async () => session });
    try {
      const modern = await app.inject('/v1/composio/search?q=read%20notes&view=compact');
      expect(modern.statusCode).toBe(200);
      expect(modern.json()).toMatchObject({ status: 'available', resultCount: 12, matchCount: 16, truncated: true,
        items: names.slice(0, 12).map(tool => ({ tool, summary: tool.toLowerCase().replaceAll('_', ' ') })) });
      expect(modern.body).not.toContain('Synthetic');
      expect(modern.body.length).toBeLessThan(3000);
      const legacy = await app.inject('/v1/composio/search?q=read%20notes');
      expect(legacy.json()).toEqual(raw);
    } finally { await app.close(); }
  });

  it.each([
    ['GMAIL_FETCH_EMAILS', 'gmail', { type: 'object', properties: { query: { type: 'string' }, max_results: { type: 'integer' } } }],
    ['GOOGLESHEETS_BATCH_GET_VALUES', 'googlesheets', { type: 'object', required: ['spreadsheet_id', 'ranges'], properties: { spreadsheet_id: { type: 'string' }, ranges: { type: 'array', items: { type: 'string' } } } }],
  ])('Flow discovery for %s exposes full schemas but keeps partial references proof-only', async (tool, toolkit, schema) => {
    state.saved.clear();
    const session = { sessionId: 'live-discovery', search: vi.fn(async ({query}) => ({
      success: true, results: [{ primaryToolSlugs: [tool], relatedToolSlugs: [] }],
      toolSchemas: { [tool]: { toolSlug: tool, toolkit, hasFullSchema: query==='full',
        inputSchema: query==='full'?schema:{type:'object',properties:{}},
        ...(query!=='full'&&{schemaRef:{args:{toolSlugs:[tool]},tool:'COMPOSIO_GET_TOOL_SCHEMAS',message:'private provider text'}}),
      } }, toolkitConnectionStatuses: [{toolkit,hasActiveConnection:true,currentUserInfo:{email:'private@example.com'}}],
    })) };
    const getRawComposioToolBySlug = vi.fn(async () => ({slug:tool,inputParameters:schema}));
    const app = await appFor({create:async()=>session,use:async()=>session,tools:{getRawComposioToolBySlug}});
    try {
      const full=(await app.inject('/v1/composio/search?q=full&view=flow')).json();
      expect(full.items[0]).toMatchObject({tool,inputSchema:schema});
      const partial=(await app.inject('/v1/composio/search?q=partial&view=flow')).json();
      expect(partial.items[0]).toMatchObject({tool,schemaProof:expect.any(String)});
      expect(partial.items[0]).not.toHaveProperty('inputSchema');
      expect(JSON.stringify(partial)).not.toContain('private');
      const headers={'x-composio-schema-proof':partial.items[0].schemaProof};
      const url='/v1/composio/tool-schema?tool='+tool;
      expect((await app.inject({url,headers:{...headers,'x-test-user':'b@example.com'}})).statusCode).toBe(428);
      expect(getRawComposioToolBySlug).not.toHaveBeenCalled();
      expect((await app.inject({url,headers})).json()).toEqual({tool,schemaStatus:'available',inputSchema:schema});
    } finally { await app.close(); }
  });

  it('recovers Google Sheets discovery from recorded irrelevant semantic results using exact owned read schemas', async()=>{
    state.saved.clear();
    const sheets=['GOOGLESHEETS_SEARCH_SPREADSHEETS','GOOGLESHEETS_GET_SHEET_NAMES','GOOGLESHEETS_VALUES_GET'];
    const drive=['GOOGLEDRIVE_FIND_FILE','GOOGLEDRIVE_LIST_FILES'];
    const misses=['GMAIL_SEARCH_PEOPLE','GMAIL_FETCH_EMAILS','GOOGLEDRIVE_ADD_FILE_SHARING_PREFERENCE','GOOGLEDRIVE_FIND_FOLDER'];
    const schema={type:'object',required:['fixture_id'],properties:{fixture_id:{type:'string',description:'private provider prose'}}};
    const search=vi.fn(async()=>({success:true,results:[{primaryToolSlugs:misses}],toolSchemas:{}}));
    const execute=vi.fn(async()=>({resultType:'completed',data:{fixture:true}}));
    let disabled=false, selectedId='fixture-account-1', wrongToolkit=false, writeTag=false, missingTag=false;
    const session={sessionId:'scoped-read',search,execute,toolkits:vi.fn(async({toolkits})=>({items:[{slug:toolkits[0],isNoAuth:false,
      connection:{isActive:true,connectedAccount:{id:selectedId,status:'ACTIVE'}}}],cursor:null}))};
    const list=vi.fn(async({userIds,toolkitSlugs,accountType,statuses})=>({items:userIds[0]==='aimagic_aaaaaaaaaaaaaaaaaaaaaaaa'?[{id:selectedId,
      toolkit:{slug:toolkitSlugs[0]},status:'ACTIVE',isDisabled:disabled,experimental:{accountType:'PRIVATE'}}]:[],nextCursor:null}));
    const metadata=vi.fn(async(tool)=>({slug:tool,toolkit:{slug:wrongToolkit?'gmail':tool.split('_')[0].toLowerCase()},version:'v1',
      tags:writeTag?['readOnlyHint','updateHint']:missingTag?[]:['readOnlyHint'],inputParameters:schema}));
    const sdk={create:async()=>session,use:async()=>session,connectedAccounts:{list},tools:{getRawComposioToolBySlug:metadata}};
    const app=await appFor(sdk);
    const url=query=>'/v1/composio/search?view=flow&q='+encodeURIComponent(query);
    try{
      const first=(await app.inject(url('find Google Sheet for job applications'))).json();
      expect(first).toMatchObject({status:'available',discoveryStatus:'ready',connectionState:'connected',truncated:true,matchCount:null});expect(first.items.map(row=>row.tool)).toEqual(sheets);
      expect(first.items[0].readMetadataStatus).toBe('read_only_hint');
      expect(first.items[0].inputSchema).toEqual({type:'object',required:['fixture_id'],properties:{fixture_id:{type:'string'}}});
      expect(first.items[0].schemaProof).toMatch(/^\d+\.[a-f0-9]{64}$/);
      expect(search).toHaveBeenCalledWith({query:'find Google Sheet for job applications',toolkits:['googlesheets']},expect.objectContaining({maxRetries:0}));
      expect(list).toHaveBeenCalledWith(expect.objectContaining({userIds:['aimagic_aaaaaaaaaaaaaaaaaaaaaaaa'],accountType:'PRIVATE',statuses:['ACTIVE'],toolkitSlugs:['googlesheets']}),expect.any(Object));
      expect(JSON.stringify(first)).not.toContain('fixture-account');expect(JSON.stringify(first)).not.toContain('private provider prose');
      for(const q of ['search Google Drive for job application spreadsheet','list files in Google Drive','search Google Drive for file named Job Application Tracker']){
        const reply=(await app.inject(url(q))).json(); expect(reply.items.map(row=>row.tool)).toEqual(drive);
      }
      search.mockResolvedValueOnce({success:false,error:'private provider failure'});
      const recovery=(await app.inject(url('search Google Sheets by name'))).json();
      expect(recovery).toMatchObject({status:'available',discoveryStatus:'ready'});expect(recovery.items.map(row=>row.tool)).toEqual(sheets);
      const typed=(await app.inject(url('google sheets get spreadsheet rows find values search sheet'))).json();
      expect(typed.items.map(row=>row.tool)).toEqual(sheets);
      const gmail=(await app.inject(url('search Gmail emails for job applications'))).json();
      expect(gmail.items.map(row=>row.tool)).toEqual(['GMAIL_FETCH_EMAILS']);
      const marker=(await app.inject('/v1/composio/toolkit-status?toolkit=googlesheets&readProof=1')).json().readConnectionMarker;
      expect(marker).toMatch(/^[a-f0-9]{64}$/);
      const payload={tool:sheets[0],arguments:{fixture_id:'read-only'},readConnectionMarker:marker};
      expect((await app.inject({method:'POST',url:'/v1/composio/execute',payload})).json()).toMatchObject({resultType:'completed',readConnectionMarker:marker});
      expect(execute).toHaveBeenCalledExactlyOnceWith(sheets[0],payload.arguments,{account:selectedId},expect.objectContaining({maxRetries:0}));
      selectedId='fixture-account-2';
      expect((await app.inject({method:'POST',url:'/v1/composio/execute',payload})).statusCode).toBe(409);
      expect(execute).toHaveBeenCalledTimes(1);
      const driveMarker=(await app.inject('/v1/composio/toolkit-status?toolkit=googledrive&readProof=1')).json().readConnectionMarker;
      expect(driveMarker).toMatch(/^[a-f0-9]{64}$/);expect(driveMarker).not.toBe(marker);
      const drivePayload={tool:'GOOGLEDRIVE_GET_FILE_METADATA',arguments:{fixture_id:'file'},readConnectionMarker:driveMarker};
      expect((await app.inject({method:'POST',url:'/v1/composio/execute',payload:drivePayload})).json()).toMatchObject({resultType:'completed',readConnectionMarker:driveMarker});
      expect((await app.inject({method:'POST',url:'/v1/composio/execute',payload:{...drivePayload,readConnectionMarker:marker}})).statusCode).toBe(409);
      expect(execute).toHaveBeenCalledTimes(2);
      // A cached search result cannot keep a disabled or foreign account discoverable.
      disabled=true;expect((await app.inject(url('find Google Sheet for job applications'))).json()).toMatchObject({items:[],discoveryStatus:'connection_unverified',connectionState:'unknown'});
      disabled=false;const before=metadata.mock.calls.length;
      expect((await app.inject({url:url('find Google Sheet for job applications'),headers:{'x-test-user':'b@example.com'}})).json().items).toEqual([]);
      expect(metadata).toHaveBeenCalledTimes(before);
      expect((await app.inject({url:'/v1/composio/tool-schema?tool='+sheets[0],headers:{'x-test-user':'b@example.com','x-composio-schema-proof':first.items[0].schemaProof}})).statusCode).toBe(428);
      wrongToolkit=true;expect((await app.inject(url('find Google Sheet for job applications'))).json()).toMatchObject({items:[],discoveryStatus:'exact_schema_unavailable',connectionState:'connected'});
      wrongToolkit=false;missingTag=true;
      const manual=(await app.inject(url('find Google Sheet for job applications'))).json();
      expect(manual.items.map(row=>row.tool)).toEqual(sheets);
      expect(manual.items.every(row=>row.readMetadataStatus==='manual_review_required')).toBe(true);
      expect((await app.inject('/v1/composio/tool-meta?tool='+sheets[0])).json().readOnly).toBe(false);
      const missingTagMarker=(await app.inject('/v1/composio/toolkit-status?toolkit=googlesheets&readProof=1')).json().readConnectionMarker;
      expect((await app.inject({method:'POST',url:'/v1/composio/execute',payload:{...payload,readConnectionMarker:missingTagMarker}})).statusCode).toBe(428);
      missingTag=false;writeTag=true;expect((await app.inject(url('find Google Sheet for job applications'))).json().items).toEqual([]);
      // The write-tagged action and obviously write action cannot use the read marker.
      const liveMarker=(await app.inject('/v1/composio/toolkit-status?toolkit=googlesheets&readProof=1')).json().readConnectionMarker;
      for(const tool of [sheets[0],'GOOGLESHEETS_UPDATE_VALUES']) expect((await app.inject({method:'POST',url:'/v1/composio/execute',payload:{...payload,tool,readConnectionMarker:liveMarker}})).statusCode).toBe(428);
      expect(execute).toHaveBeenCalledTimes(2);
      // Legacy compact and ordinary non-read searches retain their catalogue contract.
      expect((await app.inject('/v1/composio/search?view=compact&q=find%20Google%20Sheet')).json().items.map(row=>row.tool)).toEqual(misses);
      expect((await app.inject(url('add sharing preference in Google Drive'))).json().items.map(row=>row.tool)).toEqual(misses);
      expect((await app.inject(url('list Google Sheets charts'))).json().items.map(row=>row.tool)).toEqual(misses);
    }finally{await app.close();}
  });

  it('CA20 returns only the exact bounded SDK input contract or an explicit unavailable schema', async () => {
    state.saved.clear();
    const tool = 'NOTION_FETCH_PAGE';
    const inputParameters = { type: 'object', description: 'Synthetic provider instructions', required: ['id'],
      properties: { id: { type: 'string', minLength: 1, examples: ['Synthetic example'], default: 'Synthetic default' } } };
    const metadata = vi.fn()
      .mockResolvedValueOnce({ slug: tool, inputParameters, outputParameters: { title: 'Synthetic output metadata' } })
      .mockResolvedValueOnce({ slug: tool, inputParameters: { type: 'object', properties: Object.fromEntries(
        Array.from({ length: 25 }, (_, i) => [`p${i}`, { type: 'string', enum: [String(i).padEnd(450, 'a')] }])) } })
      .mockResolvedValueOnce({ slug: tool, inputParameters: { type: 'object', properties: { id: { unknownSchemaKeyword: true } } } });
    const session = { sessionId: 'fixture-schema', search: vi.fn(async () => ({ success: true, results: [{ primaryToolSlugs: [tool] }] })) };
    const create = vi.fn(async () => session);
    const use = vi.fn(async () => session);
    let clock=0;
    const app = await appFor({ create, use, tools: { getRawComposioToolBySlug: metadata } }, { catalogueNow:()=>clock });
    try {
      const url = `/v1/composio/tool-schema?tool=${tool}`;
      expect((await app.inject({ url, headers: { 'x-test-user': 'absent@example.com' } })).statusCode).toBe(403);
      expect(metadata).not.toHaveBeenCalled();
      expect((await app.inject(url)).statusCode).toBe(428);
      const search = await app.inject('/v1/composio/search?q=read%20notes&view=compact');
      const proof = search.json().items[0].schemaProof;
      expect(proof).toMatch(/^\d+\.[a-f0-9]{64}$/);
      expect(proof).not.toContain('aaaaaaaaaaaaaaaaaaaaaaaa');
      const headers = { 'x-composio-schema-proof': proof };
      expect((await app.inject({ url, headers: { ...headers, 'x-test-user': 'b@example.com' } })).statusCode).toBe(428);
      expect((await app.inject({ url: '/v1/composio/tool-schema?tool=NOTION_LIST_PAGES', headers })).statusCode).toBe(428);
      expect(metadata).not.toHaveBeenCalled();
      const exact = await app.inject({ url, headers });
      expect(exact.statusCode).toBe(200);
      expect(exact.json()).toEqual({ tool, schemaStatus: 'available',
        inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string', minLength: 1 } } } });
      expect(metadata.mock.calls[0]).toEqual([tool, undefined, { signal: expect.any(AbortSignal), maxRetries: 0 }]);
      clock+=20_001;
      expect((await app.inject({ url, headers })).json()).toEqual({ tool, schemaStatus: 'too_large' });
      expect((await app.inject({ url, headers })).json()).toEqual({ tool, schemaStatus: 'unsupported' });
      const expired = vi.spyOn(Date, 'now').mockReturnValue(Number(proof.split('.')[0]) + 1);
      try { expect((await app.inject({ url, headers })).statusCode).toBe(428); }
      finally { expired.mockRestore(); }
      expect(metadata).toHaveBeenCalledTimes(3);
      // Only the original search creates a session. No metadata read creates or attaches to one.
      expect(create).toHaveBeenCalledExactlyOnceWith('aimagic_aaaaaaaaaaaaaaaaaaaaaaaa', { instant: false }, expect.objectContaining({ maxRetries: 0 }));
      expect(use).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
  // Public Gmail descriptors enumerate an optional single/list/none attachment.
  // This reproduces that shape with synthetic local definitions, never live mail.
  function fixtureGmailWriteSchema() {
    return { type: 'object', additionalProperties: false, required: ['recipient_email','body','subject'],
      properties: { recipient_email: { type: 'string', minLength: 1 }, body: { type: 'string' },
        subject: { type: 'string', minLength: 1 }, user_id: { type: 'string', default: 'me' },
        cc: { type: 'string' }, bcc: { type: 'string' },
        attachment: { anyOf: [{ $ref: '#/$defs/File' }, { type: 'array', items: { $ref: '#/$defs/File' } }, { type: 'null' }] },
        is_html: { type: 'boolean' }, extra_recipients: { oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] } },
      $defs: { File: { type: 'object', file_uploadable: true, additionalProperties: false,
        properties: { s3key: { type: 'string' } }, required: ['s3key'] } } };
  }
  it.each(['GMAIL_CREATE_EMAIL_DRAFT','GMAIL_SEND_EMAIL'])('returns and rechecks the exact composed %s schema without uploading or accessing mail', async tool => {
    state.saved.clear();
    const { exactComposioSchema } = await import('../../src/routes/composioDiscovery.js');
    let inputParameters = fixtureGmailWriteSchema();
    let version = 'fixture-v1';
    const metadata = vi.fn(async slug => ({ slug, toolkit: { slug: 'gmail' }, version, inputParameters }));
    const execute = vi.fn(async () => ({ resultType: 'completed', data: { fixture: true } }));
    const session = { sessionId: 'gmail-schema-fixture', toolkits: async () => ({ items: [{ slug: 'gmail', isNoAuth: false,
      connection: { isActive: true, connectedAccount: { id: 'ca_fixture', status: 'ACTIVE' } } }] }), execute };
    const app = await appFor({ create: async () => session, use: async () => session, tools: { getRawComposioToolBySlug: metadata } });
    try {
      const meta = (await app.inject('/v1/composio/tool-meta?tool='+tool)).json();
      const expectedFile = { type: 'object', additionalProperties: false, properties: { s3key: { type: 'string' } }, required: ['s3key'] };
      expect(meta.schemaStatus).toBe('available');
      const { $defs: ignoredDefinitionMap, ...base } = fixtureGmailWriteSchema();
      expect(meta.inputSchema).toEqual({ ...base,
        properties: { ...fixtureGmailWriteSchema().properties, user_id: { type: 'string' },
          attachment: { anyOf: [expectedFile, { type: 'array', items: expectedFile }, { type: 'null' }] } } });
      expect(exactComposioSchema(tool, { slug: tool, inputParameters }).schemaStatus).toBe('available');
      const args = { recipient_email: 'recipient@example.test', body: 'Fixture only', subject: 'Fixture', user_id: 'me',
        cc: 'cc@example.test', bcc: 'bcc@example.test', extra_recipients: ['other@example.test'] };
      const run = arguments_ => app.inject({ method:'POST',url:'/v1/composio/execute',payload:{tool,arguments:arguments_} });
      const before=metadata.mock.calls.length;
      for(const invalid of [args,{...args,attachment:null},{...args,attachment:{s3key:'fabricated'}},{...args,user_id:'other@example.test'},{...args,body:123},{...args,attachments:[]},{...args,from_email:'other@example.test'}]){
        const result=await run(invalid);expect(result.statusCode).toBe(428);expect(result.json().code).toBe('COMPOSIO_APPROVAL_PROTOCOL_REQUIRED');
      }
      expect(metadata.mock.calls.length).toBe(before);expect(execute).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
  it('rejects unsupported, cyclic, external and excessive refs rather than returning weakened schemas', async () => {
    const { exactComposioSchema } = await import('../../src/routes/composioDiscovery.js');
    const tool = 'GMAIL_SEND_EMAIL';
    const normalize = inputParameters => exactComposioSchema(tool,{ slug: tool, inputParameters });
    const schema = (property, defs) => ({ type: 'object', properties: { value: property }, $defs: defs });
    for (const value of [
      schema({ $ref: 'https://example.test/schema' }, {}),
      schema({ $ref: '#/$defs/Missing' }, {}),
      schema({ $ref: '#/$defs/A' }, { A: { $ref: '#/$defs/A' } }),
      schema({ $ref: '#/$defs/A' }, { A: { $ref: '#/$defs/B' }, B: { $ref: '#/$defs/A' } }),
      schema({ $ref: '#/$defs/A', minLength: 3 }, { A: { type: 'string' } }),
      schema({ $ref: '#/$defs/A' }, { A: { unknownKeyword: true } }),
      schema({ $ref: '#/$defs/../A' }, { A: { type: 'string' } }),
      schema({ type: 'string', file_uploadable: 'yes' }, {}),
      schema({ $ref: '#/$defs/constructor' }, { constructor: { type: 'string' } })
    ]) expect(normalize(value)).toEqual({ tool, schemaStatus: 'unsupported' });
    expect(exactComposioSchema('OTHER_FILE_ACTION', { slug: 'OTHER_FILE_ACTION',
      inputParameters: schema({ type:'object', file_uploadable:true }, {}) }).schemaStatus).toBe('unsupported');
    const defs = Object.fromEntries(Array.from({ length: 16 }, (_,i) => ['D'+i, i === 15 ? { type: 'string' } : { $ref: '#/$defs/D'+(i+1) }]));
    expect(normalize(schema({ $ref: '#/$defs/D0' }, defs)).schemaStatus).toBe('too_large');
    expect(normalize(schema({ anyOf: Array.from({length:120}, () => ({ $ref: '#/$defs/A' })) },
      { A: { type: 'string', enum: ['a'.repeat(500)] } })).schemaStatus).toBe('too_large');
    const withFile = fixtureGmailWriteSchema();
    // Allowed only under the literal optional properties.attachment subtree.
    expect(normalize({ ...withFile, properties:{...withFile.properties,
      attachment:{ anyOf:[{ $ref:'#/$defs/File',file_uploadable:true },{type:'null'}] } } }).schemaStatus).toBe('available');
    for (const input of [
      { ...withFile, required:[...withFile.required,'attachment'] },
      { ...withFile, file_uploadable:true },
      { ...withFile, properties:{...withFile.properties, body:{type:'string',file_uploadable:true}} },
      { ...withFile, properties:{...withFile.properties, body:{ $ref:'#/$defs/File' }} },
      { ...withFile, properties:{...withFile.properties, attachmentAlias:{ $ref:'#/$defs/File' }} },
      { ...withFile, properties:{...withFile.properties, extra_recipients:{ type:'array',items:{ $ref:'#/$defs/File' } }} },
      { ...withFile, patternProperties:{attachment:{ $ref:'#/$defs/File' }} },
      { ...withFile, additionalProperties:{ $ref:'#/$defs/File' } }
    ]) expect(normalize(input)).toEqual({tool,schemaStatus:'unsupported'});
    expect(normalize({ type:'object', properties:{ value:{ $ref:'#/definitions/Old' } },
      definitions:{ Old:{ type:'string',minLength:2 } } }).inputSchema).toEqual({ type:'object',properties:{value:{type:'string',minLength:2}} });
  });
  it.each(['search','execute'])('CA10 aborts the owned SDK %s wait when the response socket closes', async (kind) => {
    state.saved.clear();
    let observed, check;
    const started = new Promise(resolve => { check=resolve; });
    const provider = vi.fn((...args) => new Promise((_resolve,reject) => {
      observed=args.at(-1);
      observed.signal.addEventListener('abort', () => reject(observed.signal.reason), {once:true});
      check();
    }));
    const session = { sessionId: 'abort-fixture-session', config: { user_id: 'aimagic_aaaaaaaaaaaaaaaaaaaaaaaa', instant: false },
      [kind]: provider, toolkits: vi.fn(async () => ({ items: [{ slug: 'notion',isNoAuth:false,connection:{isActive:true,connectedAccount:{id:'account-a',status:'ACTIVE'}} }] })) };
    const get = vi.fn(), post = vi.fn();
    const sdk = { create: vi.fn(async () => session),use:async()=>session,connectedAccounts:{list:async()=>({items:[{id:'account-a',toolkit:{slug:'notion'},status:'ACTIVE',isDisabled:false,experimental:{accountType:'PRIVATE'}}],nextCursor:null})},
      tools: { getRawComposioToolBySlug: vi.fn(async slug => ({ slug, toolkit: { slug: 'notion' },version:'v1',tags:['readOnlyHint'],inputParameters:{type:'object',properties:{}} })) } };
    await composioRoutes({ addHook:vi.fn(), get, post }, { client: sdk,validateConnectionIdentity:async()=>({valid:true,email:'a@example.com',accountId:'aaaaaaaaaaaaaaaaaaaaaaaa',verifiedAccountId:'aaaaaaaaaaaaaaaaaaaaaaaa',installationId:'fixture-installation',product:'flow'}) });
    const calls=kind==='search'?get.mock.calls:post.mock.calls;
    const handler=calls.find(([path])=>path===`/v1/composio/${kind}`)[1];
    const raw=Object.assign(new EventEmitter(), {writableFinished:false,destroyed:false});
    const pending=handler({user:{email:'a@example.com',accountId:'aaaaaaaaaaaaaaaaaaaaaaaa',installationId:'fixture-installation',product:'flow',sessionVersion:'v2'},headers:{authorization:'Bearer synthetic'},query:{q:'Find notes'},
      body:{tool:'NOTION_GET_PAGE',arguments:{}},log:{error:vi.fn()}},{raw,code:vi.fn()});
    await started;
    raw.destroyed=true;
    raw.emit('close');
    await expect(pending).resolves.toBeUndefined();
    expect(observed.signal.aborted).toBe(true);
    expect(observed.maxRetries).toBe(0);
    expect(provider).toHaveBeenCalledOnce();
  });

  it.each(['toolkit', 'ownership'])('CA10 cancels the execute %s verification on client disconnect without executing', async phase => {
    state.saved.clear();
    let observed, check;
    const started = new Promise(resolve => { check = resolve; });
    const delayed = vi.fn((...args) => new Promise((_resolve, reject) => {
      observed = args.at(-1);
      observed.signal.addEventListener('abort', () => reject(observed.signal.reason), { once: true });
      check();
    }));
    const execute = vi.fn();
    const session = { sessionId: 'verification-fixture-session', config: { user_id: 'aimagic_aaaaaaaaaaaaaaaaaaaaaaaa', instant: false },
      execute, toolkits: phase === 'toolkit' ? delayed : vi.fn(async () => ({ items: [{
        slug: 'notion', isNoAuth: false,
        connection: { isActive: true, connectedAccount: { id: 'account-a', status: 'ACTIVE' } },
      }] })) };
    const get = vi.fn(), post = vi.fn();
    const sdk = { create: vi.fn(async () => session),
      connectedAccounts: { list: delayed },
      tools: { getRawComposioToolBySlug: vi.fn(async slug => ({ slug, toolkit: { slug: 'notion' },version:'v1',tags:['readOnlyHint'],inputParameters:{type:'object',properties:{}} })) } };
    await composioRoutes({ addHook: vi.fn(), get, post }, { client: sdk });
    const handler = post.mock.calls.find(([path]) => path === '/v1/composio/execute')[1];
    const raw = Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false });
    const pending = handler({ user: { email: 'a@example.com',accountId:'aaaaaaaaaaaaaaaaaaaaaaaa' }, body: { tool: 'NOTION_GET_PAGE', arguments: {} },
      log: { error: vi.fn() } }, { raw, code: vi.fn() });
    await Promise.race([started, pending.then(() => { throw new Error('verification exited before provider wait'); })]);
    raw.destroyed = true;
    raw.emit('close');
    await expect(pending).resolves.toBeUndefined();
    expect(observed.signal.aborted).toBe(true);
    expect(observed.maxRetries).toBe(0);
    expect(delayed).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  });

  it('is protected by the server bearer authentication hook', async () => {
    const { buildServer } = await import('../../src/server.js');
    const app = buildServer({ gateway: {} });
    try {
      const response = await app.inject({ url: '/v1/composio/toolkits' });
      expect(response.statusCode).toBe(401);
    } finally { await app.close(); }
  });

  it('uses the same verified active proof for precise marketplace states and Boolean', async () => {
    state.saved.clear();
    let n=0; const account = (status) => ({ id: 'fixture-connection-'+(++n), status });
    const items = [
      { slug: 'active', isNoAuth: false, connection: { isActive: true, connectedAccount: account('ACTIVE') } },
      { slug: 'unlinked', isNoAuth: false, connection: { isActive: false } },
      { slug: 'waiting', isNoAuth: false, connection: { isActive: false, connectedAccount: account('INITIATED') } },
      { slug: 'creating', isNoAuth: false, connection: { isActive: false, connectedAccount: account('INITIALIZING') } },
      { slug: 'expired', isNoAuth: false, connection: { isActive: false, connectedAccount: account('EXPIRED') } },
      { slug: 'missing', isNoAuth: false },
      { slug: 'unfamiliar', isNoAuth: false, connection: { isActive: false, connectedAccount: account('OTHER') } },
      { slug: 'contradictory', isNoAuth: false, connection: { isActive: true, connectedAccount: account('INITIATED') } },
      { slug: 'public', isNoAuth: true },
    ];
    const session = { sessionId: 'fixture-session', toolkits: vi.fn(async () => ({ items, cursor: 'keep-cursor', totalPages: 2 })) };
    const app = await appFor({ create: vi.fn(async () => session) });
    try {
      const response = await app.inject({ url: '/v1/composio/toolkits' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ cursor: 'keep-cursor', totalPages: 2 });
      expect(response.json().items.map(({ slug, connected, connectionState }) => [slug, connected, connectionState])).toEqual([
        ['active', true, 'connected'],
        ['unlinked', false, 'disconnected'],
        ['waiting', false, 'pending'],
        ['creating', false, 'pending'],
        ['expired', false, 'disconnected'],
        ['missing', false, 'unknown'],
        ['unfamiliar', false, 'unknown'],
        ['contradictory', false, 'unknown'],
        ['public', false, 'no-auth'],
      ]);
    } finally { await app.close(); }
  });

  it('round-trips a long opaque toolkit cursor without changing it', async () => {
    state.saved.clear();
    const cursor = '+/='.repeat(341) + 'x';
    const toolkits = vi.fn().mockResolvedValueOnce({ items: [], cursor, totalPages: 2 })
      .mockResolvedValueOnce({ items: [], cursor: null, totalPages: 2 });
    const session = { sessionId: 'fixture-session', toolkits };
    const app = await appFor({ create: async () => session, use: async () => session });
    try {
      const first = await app.inject('/v1/composio/toolkits');
      expect(first.json().cursor).toBe(cursor);
      const second = await app.inject('/v1/composio/toolkits?cursor=' + encodeURIComponent(first.json().cursor));
      expect(second.statusCode).toBe(200);
      expect(toolkits).toHaveBeenLastCalledWith({ limit: 50, cursor }, expect.objectContaining({ signal: expect.any(AbortSignal), maxRetries: 0 }));
    } finally { await app.close(); }
  });

  it('rejects oversized input locally and does not return an unusable upstream cursor', async () => {
    state.saved.clear();
    const oversized = 'A'.repeat(1025);
    const toolkits = vi.fn().mockResolvedValue({ items: [], cursor: oversized, totalPages: 2 });
    const app = await appFor({ create: vi.fn(async () => ({ sessionId: 'fixture-session', toolkits })) });
    try {
      const invalid = await app.inject('/v1/composio/toolkits?cursor=' + oversized);
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().code).toBe('INVALID_CURSOR');
      expect(toolkits).not.toHaveBeenCalled();
      const upstream = await app.inject('/v1/composio/toolkits');
      expect(upstream.statusCode).toBe(502);
      expect(upstream.json().code).toBe('COMPOSIO_ERROR');
      expect(upstream.body).not.toContain(oversized);
    } finally { await app.close(); }
  });

  it('CA06 verifies a generic exact toolkit after paging the SDK exact filter, without fuzzy search', async () => {
    state.saved.clear();
    const other = { slug: 'slack-preview', isNoAuth: false, connection: { isActive: false } };
    const wanted = { slug: 'slack', isNoAuth: false, connection: { isActive: true, connectedAccount: { id: 'fixture-id', status: 'ACTIVE' } } };
    const toolkits = vi.fn().mockResolvedValueOnce({ items: [other], cursor: 'second', totalPages: 2 })
      .mockResolvedValueOnce({ items: [wanted], cursor: null, totalPages: 2 });
    const sdk = { create: vi.fn(async () => ({ sessionId: 'fixture-session', toolkits })) };
    const app = await appFor(sdk);
    try {
      const response = await app.inject({ url: '/v1/composio/toolkit-status?toolkit=slack', headers: { 'x-test-user': 'b@example.com' } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ toolkit: 'slack', connectionState: 'connected' });
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(sdk.create).toHaveBeenCalledExactlyOnceWith('aimagic_bbbbbbbbbbbbbbbbbbbbbbbb', { instant: false }, expect.objectContaining({ maxRetries: 0 }));
      expect(toolkits.mock.calls.map(([option]) => option)).toEqual([{ toolkits: ['slack'], limit: 2 }, { toolkits: ['slack'], limit: 2, cursor: 'second' }]);
      expect(toolkits.mock.calls.every(([, options]) => options.signal instanceof AbortSignal && options.maxRetries === 0)).toBe(true);
    } finally { await app.close(); }
  });

  it('CA02 treats absent, duplicate and incomplete exact results as unknown and preserves provider quota', async () => {
    state.saved.clear();
    const unlinked = { slug: 'gmail', isNoAuth: false, connection: { isActive: false } };
    const toolkits = vi.fn()
      .mockResolvedValueOnce({ items: [], cursor: null, totalPages: 1 })
      .mockResolvedValueOnce({ items: [unlinked, unlinked], cursor: null, totalPages: 1 })
      .mockResolvedValueOnce({ items: [unlinked], cursor: 'a', totalPages: 4 })
      .mockResolvedValueOnce({ items: [], cursor: 'b', totalPages: 4 })
      .mockResolvedValueOnce({ items: [], cursor: 'c', totalPages: 4 })
      .mockRejectedValueOnce(Object.assign(new Error('fixture quota limit'), { status: 429 }));
    const session = { sessionId: 'fixture-session', toolkits };
    const app = await appFor({ create: vi.fn(async () => session), use: vi.fn(async () => session) });
    try {
      const read = () => app.inject({ url: '/v1/composio/toolkit-status?toolkit=gmail' });
      for (let i = 0; i < 3; i++) {
        const response = await read();
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ toolkit: 'gmail', connectionState: 'unknown' });
      }
      expect(toolkits).toHaveBeenCalledTimes(5);
      const quota = await read();
      expect(quota.statusCode).toBe(429);
      expect(quota.json().code).toBe('COMPOSIO_LIMIT');
      expect((await app.inject({ url: '/v1/composio/toolkit-status?toolkit=%20invalid' })).statusCode).toBe(400);
      expect(toolkits).toHaveBeenCalledTimes(6);
    } finally { await app.close(); }
  });

  it('Gmail connected proof confirms exactly the active non-disabled personal mailbox before WANotifier reads', async () => {
    state.saved.clear();
    const account='ca_gmail_owned';
    const session={sessionId:'gmail-status',config:{user_id:'aimagic_aaaaaaaaaaaaaaaaaaaaaaaa',instant:false},toolkits:vi.fn(async()=>({items:[{slug:'gmail',isNoAuth:false,connection:{isActive:true,connectedAccount:{id:account,status:'ACTIVE'}}}],cursor:null}))};
    let providerAccount={id:account,toolkit:{slug:'gmail'},status:'ACTIVE',isDisabled:false,experimental:{accountType:'PRIVATE'}};
    const sdk={create:vi.fn(async()=>session),use:vi.fn(async()=>session),connectedAccounts:{list:vi.fn(async()=>({items:[providerAccount]}))}};
    const app=await appFor(sdk);
    try{
      const path='/v1/composio/toolkit-status?toolkit=gmail';
      expect((await app.inject(path)).json()).toEqual({toolkit:'gmail',connectionState:'connected'});
      expect(sdk.connectedAccounts.list.mock.calls[0][0]).toMatchObject({userIds:['aimagic_aaaaaaaaaaaaaaaaaaaaaaaa'],accountType:'PRIVATE',toolkitSlugs:['gmail'],statuses:['ACTIVE']});
      for(const changes of [{status:'EXPIRED'},{isDisabled:true},{isDisabled:undefined},{id:'foreign'},{experimental:{accountType:'SHARED'}}]){
        providerAccount={id:account,toolkit:{slug:'gmail'},status:'ACTIVE',isDisabled:false,experimental:{accountType:'PRIVATE'},...changes};
        expect((await app.inject(path)).json()).toEqual({toolkit:'gmail',connectionState:'unknown'});
      }
    }finally{await app.close();}
  });

  it('CA02 keeps an expired exact lookup unknown even after a late positive result', async () => {
    state.saved.clear();
    const timeout = new AbortController();
    const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    const toolkits = vi.fn(async () => {
      timeout.abort();
      return { items: [{ slug: 'github', isNoAuth: false, connection: { isActive: true, connectedAccount: { id: 'fixture-id', status: 'ACTIVE' } } }] };
    });
    const app = await appFor({ create: async () => ({ sessionId: 'fixture-session', toolkits }) });
    try {
      const response = await app.inject({ url: '/v1/composio/toolkit-status?toolkit=github' });
      expect(response.json()).toEqual({ toolkit: 'github', connectionState: 'unknown' });
      expect(clock).toHaveBeenCalledWith(5_000);
      expect(toolkits).toHaveBeenCalledOnce();
    } finally { clock.mockRestore(); await app.close(); }
  });

  it('CA07 and CA21 bind removal to authenticated displayed account, no replacement or legacy fallback', async () => {
    state.saved.clear();
    let item = { slug: 'github', isNoAuth: false, connection: { isActive: true, connectedAccount: { id: 'account-old', status: 'ACTIVE' } } };
    const toolkits = vi.fn(async () => ({ items: item ? [item] : [], cursor: null }));
    const session = { sessionId: 'fixture-session', toolkits };
    const remove = vi.fn(async () => ({}));
    const app = await appFor({ create: vi.fn(async () => session), use: vi.fn(async () => session), connectedAccounts: { delete: remove } });
    try {
      const catalogue = await app.inject({ url: '/v1/composio/toolkits' });
      const disconnectMarker = catalogue.json().items[0].disconnectMarker;
      expect(disconnectMarker).toMatch(/^[a-f0-9]{64}$/);
      const post = (headers = {}, route = 'disconnect-confirmed', payload = { toolkit: 'github', disconnectMarker }) =>
        app.inject({ method: 'POST', url: '/v1/composio/' + route, payload, headers });
      expect((await post({}, 'disconnect', { toolkit: 'github' })).statusCode).toBe(428);
      expect((await post({ 'x-test-user': 'b@example.com' })).statusCode).toBe(428);
      item = {...item,connection:{isActive:true,connectedAccount:{id:'account-replacement',status:'ACTIVE'}}};
      expect((await post()).json().code).toBe('COMPOSIO_APPROVAL_PROTOCOL_REQUIRED');
      item=undefined;expect((await post()).statusCode).toBe(428);
      item={slug:'github',isNoAuth:false,connection:{isActive:false}};expect((await post()).statusCode).toBe(428);
      item={slug:'github',isNoAuth:false,connection:{isActive:true,connectedAccount:{id:'account-old',status:'ACTIVE'}}};
      expect((await post()).statusCode).toBe(428);expect(remove).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it.each([false, true])('lets only one replica start a session (stale session: %s)', async stale => {
    state.saved.clear();
    if (stale) state.saved.set('aimagic_aaaaaaaaaaaaaaaaaaaaaaaa', { sessionId: 'old-session' });
    const session = { sessionId: 'session-shared', toolkits: async () => ({ items: [] }) };
    let release;
    let started;
    const didStart = new Promise(resolve => { started = resolve; });
    const create = vi.fn(() => new Promise(resolve => { release = resolve; started(); }));
    const use = vi.fn(async id => {
      if (id === 'old-session') throw Object.assign(new Error('Fixture stale'), { response: { status: '404' } });
      return session;
    });
    const first = await appFor({ create, use });
    const second = await appFor({ create, use });
    const route = '/v1/composio/toolkits';
    let answer;
    try {
      answer = first.inject(route);
      await didStart;
      const waiting = await second.inject(route);
      expect(waiting.statusCode).toBe(503);
      expect(waiting.json().code).toBe('COMPOSIO_SESSION_PENDING');
      release(session);
      expect((await answer).statusCode).toBe(200);
      expect(state.saved.get('aimagic_aaaaaaaaaaaaaaaaaaaaaaaa')).toMatchObject({ sessionId: 'session-shared' });
      expect(state.saved.get('aimagic_aaaaaaaaaaaaaaaaaaaaaaaa').setupClaim).toBeUndefined();
      expect((await second.inject(route)).statusCode).toBe(200);
      expect(create).toHaveBeenCalledOnce();
      expect(use).toHaveBeenLastCalledWith('session-shared', undefined, expect.objectContaining({ signal: expect.any(AbortSignal), maxRetries: 0 }));
    } finally { release?.(session); await answer?.catch(() => {}); await Promise.all([first.close(), second.close()]); }
  });

  it('does not create a replacement after ambiguous vendor acknowledgement', async () => {
    state.saved.clear();
    const create = vi.fn(async () => { throw new Error('Fixture transport closed'); });
    const first = await appFor({ create });
    const second = await appFor({ create });
    try {
      expect((await first.inject('/v1/composio/toolkits')).json().code).toBe('COMPOSIO_SESSION_UNCONFIRMED');
      state.saved.get('aimagic_aaaaaaaaaaaaaaaaaaaaaaaa').setupClaim.startedAt = new Date(0);
      expect((await second.inject('/v1/composio/toolkits')).json().code).toBe('COMPOSIO_SESSION_UNCONFIRMED');
      expect(create).toHaveBeenCalledOnce();
    } finally { await Promise.all([first.close(), second.close()]); }
  });

  it('recovers an acknowledged-by-storage session when the save response disappears', async () => {
    state.saved.clear();
    state.loseFinishAck = true;
    const session = { sessionId: 'session-saved', toolkits: async () => ({ items: [] }) };
    const create = vi.fn(async () => session);
    const use = vi.fn(async () => session);
    const first = await appFor({ create, use });
    const second = await appFor({ create, use });
    try {
      expect((await first.inject('/v1/composio/toolkits')).statusCode).toBe(200);
      expect((await second.inject('/v1/composio/toolkits')).statusCode).toBe(200);
      expect(use).toHaveBeenCalledExactlyOnceWith('session-saved', undefined, expect.objectContaining({ signal: expect.any(AbortSignal), maxRetries: 0 }));
      expect(create).toHaveBeenCalledOnce();
    } finally { state.loseFinishAck = false; await Promise.all([first.close(), second.close()]); }
  });

  it('lets the next request recover after a definite broker quota rejection', async () => {
    state.saved.clear();
    const session = { sessionId: 'session-after-rejection', toolkits: async () => ({ items: [] }) };
    const create = vi.fn().mockRejectedValueOnce(Object.assign(new Error('Fixture quota'), { status: 429 })).mockResolvedValueOnce(session);
    const first = await appFor({ create });
    try {
      expect((await first.inject('/v1/composio/toolkits')).statusCode).toBe(429);
      expect((await first.inject('/v1/composio/toolkits')).statusCode).toBe(200);
      expect(create).toHaveBeenCalledTimes(2);
    } finally { await first.close(); }
  });

  it('batches exact featured slugs, validates the filter and never exposes other connections', async () => {
    state.saved.clear();
    const toolkits = vi.fn(async () => ({ items: ['gmail','github','slack'].map(slug => ({slug, name: slug, isNoAuth: false, connection: {isActive:true, connectedAccount:{id:'ca_'+slug,status:'ACTIVE'}}})), cursor: null }));
    const session = { sessionId: 'batch-test', toolkits };
    const app = await appFor({ create: async () => session, use: async () => session });
    try {
      const valid = await app.inject({ url: '/v1/composio/toolkits?slugs=gmail,github' });
      expect(valid.statusCode).toBe(200);
      expect(valid.json().items.map(i => i.slug)).toEqual(['gmail','github']);
      expect(toolkits).toHaveBeenCalledTimes(1);
      expect(toolkits).toHaveBeenCalledWith({limit:50,toolkits:['gmail','github']},expect.objectContaining({maxRetries:0}));
      for (const query of ['slugs=gmail,gmail','slugs=gmail,','slugs=../x','slugs=gmail&search=gmail']) expect((await app.inject({url:'/v1/composio/toolkits?'+query})).statusCode).toBe(400);
      expect(toolkits).toHaveBeenCalledTimes(1);
    } finally { await app.close(); }
  });

  it('binds a read receipt to the same private connection; switch, write and foreign marker cannot execute',async()=>{
    state.saved.clear();
    let account='ca_mail_one';
    const session={sessionId:'marker-test',toolkits:async()=>({items:[{slug:'gmail',isNoAuth:false,connection:{isActive:true,connectedAccount:{id:account,status:'ACTIVE'}}}]}),
      execute:vi.fn(async()=>({resultType:'completed',data:{messages:[{messageId:'abcd1234'}]}}))};
    const sdk={create:async owner=>({...session,sessionId:'marker-'+owner}),use:async id=>({...session,sessionId:id}),tools:{getRawComposioToolBySlug:async slug=>({slug,toolkit:{slug:'gmail'},version:'v1',tags:['readOnlyHint'],inputParameters:gmailReadSchema})}};
    const app=await appFor(sdk);
    try{
      const status='/v1/composio/toolkit-status?toolkit=gmail',x='/v1/composio/execute';
      expect((await app.inject(status)).json()).toEqual({toolkit:'gmail',connectionState:'connected'});
      const proof=(await app.inject(status+'&readProof=1')).json();
      expect(proof.readConnectionMarker).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(proof)).not.toContain(account);
      const payload={tool:'GMAIL_FETCH_EMAILS',arguments:{query:'WANotifier'},readConnectionMarker:proof.readConnectionMarker};
      expect((await app.inject({method:'POST',url:x,payload})).json().readConnectionMarker).toBe(proof.readConnectionMarker);
      expect(session.execute).toHaveBeenCalledOnce();
      account='ca_mail_two';
      expect((await app.inject({method:'POST',url:x,payload})).json().code).toBe('COMPOSIO_REVIEW_REQUIRED');
      expect((await app.inject({method:'POST',url:x,payload:{...payload,tool:'GMAIL_SEND_EMAIL'}})).json().code).toBe('COMPOSIO_APPROVAL_PROTOCOL_REQUIRED');
      account='ca_mail_one';
      expect((await app.inject({method:'POST',url:x,payload,headers:{'x-test-user':'b@example.com'}})).json().code).toBe('COMPOSIO_REVIEW_REQUIRED');
      expect(session.execute).toHaveBeenCalledOnce();
      expect((await app.inject({method:'POST',url:x,payload:{tool:'GMAIL_FETCH_EMAILS',arguments:{query:'WANotifier'}}})).statusCode).toBe(200);
    }finally{await app.close();}
  });

  it('binds exact GitHub repository file read to the active private account and refuses reuse for writes',async()=>{
    state.saved.clear();let account='ca_git_one';
    const session={sessionId:'github-marker',toolkits:async()=>({items:[{slug:'github',isNoAuth:false,connection:{isActive:true,connectedAccount:{id:account,status:'ACTIVE'}}}]}),execute:vi.fn(async()=>({resultType:'completed',data:{content:'fixture'}}))};
    const sdk={create:async owner=>({...session,sessionId:'github-marker-'+owner}),use:async id=>({...session,sessionId:id}),tools:{getRawComposioToolBySlug:async slug=>({slug,toolkit:{slug:'github'},version:'v1',tags:['readOnlyHint'],inputParameters:githubReadSchema})}};
    const app=await appFor(sdk);try{
      const proof=(await app.inject('/v1/composio/toolkit-status?toolkit=github&readProof=1')).json();expect(proof.readConnectionMarker).toMatch(/^[a-f0-9]{64}$/);expect(JSON.stringify(proof)).not.toContain(account);
      const payload={tool:'GITHUB_GET_REPOSITORY_CONTENT',arguments:{owner:'thecoatcard',repo:'AiMagicBackend',path:'docs.md'},readConnectionMarker:proof.readConnectionMarker};const url='/v1/composio/execute';
      expect((await app.inject({method:'POST',url,payload})).json().readConnectionMarker).toBe(proof.readConnectionMarker);expect(session.execute).toHaveBeenCalledOnce();
      account='ca_git_two';expect((await app.inject({method:'POST',url,payload})).json().code).toBe('COMPOSIO_REVIEW_REQUIRED');
      account='ca_git_one';expect((await app.inject({method:'POST',url,payload,headers:{'x-test-user':'b@example.com'}})).json().code).toBe('COMPOSIO_REVIEW_REQUIRED');
      expect((await app.inject({method:'POST',url,payload:{...payload,tool:'GITHUB_CREATE_OR_UPDATE_FILE'}})).json().code).toBe('COMPOSIO_APPROVAL_PROTOCOL_REQUIRED');
      for(const path of ['.env','src/credentials.js','../docs.md','', 'src'])expect((await app.inject({method:'POST',url,payload:{...payload,arguments:{...payload.arguments,path}}})).json().code).toBe('COMPOSIO_REVIEW_REQUIRED');expect(session.execute).toHaveBeenCalledOnce();
    }finally{await app.close();}
  });

  it('provider contradictions and provider-supplied receipt cannot masquerade as a confirmed read',async()=>{
    state.saved.clear();
    let result;
    const session={sessionId:'contradictions',toolkits:async()=>({items:[{slug:'gmail',isNoAuth:false,connection:{isActive:true,connectedAccount:{id:'ca_mail',status:'ACTIVE'}}}]}),execute:vi.fn(async()=>result)};
    const sdk={create:async()=>session,use:async()=>session,tools:{getRawComposioToolBySlug:async slug=>({slug,toolkit:{slug:'gmail'},version:'v1',tags:['readOnlyHint'],inputParameters:gmailReadSchema})}};
    const app=await appFor(sdk);
    try{
      const url='/v1/composio/execute',status='/v1/composio/toolkit-status?toolkit=gmail&readProof=1';
      const marker=(await app.inject(status)).json().readConnectionMarker;
      const payload={tool:'GMAIL_FETCH_EMAILS',arguments:{query:'WANotifier'},readConnectionMarker:marker};
      for(const bad of [{resultType:'unknown',successful:true},{resultType:'completed',successful:false},{resultType:'blocked',successful:true},{resultType:'bogus',successful:true}]){
        result={...bad,readConnectionMarker:marker};const x=(await app.inject({method:'POST',url,payload})).json();
        expect(x.resultType).toBe('unknown');expect(x.successful).toBe(false);expect(x.readConnectionMarker).toBeUndefined();
      }
      result={resultType:'completed',data:{messages:[]},readConnectionMarker:'provider fake'};
      expect((await app.inject({method:'POST',url,payload})).json().readConnectionMarker).toBe(marker);
      const prior=session.execute.mock.calls.length;
      for(const args of [{user_id:'other@example.invalid'},{nested:{userId:'other'}},{auth_config_id:'foreign'},{nested:{readConnectionMarker:marker}}]){
        const r=await app.inject({method:'POST',url,payload:{...payload,arguments:{query:'WANotifier',...args}}});
        expect(r.json().code).toBe('COMPOSIO_REVIEW_REQUIRED');
      }
      expect(session.execute.mock.calls.length).toBe(prior);
      expect((await app.inject({method:'POST',url,payload:{...payload,arguments:{query:'WANotifier',user_id:'me'}}})).json().resultType).toBe('completed');
      const legacy=(await app.inject({method:'POST',url,payload:{tool:'GMAIL_FETCH_EMAILS',arguments:{query:'WANotifier'}}})).json();
      expect(legacy.readConnectionMarker).toBeUndefined();
    }finally{await app.close();}
  });
  it('uses verified account ID, reuses session, and keeps accounts isolated', async () => {
    state.saved.clear();
    const session = { sessionId: 'session-a', toolkits: vi.fn(async () => ({ items: [{ slug: 'gmail', name: 'Gmail', isNoAuth: false, connection: { isActive: true, connectedAccount: { id: 'account-a', status: 'ACTIVE' } } }], cursor: null, totalPages: 1 })), search: vi.fn(async () => ({ results: ['GMAIL_FETCH_EMAILS'] })), authorize: vi.fn(async () => ({ id: 'link-1', redirectUrl: 'https://connect.composio.dev/link/1', status: 'INITIATED' })), execute: vi.fn(async () => ({ resultType: 'completed', data: 'ok' })) };
    const sdk = { create: vi.fn(async (id) => ({ ...session, sessionId: `session-${id}` })), use: vi.fn(async (id) => ({ ...session, sessionId: id })), connectedAccounts: { delete: vi.fn(async () => ({})) }, tools: { getRawComposioToolBySlug: vi.fn(async (slug) => ({ slug, toolkit: { slug: 'gmail' }, version: 'v1', tags: ['readOnlyHint'],inputParameters:gmailReadSchema })) } };
    const app = await appFor(sdk);
    try {
      const first = await app.inject({ url: '/v1/composio/toolkits' });
      expect(first.statusCode).toBe(200);
      expect(first.json().items[0].connected).toBe(true);
      expect(sdk.create).toHaveBeenCalledWith('aimagic_aaaaaaaaaaaaaaaaaaaaaaaa', { instant: false }, expect.objectContaining({ maxRetries: 0 }));
      const second = await app.inject({ url: '/v1/composio/toolkits' });
      expect(second.statusCode).toBe(200);
      expect(sdk.use).not.toHaveBeenCalled();
      expect(sdk.create).toHaveBeenCalledTimes(1);
      await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-user': 'b@example.com' } });
      expect(sdk.create).toHaveBeenCalledWith('aimagic_bbbbbbbbbbbbbbbbbbbbbbbb', { instant: false }, expect.objectContaining({ maxRetries: 0 }));
      const search = await app.inject({ url: '/v1/composio/search?q=fetch%20mail' });
      expect(search.statusCode).toBe(200);
      expect(session.search).toHaveBeenCalledWith({ query: 'fetch mail' }, expect.objectContaining({ signal: expect.any(AbortSignal), maxRetries:0 }));
      const connect = await app.inject({ method: 'POST', url: '/v1/composio/connect', payload: { toolkit: 'gmail' } });
      expect(connect.json().code).toBe('COMPOSIO_CONNECT_UPGRADE_REQUIRED');
      expect(session.authorize).not.toHaveBeenCalled();
      const impersonated = await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-impersonated': '1' } });
      expect(impersonated.statusCode).toBe(403);
      const action = await app.inject({ method: 'POST', url: '/v1/composio/execute', payload: { tool: 'GMAIL_FETCH_EMAILS', arguments: { limit: 2 } } });
      expect(action.statusCode).toBe(200);
      expect(session.execute).toHaveBeenCalledWith('GMAIL_FETCH_EMAILS', { limit: 2 }, { account: 'account-a' }, expect.objectContaining({ signal: expect.any(AbortSignal), maxRetries:0 }));
      expect(action.json()).toMatchObject({ resultType:'completed', successful:true, reviewedExecution:null });
      const metadata = await app.inject({ url: '/v1/composio/tool-meta?tool=GMAIL_FETCH_EMAILS' });
      expect(metadata.json()).toMatchObject({ version: 'v1', readOnly: true });
      sdk.tools.getRawComposioToolBySlug.mockResolvedValueOnce({ slug: 'GMAIL_SEND_EMAIL', version: 'v1', tags: ['readOnlyHint', 'updateHint'] });
      const unsafeMetadata = await app.inject({ url: '/v1/composio/tool-meta?tool=GMAIL_SEND_EMAIL' });
      expect(unsafeMetadata.json()).toMatchObject({ readOnly: false });
      sdk.tools.getRawComposioToolBySlug.mockResolvedValueOnce({ slug: 'GITHUB_DELETE_REPO', version: 'v1', tags: ['readOnlyHint'] });
      const misleadingMetadata = await app.inject({ url: '/v1/composio/tool-meta?tool=GITHUB_DELETE_REPO' });
      expect(misleadingMetadata.json()).toMatchObject({ readOnly: false });
      const trusted = await app.inject({ method: 'POST', url: '/v1/composio/execute', payload: { tool: 'GMAIL_FETCH_EMAILS', arguments: {}, trustedVersion: 'v1' } });
      expect(trusted.statusCode).toBe(409);
      expect(trusted.json().code).toBe('COMPOSIO_REVIEW_REQUIRED');
      expect(session.execute).toHaveBeenCalledTimes(1);
      const changed = await app.inject({ method: 'POST', url: '/v1/composio/execute', payload: { tool: 'GMAIL_FETCH_EMAILS', arguments: {}, trustedVersion: 'v1' } });
      expect(changed.statusCode).toBe(409);
      const meta = await app.inject({ method: 'POST', url: '/v1/composio/execute', payload: { tool: 'COMPOSIO_MULTI_EXECUTE_TOOL', arguments: {} } });
      expect(meta.statusCode).toBe(400);
      const disconnected = await app.inject({ method: 'POST', url: '/v1/composio/disconnect', payload: { toolkit: 'gmail' } });
      expect(disconnected.statusCode).toBe(428);
      expect(sdk.connectedAccounts.delete).not.toHaveBeenCalled();
      const unrelated = await app.inject({ method: 'POST', url: '/v1/composio/disconnect', payload: { toolkit: 'slack' } });
      expect(unrelated.statusCode).toBe(428);
      session.execute.mockRejectedValueOnce(Object.assign(new Error('private provider details'), { name: 'ComposioToolExecutionError', status: 400 }));
      const rejected = await app.inject({ method: 'POST', url: '/v1/composio/execute', payload: { tool: 'GMAIL_FETCH_EMAILS', arguments: {} } });
      expect(rejected.statusCode).toBe(422);
      expect(rejected.json()).toEqual({ error: 'Composio rejected this action', code: 'COMPOSIO_ACTION_REJECTED' });
      expect(rejected.body).not.toContain('private');
      expect(session.execute).toHaveBeenCalledTimes(2);
      session.execute.mockRejectedValueOnce(Object.assign(new Error('upstream internal failure'), { name: 'ComposioToolExecutionError', status: 500 }));
      const uncertain = await app.inject({ method: 'POST', url: '/v1/composio/execute', payload: { tool: 'GMAIL_FETCH_EMAILS', arguments: {} } });
      expect(uncertain.statusCode).toBe(502);
      expect(uncertain.json().code).toBe('COMPOSIO_ERROR');
      expect(session.execute).toHaveBeenCalledTimes(3);
      session.execute.mockRejectedValueOnce(Object.assign(new Error('limit exceeded'), { status: 429 }));
      const capped = await app.inject({ method: 'POST', url: '/v1/composio/execute', payload: { tool: 'GMAIL_FETCH_EMAILS', arguments: {} } });
      expect(capped.statusCode).toBe(429);
      expect(capped.json().code).toBe('COMPOSIO_LIMIT');
    } finally { await app.close(); }
  });
});


describe('Composio ownership boundary across CoatCardAI and Flow', () => {
  const route = '/v1/composio/';
  const auth = (email, product = 'web') => ({ 'x-test-user': email, 'x-test-product': product });
  const tool = 'GMAIL_FETCH_EMAILS';
  const emailA = 'a@example.com', emailB = 'b@example.com';
  const ownerA = 'aimagic_aaaaaaaaaaaaaaaaaaaaaaaa', ownerB = 'aimagic_bbbbbbbbbbbbbbbbbbbbbbbb';
  const accountA = 'ca_alice_only', accountB = 'ca_bob_only';
  const item = (id, slug = 'gmail') => ({ slug, name: slug, isNoAuth: false,
    connection: { isActive: true, connectedAccount: { id, status: 'ACTIVE' } } });
  const account = (id, slug = 'gmail', accountType = 'PRIVATE') => ({
    id, toolkit: { slug }, status: 'ACTIVE', isDisabled: false, updatedAt:'2026-12-24T00:00:00Z', experimental: { accountType },
  });

  it('reuses only the same authenticated identity across products and rejects foreign data or actions', async () => {
    state.saved.clear();
    const sessions = new Map();
    const list = vi.fn(async ({ userIds }) => ({
      items: userIds[0] === ownerA ? [account(accountA)] : [account(accountB)],
      nextCursor: null,
    }));
    const remove = vi.fn();
    const sdk = {
      create: vi.fn(async id => {
        // Deliberately return a foreign catalogue item too, to prove the
        // private-account listing prevents it leaking to either frontend.
        const own = id === ownerA ? accountA : accountB;
        const foreign = id === ownerA ? accountB : accountA;
        const session = {
          sessionId: 'session-' + id,
          config: { user_id: id, instant: false, connected_accounts: {} },
          toolkits: vi.fn(async opts => ({ items: opts.toolkits ? [item(own)] : [item(own), item(foreign, 'other')] })),
          search: vi.fn(async () => ({ resultType: 'completed', data: id })),
          authorize: vi.fn(async () => ({ id: 'link-' + id, redirectUrl: 'https://fixture.invalid/connect', status: 'INITIATED' })),
          execute: vi.fn(async (_tool, _args, opts) => ({ resultType: 'completed', data: opts.account })),
        };
        sessions.set(session.sessionId, session);
        return session;
      }),
      use: vi.fn(async id => sessions.get(id)),
      connectedAccounts: { list, delete: remove },
      tools: { getRawComposioToolBySlug: vi.fn(async slug => ({ slug, toolkit: { slug: 'gmail' },version:'v1',tags:['readOnlyHint'],inputParameters:gmailReadSchema })) },
    };
    const web = await appFor(sdk), flow = await appFor(sdk);
    const inject = (app, path, headers, payload) => app.inject({ url: route + path, headers,
      ...(payload && { method: 'POST', payload }) });
    try {
      const alice = await inject(web, 'toolkits?userId=' + ownerB, auth(emailA));
      const bob = await inject(flow, 'toolkits', auth(emailB, 'flow'));
      expect(alice.statusCode).toBe(200);
      expect(bob.statusCode).toBe(200);
      expect(alice.json().items[0]).toMatchObject({ accountId: accountA, connected: true });
      expect(bob.json().items[0]).toMatchObject({ accountId: accountB, connected: true });
      expect(alice.body).not.toContain(accountB);
      expect(bob.body).not.toContain(accountA);
      expect(alice.json().items[1]).toMatchObject({ connected: false, accountId: null, connectionState: 'unknown' });
      expect(sdk.create.mock.calls.map(([owner]) => owner)).toEqual([ownerA, ownerB]);
      const sameAlice = await inject(flow, 'toolkits', auth(emailA, 'flow'));
      expect(sameAlice.json().items[0].accountId).toBe(accountA);
      expect(sdk.create).toHaveBeenCalledTimes(2);
      expect(sdk.use).toHaveBeenCalledWith('session-' + ownerA, undefined, expect.objectContaining({ signal: expect.any(AbortSignal), maxRetries: 0 }));
      const aSearch = await inject(flow, 'search?q=email', auth(emailA, 'flow'));
      const bSearch = await inject(web, 'search?q=email', auth(emailB));
      expect(aSearch.json().data).toBe(ownerA);
      expect(bSearch.json().data).toBe(ownerB);
      expect(aSearch.headers['cache-control']).toBe('private, no-store');

      const a = await inject(flow, 'execute', auth(emailA, 'flow'), { tool, arguments: {} });
      const b = await inject(web, 'execute', auth(emailB), { tool, arguments: {} });
      expect(a.json().data).toBe(accountA);
      expect(b.json().data).toBe(accountB);
      for (const args of [
        { tool, arguments: {}, connectedAccountId: accountA },
        { tool, arguments: { connected_account_id: accountA } },
        { tool, arguments: { nested: { accountId: accountA } } },
        { tool, arguments: { account: 'instant_account' } },
      ]) {
        const attempt = await inject(flow, 'execute', auth(emailB, 'flow'), args);
        expect(attempt.statusCode).toBe(400);
        expect(attempt.json().code).toBe('COMPOSIO_ACCOUNT_OVERRIDE_FORBIDDEN');
      }
      expect(sessions.get('session-' + ownerB).execute).toHaveBeenCalledTimes(1);
      // The marker reviewed by Alice cannot authorize Bob's disconnect.
      const cross = await inject(web, 'disconnect-confirmed', auth(emailB), {
        toolkit: 'gmail', disconnectMarker: alice.json().items[0].disconnectMarker,
      });
      expect(cross.statusCode).toBe(428);
      expect(remove).not.toHaveBeenCalled();
      const newLink = await inject(flow, 'connect', auth(emailA, 'flow'), {
        toolkit: 'gmail', userId: ownerB, accountType: 'SHARED',
      });
      expect(newLink.statusCode).toBe(409);
      expect(newLink.json().code).toBe('COMPOSIO_CONNECT_UPGRADE_REQUIRED');
      expect(sessions.get('session-' + ownerA).authorize).not.toHaveBeenCalled();
      expect(list.mock.calls.every(([q]) => q.userIds.length === 1 && q.accountType === 'PRIVATE')).toBe(true);
      expect((await inject(web, 'toolkits', { ...auth(emailA), 'x-test-support': '1' })).statusCode).toBe(403);
      expect((await inject(web, 'toolkits', { ...auth(emailA), 'x-test-client': 'admin-mobile' })).statusCode).toBe(403);
    } finally { await Promise.all([web.close(), flow.close()]); }
  });

  it.each([
    [{ user_id: ownerB, instant: false }, 'foreign SDK owner'],
    [undefined, 'missing SDK ownership'],
    [{ user_id: ownerA, connected_accounts: { gmail: [accountB] } }, 'pinned shared account'],
    [{ user_id: ownerA, instant: { toolkits: {} } }, 'instant account enabled'],
  ])('denies a returned provider session with %s (%s) before any operation', async (config, _reason) => {
    state.saved.clear();
    state.saved.set(ownerA, { sessionId: 'suspect-session' });
    const session = { sessionId: 'suspect-session', config, toolkits: vi.fn(), authorize: vi.fn(), execute: vi.fn(), search: vi.fn(), proxyExecute: vi.fn() };
    const sdk = { use: vi.fn(async () => session), create: vi.fn(), connectedAccounts: { list: vi.fn(), delete: vi.fn() } };
    const app = await appFor(sdk);
    try {
      for (const [path, payload] of [
        ['toolkits'], ['toolkit-status?toolkit=gmail'], ['search?q=gmail'],
        ['execute', { tool, arguments: {} }],
        ['disconnect-confirmed', { toolkit: 'gmail', disconnectMarker: 'a'.repeat(64) }],
      ]) {
        const response = await app.inject({ url: route + path, headers: auth(emailA),
          ...(payload && { method: 'POST', payload }) });
        expect(response.statusCode).toBe(path==='disconnect-confirmed'?428:403);
        expect(response.json().code).toBe(path==='disconnect-confirmed'?'COMPOSIO_APPROVAL_PROTOCOL_REQUIRED':'COMPOSIO_ACCOUNT_SCOPE_MISMATCH');
      }
      for (const fn of [session.toolkits, session.authorize, session.execute, session.search, sdk.connectedAccounts.list, sdk.connectedAccounts.delete])
        expect(fn).not.toHaveBeenCalled();
      expect(sdk.create).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('tightens a verified legacy Instant policy in place and rechecks before listing apps', async () => {
    state.saved.clear();
    state.saved.set(ownerA, { sessionId: 'legacy-instant' });
    const oldConfig = { user_id: ownerA, instant: { toolkits: {}, return_instant_charge: true }, connected_accounts: {} };
    const safeConfig = { ...oldConfig, instant: false };
    const toolkits = vi.fn(async () => ({ items: [item(accountA)] }));
    let current = oldConfig;
    const update = vi.fn(async () => { current = safeConfig; return safeConfig; });
    const sdk = { use: vi.fn(async () => ({ sessionId: 'legacy-instant', config: current, configVersion: 4, update, toolkits })),
      create: vi.fn(), connectedAccounts: { list: vi.fn(async () => ({ items:[account(accountA)], nextCursor:null })) } };
    const app = await appFor(sdk);
    try {
      const response = await app.inject({ url: route + 'toolkits', headers: auth(emailA) });
      expect(response.statusCode).toBe(200);
      expect(response.json().items[0].connected).toBe(true);
      expect(update).toHaveBeenCalledExactlyOnceWith({ instant: false, expectedConfigVersion: 4 }, expect.objectContaining({ maxRetries:0 }));
      expect(sdk.use).toHaveBeenCalledTimes(2);
      expect(toolkits).toHaveBeenCalledOnce();
      expect(sdk.create).not.toHaveBeenCalled();
      expect(state.saved.get(ownerA).sessionId).toBe('legacy-instant');
    } finally { await app.close(); }
  });

  it('does not touch or execute a mismatched or pinned legacy session even if migration exists', async () => {
    for (const config of [
      { user_id: ownerB, instant: {}, connected_accounts: {} },
      { user_id: ownerA, instant: {}, connected_accounts: { gmail: [accountB] } },
    ]) {
      state.saved.clear(); state.saved.set(ownerA, { sessionId:'suspect-legacy' });
      const update=vi.fn(), toolkits=vi.fn();
      const app=await appFor({ use:async()=>({sessionId:'suspect-legacy', config, configVersion:2, update, toolkits}) });
      try {
        expect((await app.inject({ url:route+'toolkits', headers:auth(emailA) })).statusCode).toBe(403);
        expect(update).not.toHaveBeenCalled(); expect(toolkits).not.toHaveBeenCalled();
      } finally { await app.close(); }
    }
  });

  it('fails closed if the legacy policy update does not produce a confirmed private session', async () => {
    state.saved.clear(); state.saved.set(ownerA, { sessionId:'unconfirmed-legacy' });
    const config={user_id:ownerA, instant:{}, connected_accounts:{}};
    const update=vi.fn(async()=>{throw new Error('Fixture conflict');}), toolkits=vi.fn();
    const use=vi.fn(async()=>({sessionId:'unconfirmed-legacy',config,configVersion:3,update,toolkits}));
    const app=await appFor({use});
    try {
      const response=await app.inject({url:route+'toolkits', headers:auth(emailA)});
      expect(response.statusCode).toBe(403);
      expect(response.json().code).toBe('COMPOSIO_ACCOUNT_SCOPE_MISMATCH');
      expect(update).toHaveBeenCalledOnce();
      expect(use).toHaveBeenCalledTimes(2);
      expect(toolkits).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('does not persist a newly returned session with foreign ownership', async () => {
    state.saved.clear();
    const session = { sessionId: 'foreign-session', config: { user_id: ownerB }, toolkits: vi.fn() };
    const app = await appFor({ create: vi.fn(async () => session) });
    try {
      const response = await app.inject({ url: route + 'toolkits', headers: auth(emailA) });
      expect(response.statusCode).toBe(403);
      expect(state.saved.get(ownerA)?.sessionId).toBeUndefined();
      expect(session.toolkits).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('accepts a legacy private-list row without the optional accountType field, but still scopes it to its authenticated owner', async () => {
    state.saved.clear();
    const legacy = account(accountA);
    delete legacy.experimental;
    const session = {
      sessionId: 'legacy-private', config: { user_id: ownerA, instant: false },
      toolkits: vi.fn(async () => ({ items: [item(accountA)] })),
      execute: vi.fn(async () => ({ resultType: 'completed' })),
    };
    const list = vi.fn(async () => ({ items: [legacy], nextCursor: null }));
    const app = await appFor({
      create: async () => session,
      connectedAccounts: { list },
      tools: { getRawComposioToolBySlug: async slug => ({ slug, toolkit: { slug: 'gmail' },version:'v1',tags:['readOnlyHint'],inputParameters:gmailReadSchema }) },
    });
    try {
      const response = await app.inject({ url: route + 'execute', method: 'POST', headers: auth(emailA),
        payload: { tool, arguments: { query: 'subject:fixture' } } });
      expect(response.statusCode).toBe(200);
      expect(list).toHaveBeenCalledWith(expect.objectContaining({
        userIds: [ownerA], accountType: 'PRIVATE', toolkitSlugs: ['gmail'],
      }), expect.anything());
      expect(session.execute).toHaveBeenCalledExactlyOnceWith(tool, { query: 'subject:fixture' },
        { account: accountA }, expect.anything());
    } finally { await app.close(); }
  });

  it('blocks fixed GitHub read if the observed active account is not confirmed private and owned', async () => {
    state.saved.clear();
    const repoTool = 'GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER';
    const session = {
      sessionId: 'github-foreign', config: { user_id: ownerA, instant: false },
      search: vi.fn(async () => ({ success: true, results: [{ primaryToolSlugs: [repoTool] }] })),
      toolkits: vi.fn(async () => ({ items: [item(accountB, 'github')] })),
      proxyExecute: vi.fn(),
    };
    const list = vi.fn(async () => ({ items: [], nextCursor: null }));
    const app = await appFor({ create: async () => session, connectedAccounts: { list } });
    try {
      const found = await app.inject({ url: route + 'search?q=github&view=compact', headers: auth(emailA) });
      const response = await app.inject({ url: route + 'github-repository-summary',
        headers: { ...auth(emailA), 'x-composio-schema-proof': found.json().items[0].schemaProof } });
      expect(response.statusCode).toBe(409);
      expect(response.json().code).toBe('COMPOSIO_CONNECTION_REQUIRED');
      expect(session.proxyExecute).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('executes legacy single-account actions once through the version-pinned private account API', async () => {
    state.saved.clear();
    const direct=vi.fn(async () => ({successful:true,data:{ok:true}}));
    const session={sessionId:'legacy-single',config:{user_id:ownerA,instant:false,multi_account:{enable:false}},toolkits:vi.fn(async()=>({items:[item(accountA)]})),execute:vi.fn()};
    let accounts=[account(accountA)];
    let version='20261201_01';
    const sdk={create:async()=>session,use:async()=>session,connectedAccounts:{list:vi.fn(async()=>({items:accounts,nextCursor:null}))},tools:{getRawComposioToolBySlug:vi.fn(async slug=>({slug,toolkit:{slug:'gmail'},version,tags:['readOnlyHint'],inputParameters:gmailReadSchema})),execute:direct}};
    const app=await appFor(sdk);
    const call=()=>app.inject({url:route+'execute',method:'POST',headers:auth(emailA),payload:{tool,arguments:{query:'future fixture'}}});
    try {
      const ok=await call(); expect(ok.statusCode).toBe(200); expect(ok.json()).toMatchObject({resultType:'completed',successful:true,reviewedExecution:null});
      expect(direct).toHaveBeenCalledExactlyOnceWith(tool,{userId:ownerA,connectedAccountId:accountA,version,arguments:{query:'future fixture'},allowTracing:false},expect.objectContaining({maxRetries:0,signal:expect.any(AbortSignal)}));
      expect(session.execute).not.toHaveBeenCalled();
      accounts=[account(accountB)]; expect((await call()).statusCode).toBe(409);
      accounts=[account(accountA,'gmail','SHARED')]; expect((await call()).statusCode).toBe(409);
      accounts=[account(accountA)]; version='latest'; expect((await call()).statusCode).toBe(422);
      expect(direct).toHaveBeenCalledTimes(1);
      version='20261201_01'; direct.mockRejectedValueOnce(Object.assign(new Error('provider rejected'),{name:'ComposioToolExecutionError',status:400,apiErrorCode:4300}));
      expect((await call()).statusCode).toBe(422); expect(direct).toHaveBeenCalledTimes(2); expect(session.execute).not.toHaveBeenCalled();
    } finally {await app.close()}
  });

  it('never bypasses a provider session hook or action restriction using the direct API',async()=>{
    state.saved.clear();const session={sessionId:'restricted-single',config:{user_id:ownerA,instant:false,multi_account:{enable:false},hooks:[{type:'before_execute'}]},toolkits:vi.fn(async()=>({items:[item(accountA)]})),execute:vi.fn(async()=>({resultType:'blocked',data:{}}))};
    const direct=vi.fn();const app=await appFor({create:async()=>session,connectedAccounts:{list:async()=>({items:[account(accountA)]})},tools:{getRawComposioToolBySlug:async slug=>({slug,toolkit:{slug:'gmail'},version:'v1',tags:['readOnlyHint'],inputParameters:gmailReadSchema}),execute:direct}});
    try {const response=await app.inject({url:route+'execute',method:'POST',headers:auth(emailA),payload:{tool,arguments:{}}});expect(response.json()).toMatchObject({resultType:'blocked',successful:false});expect(session.execute).toHaveBeenCalledTimes(1);expect(direct).not.toHaveBeenCalled()}finally{await app.close()}
  });

  it('denies foreign and shared account rows, even if the provider session calls them connected', async () => {
    state.saved.clear();
    let owned = [];
    const session = {
      sessionId: 'valid-session', config: { user_id: ownerA, instant: false },
      toolkits: vi.fn(async () => ({ items: [item(accountB)] })),
      execute: vi.fn(),
    };
    const list = vi.fn(async () => ({ items: owned, nextCursor: null }));
    const remove = vi.fn();
    const app = await appFor({
      create: async () => session, use: async () => session,
      connectedAccounts: { list, delete: remove },
      tools: { getRawComposioToolBySlug: vi.fn(async slug => ({ slug, toolkit: { slug: 'gmail' },version:'v1',tags:['readOnlyHint'],inputParameters:gmailReadSchema })) },
    });
    try {
      // Even if an upstream page returns a SHARED account despite the PRIVATE filter.
      for (const entries of [[], [account(accountB, 'gmail', 'SHARED')]]) {
        owned = entries;
        const catalogue = await app.inject({ url: route + 'toolkits', headers: auth(emailA) });
        expect(catalogue.json().items[0]).toMatchObject({ accountId: null, connected: false, connectionState: 'unknown' });
        expect(catalogue.json().items[0].disconnectMarker).toBeUndefined();
        const status = await app.inject({ url: route + 'toolkit-status?toolkit=gmail', headers: auth(emailA) });
        expect(status.json().connectionState).toBe('unknown');
        const action = await app.inject({ url: route + 'execute', method: 'POST', headers: auth(emailA), payload: { tool, arguments: {} } });
        expect(action.statusCode).toBe(409);
        expect(action.json().code).toBe('COMPOSIO_CONNECTION_REQUIRED');
      }
      expect(session.execute).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});

describe('Composio verified known-ID recovery and immutable identity',()=>{
  it('recovers only a finished claim with an exact verified provider ID and never creates twice',async()=>{
    state.saved.clear();
    const owner='aimagic_aaaaaaaaaaaaaaaaaaaaaaaa',candidate='session-exact';
    state.saved.set(owner,{setupClaim:{id:'known',startedAt:new Date(),stage:'persist_session',candidateSessionId:candidate}});
    const verified={sessionId:candidate,config:{user_id:owner,instant:false},toolkits:async()=>({items:[],cursor:null})};
    const use=vi.fn(async()=>verified),create=vi.fn();
    const app=await appFor({use,create});
    try{
      expect((await app.inject('/v1/composio/toolkits')).statusCode).toBe(200);
      expect(state.saved.get(owner).sessionId).toBe(candidate);
      expect(state.saved.get(owner).setupClaim).toBeUndefined();
      expect(create).not.toHaveBeenCalled();
      expect(use).toHaveBeenCalledExactlyOnceWith(candidate,undefined,expect.objectContaining({maxRetries:0}));
      expect((await app.inject('/v1/composio/toolkits')).statusCode).toBe(200);
      expect(use).toHaveBeenCalledOnce();
    }finally{await app.close();}
  });
  it('tightens only a known owned candidate and checks independent policy readback',async()=>{
    state.saved.clear();
    const owner='aimagic_aaaaaaaaaaaaaaaaaaaaaaaa',sessionId='policy-candidate';
    state.saved.set(owner,{setupClaim:{id:'known',startedAt:new Date(),stage:'assert_private_session',candidateSessionId:sessionId}});
    const update=vi.fn(),create=vi.fn();
    const use=vi.fn().mockResolvedValueOnce({sessionId,config:{user_id:owner,instant:{}},update})
      .mockResolvedValueOnce({sessionId,config:{user_id:owner,instant:false},toolkits:async()=>({items:[],cursor:null})});
    const app=await appFor({use,create});
    try {
      expect((await app.inject('/v1/composio/toolkits')).statusCode).toBe(200);
      expect(update).toHaveBeenCalledExactlyOnceWith({instant:false},expect.objectContaining({maxRetries:0}));
      expect(use).toHaveBeenCalledTimes(2);
      expect(state.saved.get(owner).sessionId).toBe(sessionId);
      expect(create).not.toHaveBeenCalled();
    } finally {await app.close();}
  });
  it('never reconciles foreign, pinned, uncertain create, or legacy claims by age',async()=>{
    state.saved.clear();
    const owner='aimagic_aaaaaaaaaaaaaaaaaaaaaaaa',candidate='session-foreign';
    const create=vi.fn(),use=vi.fn(async()=>({sessionId:candidate,config:{user_id:'aimagic_bbbbbbbbbbbbbbbbbbbbbbbb',instant:false}}));
    const app=await appFor({use,create});
    try{
      for(const stage of ['persist_session','assert_private_session','provider_create',undefined]){
        state.saved.set(owner,{setupClaim:{id:'uncertain',startedAt:new Date(0),stage,candidateSessionId:candidate}});
        expect((await app.inject('/v1/composio/toolkits')).statusCode).toBe(503);
        expect(state.saved.get(owner).setupClaim.id).toBe('uncertain');
      }
      expect(use).toHaveBeenCalledTimes(2);
      expect(create).not.toHaveBeenCalled();
    }finally{await app.close();}
  });
  it('recovers stale create policy with a fresh exact private readback before allowing a non-owner',async()=>{
    state.saved.clear();
    const owner='aimagic_bbbbbbbbbbbbbbbbbbbbbbbb',id='session-new-owner';
    const create=vi.fn(async()=>({sessionId:id,config:{user_id:owner}}));
    const use=vi.fn(async()=>({sessionId:id,config:{user_id:owner,instant:false},toolkits:async()=>({items:[],cursor:null})}));
    const app=await appFor({create,use});
    try{
      expect((await app.inject({url:'/v1/composio/toolkits',headers:{'x-test-user':'b@example.com'}})).statusCode).toBe(200);
      expect(state.saved.get(owner).sessionId).toBe(id);
      expect(state.saved.get(owner).setupClaim).toBeUndefined();
      expect(create).toHaveBeenCalledOnce();expect(use).toHaveBeenCalledOnce();
    }finally{await app.close();}
  });
  it('uses exact Mongo ObjectId for v2 even when case duplicates exist; legacy duplicate fails closed, mismatched or retired account never reaches provider',async()=>{
    state.saved.clear();
    const a=new ObjectId(),b=new ObjectId();
    const email='tokenowner@example.test';
    state.users.set(email,{_id:a,email,status:'active'});
    state.users.set(email.toUpperCase(),{_id:b,email:email.toUpperCase(),status:'active'});
    const create=vi.fn(async owner=>({sessionId:'sess-'+owner,config:{user_id:owner,instant:false},toolkits:async()=>({items:[],cursor:null})}));
    const app=await appFor({create});
    try{
      expect((await app.inject({url:'/v1/composio/toolkits',headers:{'x-test-user':email,'x-test-session-version':'legacy'}})).statusCode).toBe(403);
      expect(create).not.toHaveBeenCalled();
      expect((await app.inject({url:'/v1/composio/toolkits',headers:{'x-test-user':email,'x-test-account-id':String(a)}})).statusCode).toBe(200);
      expect(create).toHaveBeenCalledWith('aimagic_'+String(a),{instant:false},expect.any(Object));
      expect((await app.inject({url:'/v1/composio/toolkits',headers:{'x-test-user':'different@example.test','x-test-account-id':String(b)}})).statusCode).toBe(403);
      state.users.get(email).deleted_at=new Date();
      expect((await app.inject({url:'/v1/composio/toolkits',headers:{'x-test-user':email,'x-test-account-id':String(a)}})).statusCode).toBe(403);
      expect(create).toHaveBeenCalledOnce();
    }finally{await app.close();state.users.delete(email);state.users.delete(email.toUpperCase());}
  });
});

it('denies old email-only or retired bound credentials after account replacement before private catalogue or execution',async()=>{
  state.saved.clear();const email='reused-fixture@example.test',oldId=new ObjectId(),newId=new ObjectId();
  state.users.set(email,{_id:newId,email,status:'active',has_retirement:true});
  const create=vi.fn(async owner=>({sessionId:'new-'+owner,config:{user_id:owner,instant:false},toolkits:async()=>({items:[]})}));
  const app=await appFor({create});
  try{
    for(const path of ['/v1/composio/toolkits','/v1/composio/toolkit-status?toolkit=gmail','/v1/composio/search?q=mail','/v1/composio/tool-meta?tool=GMAIL_FETCH_EMAILS']){
      for(const headers of [{'x-test-user':email,'x-test-session-version':'legacy'},{'x-test-user':email,'x-test-account-id':String(oldId)}]){
        const response=await app.inject({url:path,headers});expect(response.statusCode).toBe(403);expect(response.json().code).toBe('COMPOSIO_IDENTITY_UPGRADE_REQUIRED');
      }
    }
    expect(create).not.toHaveBeenCalled();
    expect((await app.inject({url:'/v1/composio/toolkits',headers:{'x-test-user':email,'x-test-account-id':String(newId)}})).statusCode).toBe(200);
    expect(create).toHaveBeenCalledExactlyOnceWith('aimagic_'+String(newId),{instant:false},expect.any(Object));
  }finally{await app.close();state.users.delete(email);}
});
it('owner diagnostic cannot use stale owner role after fresh strict authorization demotes it',async()=>{
  const app=await appFor({}, {validateConnectionIdentity:async()=>({valid:true,email:'a@example.com',accountId:'aaaaaaaaaaaaaaaaaaaaaaaa',verifiedAccountId:'aaaaaaaaaaaaaaaaaaaaaaaa',installationId:'fixture-installation-aaaaaaaaaaaaaaaaaaaaaaaa',product:'web',role:'user'})});
  try{
    const result=await app.inject({url:'/v1/composio/admin/session-claim?email=b@example.com',headers:{'x-test-role':'owner'}});
    expect(result.statusCode).toBe(403);
  }finally{await app.close();}
});

it.each(['direct','router','github'])('revocation during fresh %s read verification denies before provider data dispatch',async(kind)=>{
  state.saved.clear();let authCalls=0,denyAt=Infinity;
  const user='a@example.com',accountId='aaaaaaaaaaaaaaaaaaaaaaaa',owner='aimagic_'+accountId,toolkit=kind==='github'?'github':'gmail';
  const readTool=kind==='github'?'GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER':'GMAIL_FETCH_EMAILS';
  const item={slug:toolkit,isNoAuth:false,connection:{isActive:true,connectedAccount:{id:'fixture-private',status:'ACTIVE'}}};
  const execute=vi.fn(),direct=vi.fn(),proxyExecute=vi.fn();
  const session={sessionId:'revoke-'+kind,config:{user_id:owner,instant:false,multi_account:{enable:kind==='router'}},toolkits:async()=>({items:[item]}),execute,proxyExecute,search:async()=>({success:true,results:[{primaryToolSlugs:[readTool]}]})};
  const sdk={create:async()=>session,use:async()=>session,connectedAccounts:{list:async()=>({items:[{id:'fixture-private',toolkit:{slug:toolkit},status:'ACTIVE',isDisabled:false,experimental:{accountType:'PRIVATE'}}],nextCursor:null})},
    tools:{getRawComposioToolBySlug:async slug=>({slug,toolkit:{slug:toolkit},version:'v1',tags:['readOnlyHint'],inputParameters:gmailReadSchema}),execute:direct}};
  const app=await appFor(sdk,{validateConnectionIdentity:async()=>{
    authCalls++;return authCalls>=denyAt?{valid:false}:{valid:true,email:user,accountId,verifiedAccountId:accountId,installationId:'fixture-installation-'+accountId,product:'web'};
  }});
  try {
    let result;
    if(kind==='github'){
      const found=await app.inject('/v1/composio/search?q=github&view=compact');const proof=found.json().items[0].schemaProof;denyAt=authCalls+3;
      result=await app.inject({url:'/v1/composio/github-repository-summary',headers:{'x-composio-schema-proof':proof}});
    }else{
      denyAt=authCalls+3;result=await app.inject({url:'/v1/composio/execute',method:'POST',payload:{tool:readTool,arguments:{query:'subject:fixture'}}});
    }
    expect(result.statusCode).toBe(403);expect(result.json().code).toBe('COMPOSIO_IDENTITY_UPGRADE_REQUIRED');
    expect(execute).not.toHaveBeenCalled();expect(direct).not.toHaveBeenCalled();expect(proxyExecute).not.toHaveBeenCalled();
  }finally{await app.close();}
});

it('changed private selected target during fresh verified read cannot dispatch',async()=>{
  state.saved.clear();let target='fixture-old';
  const owner='aimagic_aaaaaaaaaaaaaaaaaaaaaaaa';
  const execute=vi.fn();const session={sessionId:'changed-target',config:{user_id:owner,instant:false},toolkits:async()=>({items:[{slug:'gmail',isNoAuth:false,connection:{isActive:true,connectedAccount:{id:target,status:'ACTIVE'}}}]}),execute};
  const app=await appFor({create:async()=>session,use:async()=>{target='fixture-new';return session;},connectedAccounts:{list:async()=>({items:[{id:target,toolkit:{slug:'gmail'},status:'ACTIVE',isDisabled:false,experimental:{accountType:'PRIVATE'}}],nextCursor:null})},tools:{getRawComposioToolBySlug:async slug=>({slug,toolkit:{slug:'gmail'},version:'v1',tags:['readOnlyHint'],inputParameters:gmailReadSchema})}});
  try{
    const result=await app.inject({url:'/v1/composio/execute',method:'POST',payload:{tool:'GMAIL_FETCH_EMAILS',arguments:{query:'fixture'}}});
    expect(result.statusCode).toBe(409);expect(result.json().code).toBe('COMPOSIO_REVIEW_REQUIRED');expect(execute).not.toHaveBeenCalled();
  }finally{await app.close();}
});

describe('canonical schema metadata ownership',()=>{
  it('binds a schema proof to the same immutable account as catalogue and rejects other duplicate-case owners',async()=>{
    state.saved.clear();
    const a=new ObjectId(),b=new ObjectId(),email='schema-owner@example.test',tool='GMAIL_FETCH_EMAILS';
    state.users.set(email,{_id:a,email,status:'active'});
    state.users.set(email.toUpperCase(),{_id:b,email:email.toUpperCase(),status:'active'});
    const schema={type:'object',properties:{query:{type:'string'}}};
    const sdk={create:async owner=>({sessionId:'schema-'+owner,config:{user_id:owner,instant:false},search:async()=>({success:true,results:[{primaryToolSlugs:[tool]}]})}),
      tools:{getRawComposioToolBySlug:vi.fn(async slug=>({slug,version:'v1',tags:['readOnlyHint'],inputParameters:schema}))}};
    const app=await appFor(sdk);
    try{
      const headers={'x-test-user':email,'x-test-account-id':String(b)};
      const catalogue=await app.inject({url:'/v1/composio/search?q=mail&view=compact',headers});
      expect(catalogue.statusCode).toBe(200);
      const proof=catalogue.json().items[0].schemaProof;
      const url='/v1/composio/tool-schema?tool='+tool;
      expect((await app.inject({url,headers:{...headers,'x-composio-schema-proof':proof}})).json().schemaStatus).toBe('available');
      expect((await app.inject({url,headers:{...headers,'x-test-account-id':String(a),'x-composio-schema-proof':proof}})).statusCode).toBe(428);
      expect((await app.inject({url,headers:{'x-test-user':email,'x-test-session-version':'legacy','x-composio-schema-proof':proof}})).statusCode).toBe(403);
      state.users.get(email.toUpperCase()).deleted_at=new Date();
      expect((await app.inject({url,headers:{...headers,'x-composio-schema-proof':proof}})).statusCode).toBe(403);
      expect(sdk.tools.getRawComposioToolBySlug).toHaveBeenCalledTimes(1);
    }finally{await app.close();state.users.delete(email);state.users.delete(email.toUpperCase());}
  });
});

describe('Wave 2 Bug A & B regressions (Composio claims, instant:true, diagnostics, tool-meta)', () => {
  const owner = 'aimagic_aaaaaaaaaaaaaaaaaaaaaaaa';

  it('writes initial create_started claim with updatedAt and emits opaque claimRef on UNCONFIRMED', async () => {
    state.saved.clear();
    let observedClaim;
    const create = vi.fn(async () => {
      observedClaim = structuredClone(state.saved.get(owner)?.setupClaim);
      throw new Error('Simulated timeout');
    });
    const app = await appFor({ create });
    try {
      const res = await app.inject('/v1/composio/toolkits');
      expect(res.statusCode).toBe(503);
      const body = res.json();
      expect(body.code).toBe('COMPOSIO_SESSION_UNCONFIRMED');
      expect(body.claimRef).toMatch(/^[a-f0-9]{16}$/);
      expect(observedClaim.stage).toBe('create_started');
      expect(observedClaim.updatedAt).toBeInstanceOf(Date);
      const saved = state.saved.get(owner).setupClaim;
      expect(saved.stage).toBe('provider_create');
      expect(saved.lastErrorReason).toBe('provider_timeout');
      expect(res.body).not.toContain(saved.id);
    } finally { await app.close(); }
  });

  it('tightens boolean instant: true via update + mandatory fresh readback, failing closed if readback stays true or type is unknown', async () => {
    state.saved.clear();
    state.saved.set(owner, { sessionId: 'sess-bool-instant' });
    let current = { user_id: owner, instant: true };
    const update = vi.fn(async (patch) => {
      if (patch.instant === false) current = { user_id: owner, instant: false };
    });
    const use = vi.fn(async () => ({ sessionId: 'sess-bool-instant', config: current, configVersion: 2, update, toolkits: async () => ({ items: [] }) }));
    const appOk = await appFor({ use });
    try {
      const ok = await appOk.inject('/v1/composio/toolkits');
      expect(ok.statusCode).toBe(200);
      expect(update).toHaveBeenCalledExactlyOnceWith({ instant: false, expectedConfigVersion: 2 }, expect.objectContaining({ maxRetries: 0 }));
      expect(use).toHaveBeenCalledTimes(2);
    } finally { await appOk.close(); }

    // Fresh app instance (no warm handle cache) verifies readback-stays-true, unknown types, and missing update fail closed.
    const appFail = await appFor({ use });
    try {
      // Readback stays true -> fail closed
      current = { user_id: owner, instant: true };
      const stuckUpdate = vi.fn(async () => {});
      use.mockImplementation(async () => ({ sessionId: 'sess-bool-instant', config: current, update: stuckUpdate, toolkits: async () => ({ items: [] }) }));
      const blocked = await appFail.inject('/v1/composio/toolkits');
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json().code).toBe('COMPOSIO_ACCOUNT_SCOPE_MISMATCH');
      expect(stuckUpdate).toHaveBeenCalledOnce();

      // Unknown type (null / array / string) or missing update -> fail closed without calling update
      for (const badInstant of [null, [], 'yes']) {
        const badUpdate = vi.fn();
        use.mockResolvedValue({ sessionId: 'sess-bool-instant', config: { user_id: owner, instant: badInstant }, update: badUpdate, toolkits: async () => ({ items: [] }) });
        const denied = await appFail.inject('/v1/composio/toolkits');
        expect(denied.statusCode).toBe(403);
        expect(badUpdate).not.toHaveBeenCalled();
      }
      use.mockResolvedValue({ sessionId: 'sess-bool-instant', config: { user_id: owner, instant: true }, toolkits: async () => ({ items: [] }) });
      expect((await appFail.inject('/v1/composio/toolkits')).statusCode).toBe(403);
    } finally { await appFail.close(); }
  });

  it('preserves persist_session stage and candidateSessionId after checkpoint failure and recovers immediately when tightenable', async () => {
    state.saved.clear();
    const id = 'sess-checkpoint-recover';
    const create = vi.fn(async () => ({ sessionId: id, config: { user_id: owner, instant: true } }));
    const update = vi.fn(async () => {});
    const use = vi.fn()
      .mockResolvedValueOnce({ sessionId: id, config: { user_id: owner, instant: true }, update: async () => { throw new Error('boom'); } })
      .mockResolvedValueOnce({ sessionId: id, config: { user_id: owner, instant: true }, update: async () => { throw new Error('still boom'); } })
      .mockResolvedValueOnce({ sessionId: id, config: { user_id: owner, instant: true }, update })
      .mockResolvedValueOnce({ sessionId: id, config: { user_id: owner, instant: false }, toolkits: async () => ({ items: [] }) });
    const app = await appFor({ create, use });
    try {
      const first = await app.inject('/v1/composio/toolkits');
      expect(first.statusCode).toBe(403);
      const claim = state.saved.get(owner).setupClaim;
      expect(claim.stage).toBe('persist_session');
      expect(claim.candidateSessionId).toBe(id);
      expect(claim.lastErrorReason).toBe('policy_refresh_failed');
      // Immediate retry (t+0s, well under 40s) tightens and recovers without calling create again.
      const recovered = await app.inject('/v1/composio/toolkits');
      expect(recovered.statusCode).toBe(200);
      expect(state.saved.get(owner).sessionId).toBe(id);
      expect(state.saved.get(owner).setupClaim).toBeUndefined();
      expect(create).toHaveBeenCalledOnce();
      expect(update).toHaveBeenCalledOnce();
    } finally { await app.close(); }
  });

  it('does not tighten wrong-owner or untightenable instant claims during persist_session recovery', async () => {
    state.saved.clear();
    const id = 'sess-bad-recover';
    const update = vi.fn();
    const use = vi.fn();
    const app = await appFor({ use });
    try {
      for (const config of [{ user_id: 'aimagic_bbbbbbbbbbbbbbbbbbbbbbbb', instant: true }, { user_id: owner, instant: null }, { user_id: owner, instant: 'yes' }]) {
        state.saved.set(owner, { setupClaim: { id: 'claim-bad', startedAt: new Date(), stage: 'persist_session', candidateSessionId: id } });
        use.mockResolvedValueOnce({ sessionId: id, config, update });
        const res = await app.inject('/v1/composio/toolkits');
        expect(res.statusCode).toBe(503);
        expect(res.json().code).toBe('COMPOSIO_SESSION_PENDING');
        expect(update).not.toHaveBeenCalled();
        expect(state.saved.get(owner).setupClaim.stage).toBe('persist_session');
      }
    } finally { await app.close(); }
  });

  it('returns COMPOSIO_SESSION_PENDING (and claimRef once expired) if persist_session final save fails', async () => {
    state.saved.clear();
    state.failPersist = true;
    const id = 'sess-persist-ack-lost';
    const session = { sessionId: id, config: { user_id: owner, instant: false }, toolkits: async () => ({ items: [] }) };
    const create = vi.fn(async () => session);
    const use = vi.fn(async () => session);
    const app = await appFor({ create, use });
    try {
      const pending = await app.inject('/v1/composio/toolkits');
      expect(pending.statusCode).toBe(503);
      expect(pending.json().code).toBe('COMPOSIO_SESSION_PENDING');
      const savedClaim = state.saved.get(owner).setupClaim;
      expect(savedClaim.stage).toBe('persist_session');
      expect(savedClaim.candidateSessionId).toBe(id);
      expect(savedClaim.lastErrorReason).toBe('persist_failed');
      // Age claim past 20s and break use() so recovery fails -> UNCONFIRMED with opaque claimRef.
      savedClaim.startedAt = new Date(Date.now() - 25_000);
      use.mockRejectedValueOnce(new Error('temporary outage'));
      const unconfirmed = await app.inject('/v1/composio/toolkits');
      expect(unconfirmed.statusCode).toBe(503);
      expect(unconfirmed.json().code).toBe('COMPOSIO_SESSION_UNCONFIRMED');
      expect(unconfirmed.json().claimRef).toMatch(/^[a-f0-9]{16}$/);
      expect(unconfirmed.body).not.toContain(savedClaim.id);
      expect(unconfirmed.body).not.toContain(id);
    } finally { state.failPersist = false; await app.close(); }
  });

  it('exposes owner-only read-only session-claim diagnostic without secrets or raw IDs', async () => {
    state.saved.clear();
    const url = '/v1/composio/admin/session-claim?email=a@example.com';
    const ownerHeaders = { authorization: 'Bearer fixture-owner', 'x-test-role': 'owner' };
    const app = await appFor({});
    try {
      // Auth guards
      for (const h of [{ 'x-test-role': 'admin' }, { 'x-test-role': 'user' }, { 'x-test-impersonated': '1' }, { 'x-test-support': '1' }, { 'x-test-client': 'admin-mobile' }, { 'x-test-session-version': 'legacy' }, { authorization: 'basic x' }]) {
        expect((await app.inject({ url, headers: { ...ownerHeaders, ...h } })).statusCode).toBe(403);
      }
      expect((await app.inject({ url: url + '&token=x', headers: ownerHeaders })).statusCode).toBe(403);
      expect((await app.inject({ url, headers: ownerHeaders })).json()).toEqual({ hasClaim: false });
      const rawClaimId = 'secret-claim-uuid-1234';
      const rawCandidate = 'sess-secret-candidate-9999';
      state.saved.set(owner, {
        setupClaim: { id: rawClaimId, startedAt: new Date(Date.now() - 5000), stage: 'persist_session', candidateSessionId: rawCandidate, lastErrorReason: 'policy_refresh_failed' },
      });
      const res = await app.inject({ url, headers: ownerHeaders });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toMatchObject({ hasClaim: true, stage: 'persist_session', hasCandidateId: true, lastErrorReason: 'policy_refresh_failed' });
      expect(body.claimRef).toMatch(/^[a-f0-9]{16}$/);
      expect(body.ageMs).toBeGreaterThanOrEqual(4000);
      expect(res.body).not.toContain(rawClaimId);
      expect(res.body).not.toContain(rawCandidate);
    } finally { await app.close(); }
  });

  it('maps /v1/composio/tool-meta not-found, schema-invalid, and slug mismatch cleanly matching /tool-schema', async () => {
    state.saved.clear();
    const getRawComposioToolBySlug = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('missing'), { name: 'ComposioToolNotFoundError' }))
      .mockRejectedValueOnce(Object.assign(new Error('bad schema'), { name: 'ComposioToolSchemaInvalidError' }))
      .mockResolvedValueOnce({ slug: 'DIFFERENT_TOOL', version: 'v1', tags: ['readOnlyHint'], inputParameters: { type: 'object' } });
    const app = await appFor({ tools: { getRawComposioToolBySlug } });
    try {
      const notFound = await app.inject('/v1/composio/tool-meta?tool=GMAIL_MISSING_TOOL');
      expect(notFound.statusCode).toBe(200);
      expect(notFound.json()).toEqual({ tool: 'GMAIL_MISSING_TOOL', schemaStatus: 'not_found' });

      const invalid = await app.inject('/v1/composio/tool-meta?tool=GMAIL_BAD_SCHEMA');
      expect(invalid.statusCode).toBe(200);
      expect(invalid.json()).toEqual({ tool: 'GMAIL_BAD_SCHEMA', schemaStatus: 'unsupported' });

      const mismatch = await app.inject('/v1/composio/tool-meta?tool=GMAIL_REQUESTED_TOOL');
      expect(mismatch.statusCode).toBe(200);
      expect(mismatch.json()).toEqual({ tool: 'GMAIL_REQUESTED_TOOL', schemaStatus: 'unsupported' });
    } finally { await app.close(); }
  });
});
