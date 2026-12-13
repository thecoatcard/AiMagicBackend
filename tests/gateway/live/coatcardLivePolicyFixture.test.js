import { describe, expect, it, vi } from 'vitest';
import { createGatewayLiveWiring } from '../../../src/gateway/gatewayLiveWiring.js';
import { authorizeGatewayCapability } from '../../../src/gateway/capabilityPolicy.js';
import { coatcardLivePolicyFixture } from '../../../src/gateway/liveProfiles.js';

const user = { sessionVersion: 'v2', email: 'pilot@example.test', installationId: 'installation-test', product: 'coatcard' };
const input = { operation: 'coatcard_live', model: 'live_voice', tools: [] };
const enrolled = () => true;

describe('review-only Coatcard Live policy', () => {
  it('never ships the fixture through default production wiring', () => {
    const { profiles } = createGatewayLiveWiring();
    expect(authorizeGatewayCapability({ ...input, product: 'coatcard' }, profiles).allowed).toBe(false);
  });

  it('requires the independent boolean switch and a hard-positive entitlement', async () => {
    const checkEntitlement = vi.fn(enrolled);
    expect(await coatcardLivePolicyFixture({ user, input, checkEntitlement })).toBeNull();
    expect(await coatcardLivePolicyFixture({ user, input, enabled: 'true', checkEntitlement })).toBeNull();
    expect(checkEntitlement).not.toHaveBeenCalled();
    for (const result of [undefined, false, 'true', null]) {
      expect(await coatcardLivePolicyFixture({ user, input, enabled: true, checkEntitlement: () => result })).toBeNull();
    }
    expect(await coatcardLivePolicyFixture({ user, input, enabled: true })).toBeNull();
    expect(await coatcardLivePolicyFixture({ user, input, enabled: true, checkEntitlement: async () => {
      throw new Error('unavailable');
    } })).toBeNull();
  });

  it.each([{ product: 'web' }, { product: 'flow' }, { sessionVersion: 'v1' }, { installationId: null }, { email: null }])(
    'refuses the invalid installation binding %j without entitlement lookup',
    async (patch) => {
      const checkEntitlement = vi.fn(enrolled);
      expect(await coatcardLivePolicyFixture({ user: { ...user, ...patch }, input, enabled: true, checkEntitlement })).toBeNull();
      expect(checkEntitlement).not.toHaveBeenCalled();
    },
  );

  it.each([{ model: 'live_stt' }, { operation: 'web_live' }, { tools: ['report_question'] }])(
    'refuses out-of-profile requests %j', async (patch) => {
      expect(await coatcardLivePolicyFixture({ user, input: { ...input, ...patch }, enabled: true, checkEntitlement: enrolled })).toBeNull();
    },
  );

  it('returns only the server-defined audio config with no tools and capped capacity', async () => {
    const checkEntitlement = vi.fn(enrolled);
    const profile = await coatcardLivePolicyFixture({ user, input, enabled: true, checkEntitlement });
    expect(checkEntitlement).toHaveBeenCalledExactlyOnceWith({
      accountEmail: user.email, installationId: user.installationId, product: user.product,
    });
    expect(profile).toMatchObject({
      models: ['live_voice'], tools: [], limits: { requests: 12, tokens: 180_000, concurrent: 1 },
      live: { limits: { maxSessionMs: 300_000 }, config: {
        responseModalities: ['AUDIO'], inputTranscription: true, outputTranscription: true, toolDeclarations: [],
      } },
    });
    expect(Object.isFrozen(profile.live.config)).toBe(true);
  });
});
