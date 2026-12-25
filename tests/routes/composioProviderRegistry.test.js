import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import {
  COMPOSIO_PROJECT_METADATA,
  COMPOSIO_VERIFIED_MANAGED_OAUTH2_CONFIGS,
  COMPOSIO_CUSTOM_AUTH_CONFIGS,
  lookupComposioProviderBinding,
  isManagedOAuth2Binding,
} from '../../src/routes/composioProviderRegistry.js';
import { projectVerifierCapabilityRoutes } from '../../src/routes/composioProjectVerifierRoutes.js';

describe('composioProviderRegistry', () => {
  it('exposes exact non-secret project metadata', () => {
    expect(COMPOSIO_PROJECT_METADATA.projectId).toBe('pr_4l40cjUfzENv');
    expect(COMPOSIO_PROJECT_METADATA.workspaceName).toBe('anuj876updon_workspace_first_project');
    expect(COMPOSIO_PROJECT_METADATA.targetCallbackUrl).toBe(
      'https://aimagicbackend.onrender.com/v3/composio/project-verifier/callback'
    );
    expect(COMPOSIO_PROJECT_METADATA.zdrEnabled).toBe(false);
    expect(COMPOSIO_PROJECT_METADATA.instantSharedHostedAccountsEnabled).toBe(false);
    expect(Object.isFrozen(COMPOSIO_PROJECT_METADATA)).toBe(true);
  });

  it('contains all 15 verified managed OAuth2 auth configs and does not pre-approve all users', () => {
    expect(Object.keys(COMPOSIO_VERIFIED_MANAGED_OAUTH2_CONFIGS)).toHaveLength(15);
    expect(COMPOSIO_VERIFIED_MANAGED_OAUTH2_CONFIGS.github).toBe('ac_xl-Ly1h2LFAv');
    expect(COMPOSIO_VERIFIED_MANAGED_OAUTH2_CONFIGS.gmail).toBe('ac_PmehsxyHcRps');
    expect(COMPOSIO_VERIFIED_MANAGED_OAUTH2_CONFIGS.youtube).toBe('ac_okiRoFPnLMZ_');
    const binding = lookupComposioProviderBinding('github');
    expect(binding).toEqual({
      toolkit: 'github',
      authConfigId: 'ac_xl-Ly1h2LFAv',
      scheme: 'managed_oauth2',
      policyReviewRequired: false,
      approvedForGeneralUsers: false,
    });
    expect(isManagedOAuth2Binding('github')).toBe(true);
  });

  it('marks custom configs atlassian_mcp and docnify as requiring policy review', () => {
    expect(Object.keys(COMPOSIO_CUSTOM_AUTH_CONFIGS)).toHaveLength(2);
    for (const key of ['atlassian_mcp', 'docnify']) {
      const binding = lookupComposioProviderBinding(key);
      expect(binding.policyReviewRequired).toBe(true);
      expect(binding.approvedForGeneralUsers).toBe(false);
      expect(isManagedOAuth2Binding(key)).toBe(false);
    }
    expect(lookupComposioProviderBinding('atlassian_mcp').authConfigId).toBe('ac_mSL4i8FSCFyr');
    expect(lookupComposioProviderBinding('docnify').authConfigId).toBe('ac_oc_o3mkx17Rx');
  });

  it('returns null for unknown toolkits', () => {
    expect(lookupComposioProviderBinding('unknown_toolkit')).toBeNull();
    expect(lookupComposioProviderBinding('')).toBeNull();
  });
});

describe('projectVerifierCapabilityRoutes (fail-closed production guard)', () => {
  it('returns 503 with strict security headers when genuine prerequisites are absent', async () => {
    const app = Fastify({ logger: false, disableRequestLogging: true });
    await app.register(projectVerifierCapabilityRoutes);
    for (const url of [
      '/v3/composio/project-verifier',
      '/v3/composio/project-verifier/callback',
      '/v3/composio/project-verifier/start',
    ]) {
      const res = await app.inject({ method: url.endsWith('/start') ? 'POST' : 'GET', url });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ state: 'unavailable' });
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
    }
    await app.close();
  });

  it('stays fail-closed 503 even if enabled=true without a verified capability and external authority', async () => {
    const app = Fastify({ logger: false, disableRequestLogging: true });
    await app.register(projectVerifierCapabilityRoutes, {
      enabled: true,
      expectedOrigin: 'https://aimagicbackend.onrender.com',
    });
    const res = await app.inject({
      method: 'GET',
      url: '/v3/composio/project-verifier/callback?session_uri=abc',
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ state: 'unavailable' });
    await app.close();
  });
});
