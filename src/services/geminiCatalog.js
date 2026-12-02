import { acquireGatewayCredential, getActiveCredentialMaterial, releaseGatewayCredential } from '../db/credentials.js';

export const validModelId = id => typeof id === 'string' && /^gemini-[a-z0-9._-]{1,120}$/.test(id);

export function catalogEntry(row) {
  const id = row?.name?.replace(/^models\//, '');
  if (!validModelId(id)) return null;
  const methods = new Set(row.supportedGenerationMethods ?? []);
  const kinds = [];
  if (methods.has('bidiGenerateContent')) {
    if (/transcribe.*live/.test(id)) kinds.push('transcribe');
    else if (/live|native-audio/.test(id) && !/translate/.test(id)) kinds.push('live_voice');
  }
  if (methods.has('embedContent')) kinds.push('embed');
  // Google also advertises generateContent on speech and image generators.
  // Only recognized general text families can feed the gateway's text adapters.
  if (methods.has('generateContent') && /^gemini-(?:\d+(?:\.\d+)*-)?(?:flash|pro)(?:-lite)?(?:-(?:preview|latest|\d{2,4}))*$/.test(id)) {
    kinds.push('generate', 'stream');
  }
  return { id, display_name: String(row.displayName || id).slice(0, 160), kinds };
}

export function createCatalogReader({ acquire = acquireGatewayCredential, material = getActiveCredentialMaterial,
  release = releaseGatewayCredential, request = fetch, now = Date.now } = {}) {
  let cached, expires = 0, pending;
  async function discover() {
    const lease = await acquire({ product: 'web', ttlMs: 20_000 });
    if (!lease) throw new Error('No catalog credential');
    try {
      const key = await material(lease.credentialId, { lease });
      if (!key) throw new Error('No catalog credential');
      const signal = AbortSignal.timeout(12_000);
      const models = new Map();
      let token;
      for (let page = 0; page < 20; page++) {
        const url = new URL('https://generativelanguage.googleapis.com/v1beta/models');
        url.searchParams.set('pageSize', '100');
        if (token) url.searchParams.set('pageToken', token);
        const response = await request(url, { headers: { 'x-goog-api-key': key }, redirect: 'error', signal });
        if (!response.ok) { await response.body?.cancel(); throw new Error('Catalog unavailable'); }
        const body = await response.json();
        if (!Array.isArray(body.models)) throw new Error('Invalid catalog');
        for (const row of body.models) {
          const item = catalogEntry(row);
          if (item) models.set(item.id, item);
        }
        token = body.nextPageToken;
        if (!token) return [...models.values()].sort((a,b) => a.id.localeCompare(b.id));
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
