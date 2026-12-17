import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { EventEmitter } from 'node:events';

const state = vi.hoisted(() => ({ saved: new Map(), users: new Map([['a@example.com', { _id: { toString: () => 'user-a' } }], ['b@example.com', { _id: { toString: () => 'user-b' } }]]) }));
vi.mock('../../src/db/client.js', () => ({ getDb: async () => ({
  collection: (name) => name === 'users' ? {
    findOne: async ({ email }) => state.users.get(email),
  } : {
    findOne: async ({ _id }) => state.saved.get(_id),
    updateOne: async ({ _id }, { $set }) => state.saved.set(_id, $set),
  },
}) }));

const accountRead = vi.fn();

const { composioRoutes } = await import('../../src/routes/composio.js');

async function appFor(sdk) {
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    const email = request.headers['x-test-user'] ?? 'a@example.com';
    accountRead(email);
    request.user = { email, impersonated: !!request.headers['x-test-impersonated'] };
  });
  await app.register(composioRoutes, { client: sdk });
  return app;
}

describe('Composio routes', () => {
  beforeEach(() => {
    state.saved.clear();
    accountRead.mockClear();
  });

  const callSearch = (app, email = 'a@example.com') => app.inject({
    url: '/v1/composio/search?q=mail', headers: { 'x-test-user': email },
  }).then(response => response);

  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }

  it('shares a cold setup across concurrent requests even beyond the handle TTL, but isolates accounts', async () => {
    const a = deferred();
    const session = id => ({ id, search: vi.fn(async () => ({ id })) });
    const sdk = {
      create: vi.fn(id => id === 'aimagic_user-a' ? a.promise : Promise.resolve(session('session-b'))),
      use: vi.fn(),
    };
    const app = await appFor(sdk);
    const clock = vi.spyOn(Date, 'now');
    try {
      const now = Date.now();
      clock.mockReturnValue(now);
      const first = callSearch(app);
      await vi.waitFor(() => expect(sdk.create).toHaveBeenCalledOnce());
      clock.mockReturnValue(now + 31_000);
      const second = callSearch(app);
      const third = callSearch(app);
      const other = await callSearch(app, 'b@example.com');
      expect(other.json()).toEqual({ id: 'session-b' });
      await vi.waitFor(() => expect(accountRead).toHaveBeenCalledTimes(4));
      expect(sdk.create.mock.calls).toEqual([['aimagic_user-a'], ['aimagic_user-b']]);
      const sessionA = session('session-a');
      a.resolve(sessionA);
      for (const response of await Promise.all([first, second, third])) expect(response.json()).toEqual({ id: 'session-a' });
      expect(sessionA.search).toHaveBeenCalledTimes(3);
      expect(sdk.use).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); a.resolve(session('cleanup')); await app.close(); }
  });

  it('shares stale-session recovery and never caches a rejected setup', async () => {
    const a = deferred();
    const replacement = { id: 'replacement', search: vi.fn(async () => ({ ok: true })) };
    state.saved.set('aimagic_user-a', { sessionId: 'stale' });
    const sdk = {
      use: vi.fn(async () => { throw Object.assign(new Error('Not found'), { status: 404 }); }),
      create: vi.fn().mockReturnValueOnce(a.promise).mockResolvedValueOnce(replacement),
    };
    const app = await appFor(sdk);
    try {
      const calls = [callSearch(app), callSearch(app), callSearch(app)];
      await vi.waitFor(() => expect(accountRead).toHaveBeenCalledTimes(3));
      expect(sdk.use).toHaveBeenCalledExactlyOnceWith('stale');
      expect(sdk.create).toHaveBeenCalledExactlyOnceWith('aimagic_user-a');
      a.reject(new Error('synthetic outage'));
      for (const response of await Promise.all(calls)) expect(response.statusCode).toBe(502);
      expect((await callSearch(app)).json()).toEqual({ ok: true });
      expect(state.saved.get('aimagic_user-a').sessionId).toBe('replacement');
      expect(sdk.create).toHaveBeenCalledTimes(2);
    } finally { a.resolve(replacement); await app.close(); }
  });

  it.each([{ status: 404 }, { statusCode: '404' }, { response: { status: 404 } }])(
    'rebuilds a stale saved handle once for %j', async shape => {
      state.saved.set('aimagic_user-a', { sessionId: 'stale-a' });
      state.saved.set('aimagic_user-b', { sessionId: 'unchanged-b' });
      const search = vi.fn(async () => ({ ok: true }));
      const sdk = {
        use: vi.fn(async () => { throw Object.assign(new Error('Synthetic stale session'), shape); }),
        create: vi.fn(async () => ({ id: 'replacement-a', search })),
      };
      const app = await appFor(sdk);
      try {
        expect((await callSearch(app)).json()).toEqual({ ok: true });
        expect(sdk.use).toHaveBeenCalledExactlyOnceWith('stale-a');
        expect(sdk.create).toHaveBeenCalledExactlyOnceWith('aimagic_user-a');
        expect(state.saved.get('aimagic_user-a').sessionId).toBe('replacement-a');
        expect(state.saved.get('aimagic_user-b').sessionId).toBe('unchanged-b');
        expect(search).toHaveBeenCalledOnce();
      } finally { await app.close(); }
    },
  );

  it.each([
    [{ response: { status: 429 } }, 429, 'COMPOSIO_LIMIT'],
    [{ response: { status: 500 } }, 502, 'COMPOSIO_ERROR'],
    [{ status: 403, response: { status: 404 } }, 502, 'COMPOSIO_ERROR'],
    [{}, 502, 'COMPOSIO_ERROR'],
  ])('maps setup failure %j without rebuilding', async (shape, statusCode, code) => {
    state.saved.set('aimagic_user-a', { sessionId: 'saved' });
    const sdk = {
      use: vi.fn(async () => { throw Object.assign(new Error('Synthetic setup failure'), shape); }),
      create: vi.fn(),
    };
    const app = await appFor(sdk);
    try {
      const response = await callSearch(app);
      expect(response.statusCode).toBe(statusCode);
      expect(response.json().code).toBe(code);
      expect(sdk.use).toHaveBeenCalledExactlyOnceWith('saved');
      expect(sdk.create).not.toHaveBeenCalled();
      expect(state.saved.get('aimagic_user-a').sessionId).toBe('saved');
    } finally { await app.close(); }
  });

  it('does not rebuild or replay a tool action after it returns a nested 404', async () => {
    state.saved.set('aimagic_user-a', { sessionId: 'saved' });
    const execute = vi.fn(async () => { throw Object.assign(new Error('Tool result unavailable'), { response: { status: 404 } }); });
    const sdk = { use: vi.fn(async () => ({ id: 'saved', execute })), create: vi.fn() };
    const app = await appFor(sdk);
    try {
      const response = await app.inject({ method: 'POST', url: '/v1/composio/execute',
        payload: { tool: 'GMAIL_FETCH_EMAILS', arguments: {} } });
      expect(response.statusCode).toBe(502);
      expect(response.json().code).toBe('COMPOSIO_ERROR');
      expect(execute).toHaveBeenCalledOnce();
      expect(sdk.use).toHaveBeenCalledOnce();
      expect(sdk.create).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('does not invalidate a replacement handle when an older connection request completes', async () => {
    const connecting = deferred();
    const old = { id: 'old', authorize: vi.fn(() => connecting.promise) };
    const replacement = { id: 'new', search: vi.fn(async () => ({ ok: true })) };
    state.saved.set('aimagic_user-a', { sessionId: 'old' });
    const sdk = { use: vi.fn(async id => id === 'old' ? old : replacement) };
    const app = await appFor(sdk);
    try {
      const connect = app.inject({ method: 'POST', url: '/v1/composio/connect', payload: { toolkit: 'gmail' } }).then(r => r);
      await vi.waitFor(() => expect(old.authorize).toHaveBeenCalledOnce());
      state.saved.set('aimagic_user-a', { sessionId: 'new' });
      expect((await callSearch(app)).statusCode).toBe(200);
      connecting.resolve({ id: 'synthetic-link' });
      expect((await connect).statusCode).toBe(200);
      expect((await callSearch(app)).statusCode).toBe(200);
      expect(sdk.use.mock.calls).toEqual([['old'], ['new']]);
    } finally { connecting.resolve({ id: 'cleanup' }); await app.close(); }
  });


  it('CA20 returns compact opt-in action names and counts while leaving the older search contract unchanged', async () => {
    state.saved.clear();
    const names = Array.from({ length: 16 }, (_, i) => `NOTION_ACTION_${i}`);
    const raw = { success: true, results: [{ primaryToolSlugs: [...names, "COMPOSIO_GET_TOOL_SCHEMAS"], relatedToolSlugs: [names[0]], executionGuidance: 'Synthetic provider prose' }],
      toolSchemas: { [names[0]]: { toolSlug: names[0], inputSchema: { type: 'object' }, description: 'Synthetic provider details' } },
      toolkitConnectionStatuses: [{ currentUserInfo: { sample: 'Synthetic connected account data' } }] };
    const session = { id: 'fixture-search', search: vi.fn(async () => raw) };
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
    const session = { id: 'fixture-schema', search: vi.fn(async () => ({ success: true, results: [{ primaryToolSlugs: [tool] }] })) };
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
      expect(create).toHaveBeenCalledExactlyOnceWith('aimagic_user-a');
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
    const session = {id:'abort-fixture-session', [kind]:provider};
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

  it('shares session setup only, refreshes after expiry and respects session replacement', async () => {
    state.saved.clear();
    state.saved.set('aimagic_user-a', { sessionId: 'old' });
    const search = vi.fn(async () => ({ results: [] }));
    const sdk = { use: vi.fn(async id => ({ id, search })) };
    const app = await appFor(sdk);
    const call = () => app.inject({ url: '/v1/composio/search?q=mail' });
    const clock = vi.spyOn(Date, 'now');
    try {
      const now = Date.now();
      clock.mockReturnValue(now);
      await Promise.all([call(), call(), call()]);
      expect(sdk.use).toHaveBeenCalledTimes(1);
      expect(search).toHaveBeenCalledTimes(3);
      clock.mockReturnValue(now + 31_000);
      await call();
      expect(sdk.use).toHaveBeenCalledTimes(2);
      state.saved.set('aimagic_user-a', { sessionId: 'new' });
      await call();
      expect(sdk.use).toHaveBeenLastCalledWith('new');
      search.mockRejectedValueOnce(new Error('offline'));
      expect((await call()).statusCode).toBe(502);
      expect(search).toHaveBeenCalledTimes(6);
      await call();
      expect(sdk.use).toHaveBeenCalledTimes(4);
    } finally { clock.mockRestore(); await app.close(); }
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
    const session = { id: 'fixture-session', toolkits: vi.fn(async () => ({ items, cursor: 'keep-cursor', totalPages: 2 })) };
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

  it('CA06 verifies a generic exact toolkit after paging the SDK exact filter, without fuzzy search', async () => {
    state.saved.clear();
    const other = { slug: 'slack-preview', isNoAuth: false, connection: { isActive: false } };
    const wanted = { slug: 'slack', isNoAuth: false, connection: { isActive: true, connectedAccount: { id: 'fixture-id', status: 'ACTIVE' } } };
    const toolkits = vi.fn().mockResolvedValueOnce({ items: [other], cursor: 'second', totalPages: 2 })
      .mockResolvedValueOnce({ items: [wanted], cursor: null, totalPages: 2 });
    const sdk = { create: vi.fn(async () => ({ id: 'fixture-session', toolkits })) };
    const app = await appFor(sdk);
    try {
      const response = await app.inject({ url: '/v1/composio/toolkit-status?toolkit=slack', headers: { 'x-test-user': 'b@example.com' } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ toolkit: 'slack', connectionState: 'connected' });
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(sdk.create).toHaveBeenCalledExactlyOnceWith('aimagic_user-b');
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
    const session = { id: 'fixture-session', toolkits };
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
    const app = await appFor({ create: async () => ({ id: 'fixture-session', toolkits }) });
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
    const session = { id: 'fixture-session', toolkits };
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

  it('uses verified account ID, reuses session, and keeps accounts isolated', async () => {
    state.saved.clear();
    const session = { id: 'session-a', toolkits: vi.fn(async () => ({ items: [{ slug: 'gmail', name: 'Gmail', connection: { isActive: true, connectedAccount: { id: 'account-a' } } }], cursor: null, totalPages: 1 })), search: vi.fn(async () => ({ results: ['GMAIL_FETCH_EMAILS'] })), authorize: vi.fn(async () => ({ id: 'link-1', redirectUrl: 'https://connect.composio.dev/link/1', status: 'INITIATED' })), execute: vi.fn(async () => ({ resultType: 'completed', data: 'ok' })) };
    const sdk = { create: vi.fn(async (id) => ({ ...session, id: `session-${id}` })), use: vi.fn(async () => session), connectedAccounts: { delete: vi.fn(async () => ({})) }, tools: { getRawComposioToolBySlug: vi.fn(async () => ({ version: 'v1', tags: ['readOnlyHint'] })) } };
    const app = await appFor(sdk);
    try {
      const first = await app.inject({ url: '/v1/composio/toolkits' });
      expect(first.statusCode).toBe(200);
      expect(first.json().items[0].connected).toBe(true);
      expect(sdk.create).toHaveBeenCalledWith('aimagic_user-a');
      const second = await app.inject({ url: '/v1/composio/toolkits' });
      expect(second.statusCode).toBe(200);
      expect(sdk.use).not.toHaveBeenCalled();
      expect(sdk.create).toHaveBeenCalledTimes(1);
      await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-user': 'b@example.com' } });
      expect(sdk.create).toHaveBeenCalledWith('aimagic_user-b');
      const search = await app.inject({ url: '/v1/composio/search?q=fetch%20mail' });
      expect(search.statusCode).toBe(200);
      expect(session.search).toHaveBeenCalledWith({ query: 'fetch mail' }, expect.objectContaining({ signal: expect.any(AbortSignal), maxRetries:0 }));
      const connect = await app.inject({ method: 'POST', url: '/v1/composio/connect', payload: { toolkit: 'gmail' } });
      expect(connect.json().redirectUrl).toMatch(/^https:\/\//);
      const impersonated = await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-impersonated': '1' } });
      expect(impersonated.statusCode).toBe(403);
      const action = await app.inject({ method: 'POST', url: '/v1/composio/execute', payload: { tool: 'GMAIL_FETCH_EMAILS', arguments: { limit: 2 } } });
      expect(action.statusCode).toBe(200);
      expect(sdk.use).toHaveBeenCalledWith('session-aimagic_user-a');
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
      session.execute.mockRejectedValueOnce(Object.assign(new Error('limit exceeded'), { status: 429 }));
      const capped = await app.inject({ method: 'POST', url: '/v1/composio/execute', payload: { tool: 'GMAIL_FETCH_EMAILS', arguments: {} } });
      expect(capped.statusCode).toBe(429);
      expect(capped.json().code).toBe('COMPOSIO_LIMIT');
    } finally { await app.close(); }
  });
});
