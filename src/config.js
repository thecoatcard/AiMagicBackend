import 'dotenv/config';

const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';

function normalizeHttpOrigin(value) {
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

const corsOrigins = [
  frontendUrl,
  ...(process.env.CORS_ORIGINS || 'http://localhost:3001').split(','),
].map(normalizeHttpOrigin).filter(Boolean);

function legacyCredentialMode() {
  const mode = process.env.LEGACY_CREDENTIAL_MODE || 'plaintext';
  if (mode !== 'plaintext' && mode !== 'encrypted') {
    throw new Error('LEGACY_CREDENTIAL_MODE must be "plaintext" or "encrypted"');
  }
  return mode;
}

function gatewayHttpEnabled() {
  const value = process.env.GATEWAY_HTTP_ENABLED || 'false';
  if (value !== 'true' && value !== 'false') {
    throw new Error('GATEWAY_HTTP_ENABLED must be "true" or "false"');
  }
  return value === 'true';
}

function gatewaySharedPoolMode() {
  const mode = process.env.GATEWAY_SHARED_POOL_MODE || 'off';
  if (!['off', 'shadow', 'enforce'].includes(mode)) {
    throw new Error('GATEWAY_SHARED_POOL_MODE must be "off", "shadow", or "enforce"');
  }
  return mode;
}

function gatewayLiveEnabled() {
  const value = process.env.GATEWAY_LIVE_ENABLED || 'false';
  if (value !== 'true' && value !== 'false') {
    throw new Error('GATEWAY_LIVE_ENABLED must be "true" or "false"');
  }
  return value === 'true';
}

// The owner controls the fast path from the admin system page (system config "gateway_fast_path"),
// which sets config.fastPathOverride at runtime. Until it is set, GATEWAY_FAST_PATH decides:
// "" or "off" keeps the database backed flow, "all" or "1" turns it on for everyone,
// a comma list of emails turns it on for those accounts only.
function gatewayFastPath() {
  const value = (process.env.GATEWAY_FAST_PATH || '').trim().toLowerCase();
  if (!value || value === 'off' || value === '0' || value === 'false') return () => false;
  if (value === 'all' || value === '1' || value === 'true') return () => true;
  const accounts = new Set(value.split(',').map(item => item.trim()).filter(Boolean));
  return email => typeof email === 'string' && accounts.has(email.toLowerCase());
}
const fastPathFromEnv = gatewayFastPath();

function legacyQueryTokenDisabled() {
  const value = process.env.LEGACY_QUERY_TOKEN_DISABLED || 'false';
  if (value !== 'true' && value !== 'false') {
    throw new Error('LEGACY_QUERY_TOKEN_DISABLED must be "true" or "false"');
  }
  return value === 'true';
}

function developerApiFlag(name) {
  const value = process.env[name] || 'false';
  if (value !== 'true' && value !== 'false') {
    throw new Error(`${name} must be "true" or "false"`);
  }
  return value === 'true';
}

// Default-on advisory routing; explicit deployment false is a safety kill
// switch that the owner's runtime override can never widen.
function decisionRoutingDeploymentAllowed() {
  const value=process.env.GATEWAY_DECISION_ROUTING_ENABLED;
  if(value===undefined||value==='')return true;
  if(value!=='true'&&value!=='false')throw new Error('GATEWAY_DECISION_ROUTING_ENABLED must be "true" or "false"');
  return value==='true';
}

const developerApiEnabled = developerApiFlag('DEVELOPER_API_ENABLED');
const developerKeyPepper = process.env.DEVELOPER_KEY_PEPPER || null;
if (developerApiEnabled && (!developerKeyPepper || developerKeyPepper.length < 32)) {
  throw new Error('DEVELOPER_KEY_PEPPER must be at least 32 characters when DEVELOPER_API_ENABLED is true');
}

export const config = {
  port: parseInt(process.env.PORT || (process.env.NODE_ENV === 'production' ? '3000' : '3001'), 10),
  redisUrls: [
    process.env.REDIS_URL || '',
    ...(process.env.REDIS_URLS || '').split(',').map(u => u.trim()),
    ...Object.keys(process.env)
      .filter(k => k.startsWith('REDIS_URL_'))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map(k => process.env[k]),
  ].filter(Boolean),
  // plaintext keeps the legacy raw-key pool. encrypted keeps only credential IDs
  // in Redis and decrypts at the provider transport boundary.
  legacyCredentialMode: legacyCredentialMode(),
  // Turns on the new /v1/ai/generate, stream and embed wiring. Off by default.
  gatewayHttpEnabled: gatewayHttpEnabled(),
  // Deployment safety gate only. Runtime owner control is resolved separately.
  gatewayDecisionRoutingEnabled: decisionRoutingDeploymentAllowed(),
  gatewayDecisionShadowEnabled: developerApiFlag('GATEWAY_DECISION_SHADOW_ENABLED'),
  // off = existing policy, shadow = count both, enforce = use the shared account balance.
  gatewaySharedPoolMode: gatewaySharedPoolMode(),
  // Turns on the new /v1/ai/live/sessions and /v1/ai/live/connect WSS relay. Off by default.
  gatewayLiveEnabled: gatewayLiveEnabled(),
  flowAndroidEnabled: developerApiFlag("FLOW_ANDROID_ENABLED"),
  // Separate default-off deployment gate for a single consented redacted screen image.
  flowAndroidScreenHelpEnabled: developerApiFlag("FLOW_ANDROID_SCREEN_HELP_ENABLED"),
  // Separate default-off gate for reviewed, text-only navigation proposals.
  flowAndroidNavigationPlanEnabled: developerApiFlag("FLOW_ANDROID_NAVIGATION_PLAN_ENABLED"),
  // Opt-in semantic next-step proposals: no raw screen or literal query.
  flowAndroidNextStepEnabled: developerApiFlag("FLOW_ANDROID_NEXT_STEP_ENABLED"),
  flowScheduledTasksEnabled: process.env.FLOW_SCHEDULED_TASKS_ENABLED === 'true',
  // Default-disabled production gates for Test17 project-wide OAuth verifier
  // and independent external review setup. Enabling requires genuine audited
  // production trust, never fixture keys or legacy email-OTP fallback.
  composioProjectVerifierEnabled: process.env.COMPOSIO_PROJECT_VERIFIER_ENABLED === 'true',
  composioProjectVerifierOrigin: process.env.COMPOSIO_PROJECT_VERIFIER_ORIGIN || '',
  composioProjectVerifierTrustProxyTls: process.env.COMPOSIO_PROJECT_VERIFIER_TRUST_PROXY_TLS === 'true',
  composioProjectVerifierProjectId: process.env.COMPOSIO_PROJECT_VERIFIER_PROJECT_ID || '',
  externalReviewSetupEnabled: process.env.EXTERNAL_REVIEW_SETUP_ENABLED === 'true',
  // null follows the environment default. true or false is the owner's choice from the admin system page.
  fastPathOverride: null,
  // True when the queue based fast path serves this account. See docs/LATENCY_AND_KEY_SWITCHING_PLAN.md.
  fastPathFor: email => (config.fastPathOverride ?? fastPathFromEnv(email)),
  // Phase 6 cutover: globally disables ?token= auth on legacy /v1/* routes (/v1/ai/* always rejects it).
  legacyQueryTokenDisabled: legacyQueryTokenDisabled(),
  developerApiEnabled,
  developerApiPublic: developerApiFlag('DEVELOPER_API_PUBLIC'),
  developerKeyPepper,
  geminiKeys: (process.env.GEMINI_KEYS || '').split(',').map(k => k.trim()).filter(Boolean),
  defaultModel: process.env.DEFAULT_MODEL || 'gemini-3.1-flash-lite-preview',
  cooldownMs: parseInt(process.env.COOLDOWN_MS || '60000', 10),
  maxRetries: parseInt(process.env.MAX_RETRIES || '8', 10),
  requestTimeoutMs: parseInt(process.env.REQUEST_TIMEOUT_MS || '180000', 10),
  maxRetryWallMs: parseInt(process.env.MAX_RETRY_WALL_MS || '60000', 10),
  streamIdleTimeoutMs: parseInt(process.env.STREAM_IDLE_TIMEOUT_MS || '30000', 10),
  mongodbUri: process.env.MONGODB_URI || 'mongodb://localhost:27017',
  mongodbName: process.env.MONGODB_NAME || 'keymanagement',
  // No-cost self-managed KMS keyring. Secrets must be configured only in the
  // deployment environment, never committed or exposed to clients.
  credentialKmsActiveKeyId: process.env.CREDENTIAL_KMS_ACTIVE_KEY_ID || '',
  credentialKmsActiveKeyBase64: process.env.CREDENTIAL_KMS_ACTIVE_KEY_BASE64 || '',
  credentialKmsPreviousKeysJson: process.env.CREDENTIAL_KMS_PREVIOUS_KEYS_JSON || '{}',
  workerConcurrency: parseInt(process.env.WORKER_CONCURRENCY || '1', 10),
  frontendUrl,
  corsOrigins: [...new Set(corsOrigins)],
  // Shared only by the same-origin Next BFF and this backend. Do not expose it
  // through NEXT_PUBLIC_* variables or browser code.
  webBffSharedSecret: process.env.WEB_BFF_SHARED_SECRET || '',
  // Email (Now handled by Frontend)
  frontendEmailUrl: process.env.FRONTEND_URL ? `${process.env.FRONTEND_URL}/api/email/send` : 'http://localhost:3000/api/email/send',
  emailApiSecret: process.env.EMAIL_API_SECRET || '',
  prometheusScrapeToken: process.env.PROMETHEUS_SCRAPE_TOKEN || '',

  // Auth
  jwtSecret: process.env.JWT_SECRET || (() => {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[config] FATAL: JWT_SECRET must be set in production. Refusing to start with insecure default.');
    }
    if (process.env.NODE_ENV !== 'test') {
      console.warn('[config] WARNING: JWT_SECRET is not set — using insecure default. Set JWT_SECRET in .env before going to production.');
    }
    return 'change-me-in-production';
  })(),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  otpTtlMs: parseInt(process.env.OTP_TTL_MS || '600000', 10), // 10 min
  // Owner: this email is permanently the system owner (role:'owner').
  // Set OWNER_EMAIL in .env — seeded to DB on startup and used as an
  // emergency override so lockout is impossible even if DB is corrupted.
  ownerEmail: process.env.OWNER_EMAIL || '',

  // Hivemind — per-user embedding context (dedicated Redis)
  hivemindRedisUrl: process.env.HIVEMIND_REDIS_URL || '',
  hivemindTtlSecs: parseInt(process.env.HIVEMIND_TTL_SECS || '7200', 10), // 2 hours
  hivemindTopK: parseInt(process.env.HIVEMIND_TOP_K || '5', 10),
  hivemindEmbeddingModel: process.env.HIVEMIND_EMBEDDING_MODEL || 'gemini-embedding-2-preview',
  hivemindMaxSnippetLen: parseInt(process.env.HIVEMIND_MAX_SNIPPET_LEN || '500', 10),
  // Cosine similarity threshold for hivemind context retrieval. Snippets
  // scoring at-or-below this value are dropped before top-K selection.
  // Clamped to [0, 1]; defaults to 0.3.
  hivemindSimThreshold: (() => {
    const raw = Number(process.env.HIVEMIND_SIM_THRESHOLD);
    const v = Number.isFinite(raw) ? raw : 0.3;
    return Math.max(0, Math.min(1, v));
  })(),
};
