// Non-secret Composio provider binding registry.
// Does NOT contain credentials, API keys, or tokens.
// Presence in this registry does NOT approve any provider for every user;
// server-side policy verification is still required before use.

export const COMPOSIO_PROJECT_METADATA = Object.freeze({
  workspaceName: 'anuj876updon_workspace_first_project',
  projectId: 'pr_4l40cjUfzENv',
  projectWideOAuthUserVerification: 'not_configured',
  twoFactorAuthEnabled: true,
  instantSharedHostedAccountsEnabled: false,
  zdrEnabled: false,
  targetCallbackUrl: 'https://aimagicbackend.onrender.com/v3/composio/project-verifier/callback',
});

export const COMPOSIO_VERIFIED_MANAGED_OAUTH2_CONFIGS = Object.freeze({
  github: 'ac_xl-Ly1h2LFAv',
  gmail: 'ac_PmehsxyHcRps',
  googlecalendar: 'ac_13NhY323oHLu',
  googledocs: 'ac_XJWSW4wj0JYb',
  googledrive: 'ac_IavqsI8Z6OQq',
  google_maps: 'ac_FDq6F7jA2DkP',
  googlesheets: 'ac_0GNIhqIOyXyI',
  jira: 'ac_v26SnML-O73S',
  linkedin: 'ac_TB24GpBGZR7v',
  microsoft_365: 'ac_Aa4IIR5OQ8MO',
  microsoft_teams: 'ac_fnYJzPomU6P7',
  notion: 'ac_WS5-6OJoAh1E',
  outlook: 'ac_m1YiOiQ8DPnx',
  whatsapp: 'ac_mZBwAkEL4paC',
  youtube: 'ac_okiRoFPnLMZ_',
});

export const COMPOSIO_CUSTOM_AUTH_CONFIGS = Object.freeze({
  atlassian_mcp: Object.freeze({
    authConfigId: 'ac_mSL4i8FSCFyr',
    scheme: 'dcr_oauth',
    policyReviewRequired: true,
    approvedForGeneralUsers: false,
  }),
  docnify: Object.freeze({
    authConfigId: 'ac_oc_o3mkx17Rx',
    scheme: 'api_key',
    policyReviewRequired: true,
    approvedForGeneralUsers: false,
  }),
});

export function lookupComposioProviderBinding(toolkit) {
  if (typeof toolkit !== 'string' || !toolkit) return null;
  if (Object.hasOwn(COMPOSIO_VERIFIED_MANAGED_OAUTH2_CONFIGS, toolkit)) {
    return Object.freeze({
      toolkit,
      authConfigId: COMPOSIO_VERIFIED_MANAGED_OAUTH2_CONFIGS[toolkit],
      scheme: 'managed_oauth2',
      policyReviewRequired: false,
      approvedForGeneralUsers: false,
    });
  }
  if (Object.hasOwn(COMPOSIO_CUSTOM_AUTH_CONFIGS, toolkit)) {
    return Object.freeze({
      toolkit,
      ...COMPOSIO_CUSTOM_AUTH_CONFIGS[toolkit],
    });
  }
  return null;
}

export function isManagedOAuth2Binding(toolkit) {
  return typeof toolkit === 'string' && Object.hasOwn(COMPOSIO_VERIFIED_MANAGED_OAUTH2_CONFIGS, toolkit);
}
