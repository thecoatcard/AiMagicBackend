import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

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
    [{ status: 401 }, 502, 'COMPOSIO_AUTH'],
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

  it('overlaps session retrieval and fresh metadata, but waits for both before execution', async () => {
    state.saved.clear();
    state.saved.set('aimagic_user-a', { sessionId: 'test' });
    let ready, checked;
    const execute = vi.fn(async () => ({ resultType: 'completed' }));
    const sdk = {
      use: vi.fn(() => new Promise(resolve => { ready = resolve; })),
      tools: { getRawComposioToolBySlug: vi.fn(() => new Promise(resolve => { checked = resolve; })) },
    };
    const app = await appFor(sdk);
    try {
      const action = app.inject({ method: 'POST', url: '/v1/composio/execute',
        payload: { tool: 'GMAIL_FETCH_EMAILS', arguments: {}, trustedVersion: 'v1' } }).then(r => r);
      await vi.waitFor(() => expect(checked && ready).toBeTypeOf('function'));
      ready({ id: 'test', execute });
      await new Promise(resolve => setImmediate(resolve));
      expect(execute).not.toHaveBeenCalled();
      checked({ version: 'v1', tags: ['readOnlyHint'] });
      expect((await action).statusCode).toBe(200);
      expect(execute).toHaveBeenCalledTimes(1);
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
      expect(session.search).toHaveBeenCalledWith({ query: 'fetch mail' });
      const connect = await app.inject({ method: 'POST', url: '/v1/composio/connect', payload: { toolkit: 'gmail' } });
      expect(connect.json().redirectUrl).toMatch(/^https:\/\//);
      const impersonated = await app.inject({ url: '/v1/composio/toolkits', headers: { 'x-test-impersonated': '1' } });
      expect(impersonated.statusCode).toBe(403);
      const action = await app.inject({ method: 'POST', url: '/v1/composio/execute', payload: { tool: 'GMAIL_FETCH_EMAILS', arguments: { limit: 2 } } });
      expect(action.statusCode).toBe(200);
      expect(sdk.use).toHaveBeenCalledWith('session-aimagic_user-a');
      expect(session.execute).toHaveBeenCalledWith('GMAIL_FETCH_EMAILS', { limit: 2 });
      const metadata = await app.inject({ url: '/v1/composio/tool-meta?tool=GMAIL_FETCH_EMAILS' });
      expect(metadata.json()).toMatchObject({ version: 'v1', readOnly: true });
      sdk.tools.getRawComposioToolBySlug.mockResolvedValueOnce({ version: 'v1', tags: ['readOnlyHint', 'updateHint'] });
      const unsafeMetadata = await app.inject({ url: '/v1/composio/tool-meta?tool=GMAIL_SEND_EMAIL' });
      expect(unsafeMetadata.json()).toMatchObject({ readOnly: false });
      sdk.tools.getRawComposioToolBySlug.mockResolvedValueOnce({ version: 'v1', tags: ['readOnlyHint'] });
      const misleadingMetadata = await app.inject({ url: '/v1/composio/tool-meta?tool=GITHUB_DELETE_REPO' });
      expect(misleadingMetadata.json()).toMatchObject({ readOnly: false });
      const trusted = await app.inject({ method: 'POST', url: '/v1/composio/execute', payload: { tool: 'GMAIL_FETCH_EMAILS', arguments: {}, trustedVersion: 'v1' } });
      expect(trusted.statusCode).toBe(200);
      sdk.tools.getRawComposioToolBySlug.mockResolvedValueOnce({ version: 'v2', tags: ['updateHint'] });
      const changed = await app.inject({ method: 'POST', url: '/v1/composio/execute', payload: { tool: 'GMAIL_FETCH_EMAILS', arguments: {}, trustedVersion: 'v1' } });
      expect(changed.statusCode).toBe(409);
      const meta = await app.inject({ method: 'POST', url: '/v1/composio/execute', payload: { tool: 'COMPOSIO_MULTI_EXECUTE_TOOL', arguments: {} } });
      expect(meta.statusCode).toBe(400);
      const disconnected = await app.inject({ method: 'POST', url: '/v1/composio/disconnect', payload: { toolkit: 'gmail' } });
      expect(disconnected.statusCode).toBe(200);
      expect(sdk.connectedAccounts.delete).toHaveBeenCalledWith('account-a');
      const unrelated = await app.inject({ method: 'POST', url: '/v1/composio/disconnect', payload: { toolkit: 'slack' } });
      expect(unrelated.statusCode).toBe(404);
      session.execute.mockRejectedValueOnce(Object.assign(new Error('limit exceeded'), { status: 429 }));
      const capped = await app.inject({ method: 'POST', url: '/v1/composio/execute', payload: { tool: 'GMAIL_FETCH_EMAILS', arguments: {} } });
      expect(capped.statusCode).toBe(429);
      expect(capped.json().code).toBe('COMPOSIO_LIMIT');
    } finally { await app.close(); }
  });
});
