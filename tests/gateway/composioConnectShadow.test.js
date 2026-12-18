import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { createComposioConnectShadow } from '../../src/gateway/composioConnectShadow.js';
import { evaluateOpsShadow } from '../../src/gateway/opsShadowPlaybook.js';
import { modelRecommendationRoutes } from '../../src/routes/modelRecommendation.js';

const W = 900_000;
const TRACK = 300_000;
function window(shadow, marker, completed, settled = 40) {
  for (let i = 0; i < 40; i++) {
    const owner = 'fixture_owner_' + i;
    const accountId = 'fixture_account_' + marker + '_' + i;
    shadow.requested({ owner, toolkit: 'gmail', verdict: 'issued',
      receipt: { id: accountId, status: 'INITIATED', redirectUrl: 'https://fixture.invalid' } });
    shadow.status({ owner: 'some_other_owner', toolkit: 'gmail', accountId, state: 'connected' });
    shadow.status({ owner, toolkit: 'gmail', accountId: 'wrong_account', state: 'connected' });
    shadow.status({ owner, toolkit: 'gmail', accountId, state: 'unknown' });
    if (i < settled) {
      shadow.status({ owner, toolkit: 'gmail', accountId, state: i < completed ? 'connected' : 'disconnected' });
      shadow.status({ owner, toolkit: 'gmail', accountId, state: 'connected' });
    }
  }
}

it('does not infer failed connections from abandoned links or pre-existing accounts', () => {
  let clock = 2000;
  const s = createComposioConnectShadow({ now: () => clock });
  window(s, 'prior', 40);
  clock = W + 2000;
  window(s, 'new', 10, 20);
  clock = 2 * W + TRACK + 1000;
  expect(s.snapshot()).toBeNull();
  clock += 5 * W;
  expect(s.snapshot()).toBeNull();
});

it('only compares mature known starts and exact connection completions in the owner route', async () => {
  let clock = 2000;
  const s = createComposioConnectShadow({ now: () => clock });
  window(s, 'prior', 40);
  clock = W + 2000;
  window(s, 'new', 23);
  clock = 2 * W;
  expect(s.snapshot()).toBeNull(); // new window is not mature
  clock += TRACK + 1000;
  expect(s.snapshot()).toMatchObject({ id: 24, samples: 40, stats: { completionRate: 23 / 40, baselineCompletionRate: 1 } });
  const review = vi.fn(async data => evaluateOpsShadow(data, { now: () => clock }));
  const app = Fastify();
  app.addHook('onRequest', async req => { req.user = { role: req.headers.role }; });
  app.register(modelRecommendationRoutes, { composioConnect: s, shadowEnabled: true, review });
  const url = '/v1/models/gateway-routing/shadow/composio-connect';
  try {
    const denied = await app.inject({ url, headers: { role: 'admin' } });
    expect(denied.statusCode).toBe(403);
    const report = await app.inject({ url, headers: { role: 'owner' } });
    expect(report.json()).toMatchObject({ id: 24, baseline: 'test_post_connect_status', mode: 'shadow_only' });
    expect(report.body).not.toMatch(/fixture_owner|fixture_account|fixture\.invalid/);
  } finally { await app.close(); }
});
