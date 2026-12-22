import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { EventEmitter } from 'node:events';

const state = vi.hoisted(() => ({ loseFinishAck: false, saved: new Map(), users: new Map([['a@example.com', { _id: { toString: () => 'user-a' } }], ['b@example.com', { _id: { toString: () => 'user-b' } }]]) }));
vi.mock('../../src/db/client.js', () => ({ getDb: async () => ({
  collection: (name) => name === 'users' ? {
    findOne: async ({ email }) => state.users.get(email),
  } : {
    findOne: async ({ _id }) => state.saved.get(_id),
    updateOne: async (filter, { $set, $unset }, { upsert } = {}) => {
      const { _id } = filter;
      const existing = state.saved.get(_id);
      const matches = existing && (!Object.hasOwn(filter, 'sessionId') || (existing.sessionId ?? null) === filter.sessionId)
        && (!filter.setupClaim || !existing.setupClaim)
        && (!filter['setupClaim.id'] || existing.setupClaim?.id === filter['setupClaim.id']);
      if (!matches && !upsert) return { acknowledged: true, matchedCount: 0, upsertedCount: 0 };
      if (!matches && existing) throw Object.assign(new Error('Fixture duplicate'), { code: 11000 });
      const record = { ...existing, ...$set };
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

const { composioRoutes } = await import('../../src/routes/composio.js');

async function appFor(sdk, options = {}) {
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { email: request.headers['x-test-user'] ?? 'a@example.com', impersonated: !!request.headers['x-test-impersonated'] }; });
  await app.register(composioRoutes, { client: sdk, ...options });
  return app;
}

describe('Composio routes', () => {

  it('executes only the fixed, account-scoped GitHub repository GET after its discovery', async () => {
    state.saved.clear();
    const tool = 'GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER';
    const proxyExecute = vi.fn(async () => ({ resultType: 'completed', status: 200,
      data: [{ full_name: 'fixture/notes', private: true, description: 'hidden fixture field' }] }));
    const execute = vi.fn();
    const toolbox = vi.fn(async () => ({ items: [{ slug: 'github', isNoAuth: false,
      connection: { isActive: true, connectedAccount: { id: 'fixture-github', status: 'ACTIVE' } } }] }));
    const session = { sessionId: 'fixed-github', proxyExecute, execute, toolkits: toolbox,
      search: async () => ({ success: true, results: [{ primaryToolSlugs: [tool] }] }) };
    const app = await appFor({ create: async () => session, use: async () => session,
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
      toolbox.mockResolvedValueOnce({ items: [] });
      expect((await app.inject({ url, headers })).statusCode).toBe(409);
      expect(proxyExecute).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('tracks one authorization receipt and observes existing exact status reads without adding broker calls', async () => {
    state.saved.clear();
    const account = 'fixture_account';
    const connectShadow = { requested: vi.fn(), status: vi.fn() };
    const session = { sessionId: 'fixture-connect', authorize: vi.fn(async () => ({
      id: account, status: 'INITIATED', redirectUrl: 'https://fixture.invalid/connect',
    })), toolkits: vi.fn(async () => ({ items: [{ slug: 'notion', isNoAuth: false,
      connection: { isActive: true, connectedAccount: { id: account, status: 'ACTIVE' } },
    }] })) };
    const sdk = { create: async () => session, use: async () => session };
    const app = await appFor(sdk, { connectShadow });
    try {
      const post = { method: 'POST', url: '/v1/composio/connect', payload: { toolkit: 'notion' } };
      const start = await app.inject(post);
      expect(start.json()).toMatchObject({ id: account, status: 'INITIATED' });
      expect(session.authorize).toHaveBeenCalledExactlyOnceWith('notion');
      expect(session.toolkits).not.toHaveBeenCalled();
      const status = await app.inject('/v1/composio/toolkit-status?toolkit=notion');
      expect(status.json()).toEqual({ toolkit: 'notion', connectionState: 'connected' });
      expect(session.toolkits).toHaveBeenCalledTimes(1);
      expect(connectShadow.requested).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        toolkit: 'notion', verdict: 'issued', receipt: expect.objectContaining({ id: account }),
      }));
      expect(connectShadow.status).toHaveBeenCalledExactlyOnceWith({ owner: 'aimagic_user-a', toolkit: 'notion', accountId: account, state: 'connected' });
      session.authorize.mockRejectedValueOnce(Object.assign(new Error('fixture provider denial'), { status: 429 }));
      expect((await app.inject(post)).statusCode).toBe(429);
      expect(connectShadow.requested).toHaveBeenLastCalledWith(expect.objectContaining({ verdict: 'rejected' }));
    } finally { await app.close(); }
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
    const app = await appFor({ create: async () => session, use: async () => session,
      tools: { getRawComposioToolBySlug: meta } }, { reliabilityShadow });
    const url = '/v1/composio/tool-schema?tool=' + tool;
    try {
      expect((await app.inject(url)).statusCode).toBe(428);
      expect(reliabilityShadow.observe).not.toHaveBeenCalled();
      const search = await app.inject('/v1/composio/search?q=label&view=compact');
      const headers = { 'x-composio-schema-proof': search.json().items[0].schemaProof };
      const status = async () => app.inject({ url, headers });
      expect((await status()).json().schemaStatus).toBe('available');
      expect((await status()).statusCode).toBe(502);
      expect((await status()).json().schemaStatus).toBe('unsupported');
      expect((await status()).statusCode).toBe(502);
      expect(reliabilityShadow.observe.mock.calls).toEqual([['GMAIL', 'observed'], ['GMAIL', 'timeout'], ['GMAIL', 'validation']]);
    } finally { await app.close(); }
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
    const app = await appFor({ create, use, tools: { getRawComposioToolBySlug: metadata } });
    try {
      const url = `/v1/composio/tool-schema?tool=${tool}`;
      expect((await app.inject({ url, headers: { 'x-test-user': 'absent@example.com' } })).statusCode).toBe(401);
      expect(metadata).not.toHaveBeenCalled();
      expect((await app.inject(url)).statusCode).toBe(428);
      const search = await app.inject('/v1/composio/search?q=read%20notes&view=compact');
      const proof = search.json().items[0].schemaProof;
      expect(proof).toMatch(/^\d+\.[a-f0-9]{64}$/);
      expect(proof).not.toContain('user-a');
      const headers = { 'x-composio-schema-proof': proof };
      expect((await app.inject({ url, headers: { ...headers, 'x-test-user': 'b@example.com' } })).statusCode).toBe(428);
      expect((await app.inject({ url: '/v1/composio/tool-schema?tool=NOTION_LIST_PAGES', headers })).statusCode).toBe(428);
      expect(metadata).not.toHaveBeenCalled();
      const exact = await app.inject({ url, headers });
      expect(exact.statusCode).toBe(200);
      expect(exact.json()).toEqual({ tool, schemaStatus: 'available',
        inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string', minLength: 1 } } } });
      expect(metadata.mock.calls[0]).toEqual([tool, undefined, { signal: expect.any(AbortSignal), maxRetries: 0 }]);
      expect((await app.inject({ url, headers })).json()).toEqual({ tool, schemaStatus: 'too_large' });
      expect((await app.inject({ url, headers })).json()).toEqual({ tool, schemaStatus: 'unsupported' });
      const expired = vi.spyOn(Date, 'now').mockReturnValue(Number(proof.split('.')[0]) + 1);
      try { expect((await app.inject({ url, headers })).statusCode).toBe(428); }
      finally { expired.mockRestore(); }
      expect(metadata).toHaveBeenCalledTimes(3);
      // Only the original search creates a session. No metadata read creates or attaches to one.
      expect(create).toHaveBeenCalledExactlyOnceWith('aimagic_user-a', undefined, expect.objectContaining({ maxRetries: 0 }));
      expect(use).not.toHaveBeenCalled();
    } finally { await app.close(); }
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
    const session = {sessionId:'abort-fixture-session', [kind]:provider};
    const get = vi.fn(), post = vi.fn();
    await composioRoutes({ addHook:vi.fn(), get, post }, { client:{create:vi.fn(async()=>session)} });
    const calls=kind==='search'?get.mock.calls:post.mock.calls;
    const handler=calls.find(([path])=>path===`/v1/composio/${kind}`)[1];
    const raw=Object.assign(new EventEmitter(), {writableFinished:false,destroyed:false});
    const pending=handler({user:{email:'a@example.com'},query:{q:'Find notes'},
      body:{tool:'NOTION_FETCH_PAGE',arguments:{}},log:{error:vi.fn()}},{raw,code:vi.fn()});
    await started;
    raw.destroyed=true;
    raw.emit('close');
    await expect(pending).resolves.toBeUndefined();
    expect(observed.signal.aborted).toBe(true);
    expect(observed.maxRetries).toBe(0);
    expect(provider).toHaveBeenCalledOnce();
  });

  it('is protected by the server bearer authentication hook', async () => {
    const { buildServer } = await import('../../src/server.js');
    const app = buildServer({ gateway: {} });
    try {
      const response = await app.inject({ url: '/v1/composio/toolkits' });
      expect(response.statusCode).toBe(401);
    } finally { await app.close(); }
  });

  it('adds precise marketplace connection states without changing the legacy Boolean', async () => {
    state.saved.clear();
    const account = (status) => ({ id: 'fixture-connection', status });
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
        ['contradictory', true, 'unknown'],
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
      expect(toolkits).toHaveBeenLastCalledWith({ limit: 50, cursor });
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
      expect(sdk.create).toHaveBeenCalledExactlyOnceWith('aimagic_user-b', undefined, expect.objectContaining({ maxRetries: 0 }));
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
      expect((await post({}, 'disconnect', { toolkit: 'github' })).statusCode).toBe(409);
      expect((await post({ 'x-test-user': 'b@example.com' })).statusCode).toBe(409);
      item = { ...item, connection: { isActive: true, connectedAccount: { id: 'account-replacement', status: 'ACTIVE' } } };
      expect((await post()).json().code).toBe('COMPOSIO_REVIEW_REQUIRED');
      item = undefined;
      expect((await post()).statusCode).toBe(409);
      item = { slug: 'github', isNoAuth: false, connection: { isActive: false } };
      expect((await post()).json()).toEqual({ outcome: 'already-disconnected' });
      expect(remove).not.toHaveBeenCalled();
      item = { slug: 'github', isNoAuth: false, connection: { isActive: true, connectedAccount: { id: 'account-old', status: 'ACTIVE' } } };
      expect((await post()).json()).toEqual({ outcome: 'removed-confirmed-connection' });
      expect(remove).toHaveBeenCalledExactlyOnceWith('account-old');
    } finally { await app.close(); }
  });

  it.each([false, true])('lets only one replica start a session (stale session: %s)', async stale => {
    state.saved.clear();
    if (stale) state.saved.set('aimagic_user-a', { sessionId: 'old-session' });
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
      expect(state.saved.get('aimagic_user-a')).toMatchObject({ sessionId: 'session-shared' });
      expect(state.saved.get('aimagic_user-a').setupClaim).toBeUndefined();
      expect((await second.inject(route)).statusCode).toBe(200);
      expect(create).toHaveBeenCalledOnce();
      expect(use).toHaveBeenLastCalledWith('session-shared');
    } finally { release?.(session); await answer?.catch(() => {}); await Promise.all([first.close(), second.close()]); }
  });

  it('does not create a replacement after ambiguous vendor acknowledgement', async () => {
    state.saved.clear();
    const create = vi.fn(async () => { throw new Error('Fixture transport closed'); });
    const first = await appFor({ create });
    const second = await appFor({ create });
    try {
      expect((await first.inject('/v1/composio/toolkits')).json().code).toBe('COMPOSIO_SESSION_UNCONFIRMED');
      state.saved.get('aimagic_user-a').setupClaim.startedAt = new Date(0);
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
      expect(use).toHaveBeenCalledExactlyOnceWith('session-saved');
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

  it('uses verified account ID, reuses session, and keeps accounts isolated', async () => {
    state.saved.clear();
    const session = { sessionId: 'session-a', toolkits: vi.fn(async () => ({ items: [{ slug: 'gmail', name: 'Gmail', connection: { isActive: true, connectedAccount: { id: 'account-a' } } }], cursor: null, totalPages: 1 })), search: vi.fn(async () => ({ results: ['GMAIL_FETCH_EMAILS'] })), authorize: vi.fn(async () => ({ id: 'link-1', redirectUrl: 'https://connect.composio.dev/link/1', status: 'INITIATED' })), execute: vi.fn(async () => ({ resultType: 'completed', data: 'ok' })) };
    const sdk = { create: vi.fn(async (id) => ({ ...session, sessionId: `session-${id}` })), use: vi.fn(async () => session), connectedAccounts: { delete: vi.fn(async () => ({})) }, tools: { getRawComposioToolBySlug: vi.fn(async () => ({ version: 'v1', tags: ['readOnlyHint'] })) } };
    const app = await appFor(sdk);
    try {
      const first = await app.inject({ url: '/v1/composio/toolkits' });
      expect(first.statusCode).toBe(200);
      expect(first.json().items[0].connected).toBe(true);
      expect(sdk.create).toHaveBeenCalledWith('aimagic_user-a', undefined, expect.objectContaining({ maxRetries: 0 }));
      const second = await app.inject({ url: '/v1/composio/toolkits' });
      expect(second.statusCode).toBe(200);
      expect(sdk.use).not.toHaveBeenCalled();
      expect(sdk.create).toHaveBeenCalledTimes(1);
      await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-user': 'b@example.com' } });
      expect(sdk.create).toHaveBeenCalledWith('aimagic_user-b', undefined, expect.objectContaining({ maxRetries: 0 }));
      const search = await app.inject({ url: '/v1/composio/search?q=fetch%20mail' });
      expect(search.statusCode).toBe(200);
      expect(session.search).toHaveBeenCalledWith({ query: 'fetch mail' }, expect.objectContaining({ signal: expect.any(AbortSignal), maxRetries:0 }));
      const connect = await app.inject({ method: 'POST', url: '/v1/composio/connect', payload: { toolkit: 'gmail' } });
      expect(connect.json().redirectUrl).toMatch(/^https:\/\//);
      const impersonated = await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-impersonated': '1' } });
      expect(impersonated.statusCode).toBe(403);
      const action = await app.inject({ method: 'POST', url: '/v1/composio/execute', payload: { tool: 'GMAIL_FETCH_EMAILS', arguments: { limit: 2 } } });
      expect(action.statusCode).toBe(200);
      expect(session.execute).toHaveBeenCalledWith('GMAIL_FETCH_EMAILS', { limit: 2 }, undefined, expect.objectContaining({ signal: expect.any(AbortSignal), maxRetries:0 }));
      expect(action.json()).toMatchObject({ resultType:'completed', reviewedExecution:null });
      const metadata = await app.inject({ url: '/v1/composio/tool-meta?tool=GMAIL_FETCH_EMAILS' });
      expect(metadata.json()).toMatchObject({ version: 'v1', readOnly: true });
      sdk.tools.getRawComposioToolBySlug.mockResolvedValueOnce({ version: 'v1', tags: ['readOnlyHint', 'updateHint'] });
      const unsafeMetadata = await app.inject({ url: '/v1/composio/tool-meta?tool=GMAIL_SEND_EMAIL' });
      expect(unsafeMetadata.json()).toMatchObject({ readOnly: false });
      sdk.tools.getRawComposioToolBySlug.mockResolvedValueOnce({ version: 'v1', tags: ['readOnlyHint'] });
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
      expect(disconnected.statusCode).toBe(409);
      expect(sdk.connectedAccounts.delete).not.toHaveBeenCalled();
      const unrelated = await app.inject({ method: 'POST', url: '/v1/composio/disconnect', payload: { toolkit: 'slack' } });
      expect(unrelated.statusCode).toBe(409);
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
