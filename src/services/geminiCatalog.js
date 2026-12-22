import { acquireGatewayCredential, getActiveCredentialMaterial, releaseGatewayCredential } from '../db/credentials.js';
import { config } from '../config.js';
import { credentialProductForPool } from '../gateway/sharedPoolProducts.js';

export const validModelId = id => typeof id === 'string' && /^gemini-[a-z0-9._-]{1,120}$/.test(id);

export function catalogEntry(row) {
  const id = typeof row?.name === 'string' ? row.name.replace(/^models\//, '') : null;
  if (!validModelId(id)) return null;
  const methods = new Set(Array.isArray(row.supportedGenerationMethods)
    ? row.supportedGenerationMethods.filter(method => typeof method === 'string') : []);
  const kinds = [];
  if (methods.has('bidiGenerateContent')) {
    if (/transcribe.*live/.test(id)) kinds.push('transcribe');
    else if (/live|native-audio/.test(id) && !/translate/.test(id)) kinds.push('live_voice');
  }
  if (methods.has('embedContent')) kinds.push('embed');
  if (methods.has('generateContent') && /-tts(?:-|$)/.test(id)) kinds.push('speak');
  // Google also advertises generateContent on speech and image generators.
  // Only recognized general text families can feed the gateway's text adapters.
  if (methods.has('generateContent') && /^gemini-(?:\d+(?:\.\d+)*-)?(?:flash|pro)(?:-lite)?(?:-(?:preview|latest|\d{2,4}))*$/.test(id)) {
    kinds.push('generate', 'stream');
  }
  const displayName = typeof row.displayName === 'string' ? row.displayName.trim() : '';
  // Optional provider-advertised limits. Keep legacy entries without them
  // compatible; never manufacture a token limit from the model name.
  const limit = value => Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647;
  return { id, display_name: (displayName || id).slice(0, 160), kinds,
    ...(limit(row.inputTokenLimit) && { input_token_limit:row.inputTokenLimit }),
    ...(limit(row.outputTokenLimit) && { output_token_limit:row.outputTokenLimit }) };
}

export function createCatalogReader({ acquire = acquireGatewayCredential, material = getActiveCredentialMaterial,
  release = releaseGatewayCredential, request = fetch, now = Date.now,
  poolMode = () => config.gatewaySharedPoolMode } = {}) {
  let cached, expires = 0, pending;
  async function discover() {
    const lease = await acquire({ product: credentialProductForPool('web', poolMode()), ttlMs: 20_000 });
    if (!lease) throw new Error('No catalog credential');
    try {
      const key = await material(lease.credentialId, { lease });
      if (!key) throw new Error('No catalog credential');
      const signal = AbortSignal.timeout(12_000);
      const models = new Map();
      const seenTokens = new Set();
      let token;
      for (let page = 0; page < 20; page++) {
        const url = new URL('https://generativelanguage.googleapis.com/v1beta/models');
        url.searchParams.set('pageSize', '100');
        if (token) url.searchParams.set('pageToken', token);
        const response = await request(url, { headers: { 'x-goog-api-key': key }, redirect: 'error', signal });
        if (!response.ok) { await response.body?.cancel(); throw new Error('Catalog unavailable'); }
        const body = await response.json();
        if (!Array.isArray(body?.models)) throw new Error('Invalid catalog');
        for (const row of body.models) {
          const item = catalogEntry(row);
          if (item) models.set(item.id, item);
        }
        token = body.nextPageToken;
        if (token == null || token === '') return [...models.values()].sort((a,b) => a.id.localeCompare(b.id));
        if (typeof token !== 'string' || token.length > 2048 || seenTokens.has(token)) throw new Error('Invalid catalog continuation');
        seenTokens.add(token);
      }
      throw new Error('Incomplete catalog');
    } finally { await release(lease); }
  }
  return async () => {
    if (cached && now() < expires) return cached;
    pending ??= discover().then(value => { cached = value; expires = now() + 60_000; return value; }).finally(() => { pending = null; });
    return pending;
  };
}

export const getGeminiCatalog = createCatalogReader();
