import {
  listKeys, enableKey, disableKey, clearAllCooldowns, getPoolStats, removeKey, resolveRawKey,
  classifyKeyFailure, categorizeTestResult, addKey, addLegacyCredentialId, isKeyInPool,
} from '../redis/keyPool.js';
import { generateContent } from '../services/gemini.js';
import { config } from '../config.js';
import { getDb } from '../db/client.js';
import { recordKeyTest } from '../db/apiKeys.js';
import { notifyAdminKeyDisabled } from '../services/notifications.js';
import { writeAuditLog } from '../db/auditLog.js';
import { maskKey } from '../services/orchestrator.js';
import {
  createEncryptedCredential, createEncryptedLegacyCredential, attachLegacyStateToCredential,
  promoteStagedCredentialToGateway, ensureCredentialIndexes, getActiveCredentialMaterial,
  enableGatewayCredential, disableGatewayCredential, removeGatewayCredential,
  recordGatewayCredentialTest, clearGatewayCooldowns,
} from '../db/credentials.js';
import { getGatewayCredentialUsageMap } from '../db/gatewayUsageEvents.js';
import { credentialFingerprint } from '../credentials/envelope.js';
import { GATEWAY_CAPABILITY_PROFILES } from '../gateway/capabilityPolicy.js';
import { resolveAdminTextModel } from '../gateway/adminTextModel.js';
import { DEFAULT_GATEWAY_PRODUCTS } from '../credentials/seedGatewayCredentials.js';
import { getActiveFallbackModels } from '../redis/modelConfig.js';

const MASKED_KEY_PATTERN = '^.{4}…[a-f0-9]{6}….{4}$';
const maskedKeysSchema = { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true, items: { type: 'string', pattern: MASKED_KEY_PATTERN } };
const modelSchema = { type: 'string', minLength: 1, maxLength: 100, pattern: '^[a-zA-Z0-9._-]+$' };
const TEST_CONCURRENCY = 8;
const GATEWAY_IMPORT_CONCURRENCY = 4;
const GATEWAY_CREDENTIAL_ID = '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$';
const gatewayKeysSchema = {
  type: 'array', minItems: 1, maxItems: 20, uniqueItems: true,
  items: { type: 'string', minLength: 16, maxLength: 256, pattern: '^[A-Za-z0-9._-]+$' },
};

const displayKey = key => (key.includes('…') ? key : maskKey(key));

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  }));
  return results;
}

async function testCredential(maskedKey, model) {
  const key = await resolveRawKey(maskedKey);
  if (!key) return { key: maskedKey, ok: false, status: 404, category: 'not_found', model, latency_ms: 0, error: 'Key not found' };
  const start = Date.now();
  let outcome;
  try {
    const result = await generateContent(key, model, 'Say "ok"', { maxOutputTokens: 5 });
    const reason = classifyKeyFailure(result);
    if (reason) await disableKey(key, reason);
    outcome = {
      ok: result.status === 200,
      status: result.status,
      reason,
      category: categorizeTestResult(result.status, reason),
      latency_ms: Date.now() - start,
      error: result.status === 200 ? null : reason ?? `Provider returned HTTP ${result.status}`,
    };
  } catch {
    outcome = { ok: false, status: 'error', reason: null, category: 'inconclusive', latency_ms: Date.now() - start, error: 'Provider test failed or timed out' };
  }
  await recordKeyTest(key, { ok: outcome.ok, status: outcome.status, reason: outcome.reason, model, latencyMs: outcome.latency_ms }).catch(() => {});
  return { key: maskedKey, model, ...outcome };
}

async function probeSubmittedKey(key, model) {
  const started = Date.now();
  const probe = await generateContent(key, model, 'Reply OK', { maxOutputTokens: 32 }, 15000);
  if (probe.status !== 200) {
    return {
      ok: false,
      provider_status: probe.status,
      reason: classifyKeyFailure(probe) ?? (probe.status === 403 ? 'permission_unclassified' : 'provider_error'),
    };
  }
  return { ok: true, latencyMs: Date.now() - started };
}

export async function keysRoutes(fastify) {
  fastify.post('/v1/keys/bulk-delete', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['keys'],
        properties: { keys: maskedKeysSchema },
      },
    },
  }, async (request) => {
    const results = await mapLimit(request.body.keys, 10, async key => {
      try {
        return { key, ...await removeKey(key) };
      } catch {
        return { key, removed: false, error: 'Deletion failed; retry this key' };
      }
    });
    writeAuditLog({ actorEmail: request.user.email, action: 'bulk_key_delete', meta: { count: results.filter(result => result.removed).length } });
    return { results };
  });

  fastify.post('/v1/keys/bulk-test', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['keys'],
        properties: { keys: maskedKeysSchema, model: modelSchema },
      },
    },
  }, async (request) => {
    const model = request.body.model ?? config.defaultModel;
    const results = await mapLimit(request.body.keys, TEST_CONCURRENCY, key => testCredential(key, model));
    const summary = results.reduce((acc, result) => ({ ...acc, [result.category]: (acc[result.category] ?? 0) + 1 }), {});
    writeAuditLog({ actorEmail: request.user.email, action: 'bulk_key_test', meta: { count: results.length, model, summary } });
    return { model, summary, results };
  });

  // Owner-only parent route. Raw keys are used for one provider probe, then
  // successful keys are stored only in the encrypted gateway credential store.
  fastify.post('/v1/keys/gateway/bulk-add', {
    bodyLimit: 8 * 1024,
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['keys'],
        properties: { keys: gatewayKeysSchema },
      },
    },
  }, async (request, reply) => {
    let db;
    try {
      await ensureCredentialIndexes();
      db = await getDb();
    } catch {
      return reply.code(503).send({ code: 'CREDENTIAL_STORE_UNAVAILABLE', error: 'Credential storage is unavailable' });
    }
    const model = await resolveAdminTextModel(GATEWAY_CAPABILITY_PROFILES.web.web_chat.providerModels.text_fast);
    const results = await mapLimit(request.body.keys, GATEWAY_IMPORT_CONCURRENCY, async (key, index) => {
      const fingerprint = credentialFingerprint(key);
      try {
        const existing = await db.collection('credentials').findOne(
          { 'metadata.fingerprint': fingerprint },
          { projection: { _id: 0, credential_id: 1, state: 1, quarantined: 1, 'metadata.display_hint': 1 } },
        );
        if (existing && (existing.state !== 'staged' || existing.quarantined)) {
          return { index: index + 1, status: 'already_exists', display_hint: existing.metadata?.display_hint ?? null };
        }
        const probe = await probeSubmittedKey(key, model);
        if (!probe.ok) {
          return { index: index + 1, status: 'rejected', provider_status: probe.provider_status, reason: probe.reason };
        }
        if (existing) {
          const promoted = await promoteStagedCredentialToGateway({ credentialId: existing.credential_id, products: DEFAULT_GATEWAY_PRODUCTS });
          if (promoted) {
            await recordGatewayCredentialTest?.(existing.credential_id, {
              ok: true, status: 200, category: 'healthy', reason: null, model, latencyMs: probe.latencyMs,
            })?.catch?.(() => {});
          }
          return promoted
            ? { index: index + 1, status: 'saved', display_hint: existing.metadata?.display_hint ?? null }
            : { index: index + 1, status: 'already_exists', display_hint: existing.metadata?.display_hint ?? null };
        }
        const record = await createEncryptedCredential({ material: key, scope: { products: [...DEFAULT_GATEWAY_PRODUCTS] } });
        await recordGatewayCredentialTest?.(record.credential_id, {
          ok: true, status: 200, category: 'healthy', reason: null, model, latencyMs: probe.latencyMs,
        })?.catch?.(() => {});
        return { index: index + 1, status: 'saved', display_hint: record.metadata.display_hint };
      } catch (error) {
        if (error?.code === 11000) return { index: index + 1, status: 'already_exists' };
        return { index: index + 1, status: 'failed' };
      }
    });
    const saved = results.filter(result => result.status === 'saved').length;
    writeAuditLog({ actorEmail: request.user.email, action: 'gateway_key_bulk_add', meta: { model, submitted: results.length, saved } });
    reply.header('Cache-Control', 'no-store');
    return { model, saved, results };
  });

  // Owner-only parent route. Tests submitted keys against the active text model
  // and imports healthy keys into the legacy key pool (encrypted or plaintext mode).
  fastify.post('/v1/keys/legacy/bulk-add', {
    bodyLimit: 8 * 1024,
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['keys'],
        properties: { keys: gatewayKeysSchema },
      },
    },
  }, async (request, reply) => {
    const encryptedMode = config.legacyCredentialMode === 'encrypted';
    let db;
    if (encryptedMode) {
      try {
        await ensureCredentialIndexes();
        db = await getDb();
      } catch {
        return reply.code(503).send({ code: 'CREDENTIAL_STORE_UNAVAILABLE', error: 'Credential storage is unavailable' });
      }
    }
    const model = await resolveAdminTextModel(GATEWAY_CAPABILITY_PROFILES.web.web_chat.providerModels.text_fast);
    const results = await mapLimit(request.body.keys, GATEWAY_IMPORT_CONCURRENCY, async (key, index) => {
      try {
        if (encryptedMode) {
          const fingerprint = credentialFingerprint(key);
          const existing = await db.collection('credentials').findOne(
            { 'metadata.fingerprint': fingerprint },
            { projection: { _id: 0, credential_id: 1, state: 1, quarantined: 1, quarantine_reason: 1, legacy_state: 1, 'metadata.display_hint': 1 } },
          );
          const inLegacyPool = existing?.legacy_state && existing.legacy_state.status !== 'removed' && (existing.state === 'staged' || existing.state === 'active');
          if (inLegacyPool) {
            return { index: index + 1, status: 'already_exists', display_hint: existing.metadata?.display_hint ?? null };
          }
          if (existing?.quarantined || existing?.state === 'disabled') {
            return { index: index + 1, status: 'rejected', reason: existing.quarantine_reason ?? 'quarantined', display_hint: existing.metadata?.display_hint ?? null };
          }
          const probe = await probeSubmittedKey(key, model);
          if (!probe.ok) {
            return { index: index + 1, status: 'rejected', provider_status: probe.provider_status, reason: probe.reason };
          }
          const lastTest = { ok: true, status: 200, reason: null, model, latency_ms: probe.latencyMs, at: new Date() };
          if (existing) {
            const attached = await attachLegacyStateToCredential({ credentialId: existing.credential_id, lastTest });
            if (!attached) return { index: index + 1, status: 'failed' };
            await addLegacyCredentialId(existing.credential_id);
            return { index: index + 1, status: 'saved', display_hint: existing.metadata?.display_hint ?? null };
          }
          const record = await createEncryptedLegacyCredential({ material: key, lastTest });
          await addLegacyCredentialId(record.credential_id);
          return { index: index + 1, status: 'saved', display_hint: record.metadata.display_hint };
        }

        if (await isKeyInPool(key)) {
          return { index: index + 1, status: 'already_exists', display_hint: maskKey(key) };
        }
        const probe = await probeSubmittedKey(key, model);
        if (!probe.ok) {
          return { index: index + 1, status: 'rejected', provider_status: probe.provider_status, reason: probe.reason };
        }
        const added = await addKey(key);
        if (!added?.added) {
          return { index: index + 1, status: 'already_exists', display_hint: maskKey(key) };
        }
        await recordKeyTest(key, { ok: true, status: 200, reason: null, model, latencyMs: probe.latencyMs }).catch(() => {});
        return { index: index + 1, status: 'saved', display_hint: maskKey(key) };
      } catch (error) {
        if (error?.code === 11000) return { index: index + 1, status: 'already_exists' };
        return { index: index + 1, status: 'failed' };
      }
    });
    const saved = results.filter(result => result.status === 'saved').length;
    writeAuditLog({ actorEmail: request.user.email, action: 'legacy_key_bulk_add', meta: { model, submitted: results.length, saved } });
    reply.header('Cache-Control', 'no-store');
    return { model, saved, results };
  });

function mapGatewayCredentialStatus(record, now = Date.now()) {
  if (record.quarantined) {
    const reason = record.quarantine_reason ?? 'quarantined';
    let status = 'quarantined';
    if (/leaked/i.test(reason)) status = 'leaked';
    else if (/revoked/i.test(reason)) status = 'revoked';
    else if (/restricted|permission/i.test(reason)) status = 'restricted';
    else if (/invalid/i.test(reason)) status = 'invalid';
    return { status, reason, cooldownRemainingMs: null };
  }
  if (record.state === 'disabled') {
    return { status: 'disabled', reason: record.disable_reason ?? null, cooldownRemainingMs: null };
  }
  const cooldownMs = record.gateway_cooldown_until ? new Date(record.gateway_cooldown_until).getTime() : 0;
  if (cooldownMs > now) {
    return { status: 'cooldown', reason: '429_rate_limit', cooldownRemainingMs: cooldownMs - now };
  }
  return { status: record.state || 'active', reason: null, cooldownRemainingMs: null };
}

function formatGatewayLastTest(lastTest) {
  if (!lastTest) return null;
  return {
    ok: Boolean(lastTest.ok),
    status: lastTest.status,
    category: lastTest.category ?? (lastTest.ok ? 'healthy' : 'inconclusive'),
    reason: lastTest.reason ?? null,
    model: lastTest.model ?? 'unknown',
    latency_ms: lastTest.latency_ms ?? 0,
    tested_at: lastTest.tested_at instanceof Date ? lastTest.tested_at.toISOString() : lastTest.tested_at,
  };
}

  fastify.get('/v1/keys/gateway', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const records = await (await getDb()).collection('credentials').find(
      { owner: 'platform', kind: 'provider_api_key', 'scope.products': 'web' },
      { projection: {
        _id: 0, credential_id: 1, state: 1, quarantined: 1, quarantine_reason: 1,
        disable_reason: 1, gateway_cooldown_until: 1, gateway_last_test: 1,
        'metadata.display_hint': 1, created_at: 1,
      } },
    ).sort({ created_at: -1 }).limit(500).toArray();
    const usageMap = await getGatewayCredentialUsageMap(records.map(record => record.credential_id));
    const now = Date.now();
    return { credentials: records.map(record => {
      const { status, reason, cooldownRemainingMs } = mapGatewayCredentialStatus(record, now);
      const lastTest = formatGatewayLastTest(record.gateway_last_test);
      const usage = usageMap.get(String(record.credential_id).toLowerCase());
      return {
        id: record.credential_id,
        display_hint: record.metadata?.display_hint ?? 'Credential',
        status,
        created_at: record.created_at,
        ...(reason && { reason }),
        ...(cooldownRemainingMs !== null && { cooldownRemainingMs }),
        ...(lastTest && { lastTest }),
        ...(usage && { stats: { calls: usage.calls, success: usage.success, fail: usage.fail } }),
      };
    }) };
  });

  fastify.post('/v1/keys/gateway/test', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['credential_ids'],
        properties: {
          credential_ids: { type: 'array', minItems: 1, maxItems: 20, uniqueItems: true,
            items: { type: 'string', pattern: GATEWAY_CREDENTIAL_ID } },
          model: modelSchema,
        },
      },
    },
  }, async (request, reply) => {
    let model = request.body.model;
    if (model) {
      try {
        const active = await getActiveFallbackModels();
        if (!active.includes(model) || /live|tts|audio|image|translate|embed/i.test(model)) {
          return reply.code(400).send({ code: 'INVALID_MODEL', error: 'Select an active text model' });
        }
      } catch {
        return reply.code(503).send({ code: 'MODEL_CONFIG_UNAVAILABLE', error: 'Model configuration is unavailable' });
      }
    } else {
      model = await resolveAdminTextModel(GATEWAY_CAPABILITY_PROFILES.web.web_chat.providerModels.text_fast);
    }

    let records;
    try {
      records = await (await getDb()).collection('credentials').find(
        { credential_id: { $in: request.body.credential_ids }, owner: 'platform', kind: 'provider_api_key', 'scope.products': 'web' },
        { projection: { _id: 0, credential_id: 1, state: 1, quarantined: 1, 'metadata.display_hint': 1 } },
      ).toArray();
    } catch {
      return reply.code(503).send({ code: 'CREDENTIAL_STORE_UNAVAILABLE', error: 'Credential storage is unavailable' });
    }
    const byId = new Map(records.map(record => [record.credential_id, record]));
    const results = await mapLimit(request.body.credential_ids, GATEWAY_IMPORT_CONCURRENCY, async id => {
      const record = byId.get(id);
      if (!record) return { id, status: 'not_found', ok: false, category: 'not_found', model, latency_ms: 0 };
      const display_hint = record.metadata?.display_hint ?? 'Credential';
      if (record.state !== 'active' || record.quarantined) {
        return { id, display_hint, status: 'inactive', ok: false, category: 'inconclusive', model, latency_ms: 0 };
      }
      const started = Date.now();
      try {
        const key = await getActiveCredentialMaterial(id);
        if (!key) return { id, display_hint, status: 'inactive', ok: false, category: 'inconclusive', model, latency_ms: 0 };
        const probe = await generateContent(key, model, 'Reply OK', { maxOutputTokens: 32 }, 15000,
          { maxResponseBytes: 64 * 1024 });
        const latency_ms = Date.now() - started;
        const reason = probe.status !== 200
          ? (classifyKeyFailure(probe) ?? (probe.status === 403 ? 'permission_unclassified' : 'provider_error'))
          : null;
        const category = categorizeTestResult(probe.status, reason);
        await recordGatewayCredentialTest?.(id, {
          ok: probe.status === 200,
          status: probe.status,
          category,
          reason,
          model,
          latencyMs: latency_ms,
        })?.catch?.(() => {});
        return {
          id, display_hint,
          status: probe.status === 200 ? 'healthy' : 'rejected',
          ok: probe.status === 200,
          category,
          model,
          provider_status: probe.status,
          latency_ms,
          ...(reason && { reason }),
        };
      } catch {
        const latency_ms = Date.now() - started;
        await recordGatewayCredentialTest?.(id, {
          ok: false,
          status: 'error',
          category: 'inconclusive',
          reason: null,
          model,
          latencyMs: latency_ms,
        })?.catch?.(() => {});
        return { id, display_hint, status: 'failed', ok: false, category: 'inconclusive', model, latency_ms };
      }
    });
    writeAuditLog({ actorEmail: request.user.email, action: 'gateway_key_test', meta: { model, count: results.length } });
    reply.header('Cache-Control', 'no-store');
    return { model, results };
  });

  fastify.patch('/v1/keys/gateway/:id/enable', {
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: GATEWAY_CREDENTIAL_ID } } },
    },
  }, async (request, reply) => {
    const result = await enableGatewayCredential(request.params.id);
    if (!result.enabled) {
      if (result.reason === 'quarantined') {
        return reply.code(409).send({
          error: 'Leaked or revoked gateway credentials are quarantined and cannot be re-enabled',
          code: 'KEY_QUARANTINED',
        });
      }
      return reply.code(404).send({ error: 'Gateway credential not found' });
    }
    writeAuditLog({ actorEmail: request.user.email, action: 'gateway_key_enable', meta: { id: request.params.id } });
    return { id: request.params.id, status: 'enabled' };
  });

  fastify.patch('/v1/keys/gateway/:id/disable', {
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: GATEWAY_CREDENTIAL_ID } } },
    },
  }, async (request, reply) => {
    const result = await disableGatewayCredential(request.params.id, 'admin');
    if (!result.disabled) return reply.code(404).send({ error: 'Gateway credential not found' });
    writeAuditLog({ actorEmail: request.user.email, action: 'gateway_key_disable', meta: { id: request.params.id } });
    return { id: request.params.id, status: 'disabled' };
  });

  fastify.post('/v1/keys/gateway/bulk-enable', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['credential_ids'],
        properties: {
          credential_ids: { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true,
            items: { type: 'string', pattern: GATEWAY_CREDENTIAL_ID } },
        },
      },
    },
  }, async (request) => {
    const results = await mapLimit(request.body.credential_ids, 10, async id => {
      try {
        const result = await enableGatewayCredential(id);
        if (result.enabled) return { id, status: 'enabled' };
        return { id, status: result.reason === 'quarantined' ? 'quarantined' : 'failed' };
      } catch {
        return { id, status: 'failed' };
      }
    });
    writeAuditLog({ actorEmail: request.user.email, action: 'gateway_bulk_key_enable', meta: { count: results.filter(r => r.status === 'enabled').length } });
    return { results };
  });

  fastify.post('/v1/keys/gateway/bulk-disable', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['credential_ids'],
        properties: {
          credential_ids: { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true,
            items: { type: 'string', pattern: GATEWAY_CREDENTIAL_ID } },
        },
      },
    },
  }, async (request) => {
    const results = await mapLimit(request.body.credential_ids, 10, async id => {
      try {
        const result = await disableGatewayCredential(id, 'admin');
        return { id, status: result.disabled ? 'disabled' : 'not_found' };
      } catch {
        return { id, status: 'failed' };
      }
    });
    writeAuditLog({ actorEmail: request.user.email, action: 'gateway_bulk_key_disable', meta: { count: results.filter(r => r.status === 'disabled').length } });
    return { results };
  });

  fastify.post('/v1/keys/gateway/bulk-delete', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['credential_ids'],
        properties: {
          credential_ids: { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true,
            items: { type: 'string', pattern: GATEWAY_CREDENTIAL_ID } },
        },
      },
    },
  }, async (request) => {
    const results = await mapLimit(request.body.credential_ids, 10, async id => {
      try {
        return { id, ...await removeGatewayCredential(id) };
      } catch {
        return { id, removed: false, error: 'Deletion failed; retry this credential' };
      }
    });
    writeAuditLog({ actorEmail: request.user.email, action: 'gateway_bulk_key_delete', meta: { count: results.filter(r => r.removed).length } });
    return { results };
  });

  fastify.post('/v1/keys/gateway/clear-cooldowns', async (request) => {
    const result = await clearGatewayCooldowns();
    writeAuditLog({ actorEmail: request.user.email, action: 'gateway_clear_cooldowns', meta: { cleared: result.cleared } });
    return { status: 'cooldowns_cleared', cleared: result.cleared };
  });

  fastify.get('/v1/keys/gateway/:id/stats', {
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: GATEWAY_CREDENTIAL_ID } } },
    },
  }, async (request, reply) => {
    const record = await (await getDb()).collection('credentials').findOne(
      { credential_id: request.params.id, owner: 'platform', kind: 'provider_api_key', 'scope.products': 'web' },
      { projection: { _id: 0, credential_id: 1, 'metadata.display_hint': 1 } },
    );
    if (!record) return reply.code(404).send({ error: 'Gateway credential not found' });
    const usageMap = await getGatewayCredentialUsageMap([request.params.id]);
    const stats = usageMap.get(request.params.id.toLowerCase());
    if (!stats) return reply.code(404).send({ error: 'No usage stats found for this gateway credential' });
    return {
      id: record.credential_id,
      display_hint: record.metadata?.display_hint ?? 'Credential',
      total_requests: stats.calls,
      success_count: stats.success,
      failure_count: stats.fail,
      avg_latency_ms: stats.avg_latency_ms,
      last_used: stats.last_used,
    };
  });

  fastify.post('/v1/keys/:key/test', {
    schema: {
      params: { type: 'object', required: ['key'], properties: { key: { type: 'string', pattern: MASKED_KEY_PATTERN } } },
      body: {
        type: 'object',
        additionalProperties: false,
        properties: { model: modelSchema },
      },
    },
  }, async (request, reply) => {
    const model = request.body?.model ?? config.defaultModel;
    const result = await testCredential(request.params.key, model);
    if (result.category === 'not_found') return reply.code(404).send({ error: 'Key not found' });
    writeAuditLog({ actorEmail: request.user.email, action: 'key_test', meta: { key: request.params.key, model, status: result.status } });
    const { key, ...body } = result;
    return body;
  });

  // List all keys (masked)
  fastify.get('/v1/keys', async () => {
    return listKeys();
  });

  // The legacy pool cannot accept browser-provided credentials. The scoped
  // gateway import above tests each key before storing it encrypted.
  fastify.post('/v1/keys', async (_request, reply) => {
    return reply.code(410).send({
      error: 'Browser credential provisioning is retired',
      code: 'OPERATOR_PROVISIONING_REQUIRED',
    });
  });

  // Enable a key (move from cooldown/disabled → active)
  fastify.patch('/v1/keys/:key/enable', async (request, reply) => {
    const key = request.params.key;
    await enableKey(key);
    writeAuditLog({ actorEmail: request.user.email, action: 'key_enable', meta: { key: displayKey(key) } });
    reply.status(200);
    return { status: 'enabled', key: displayKey(key) };
  });

  // Disable a key (move from active → permanent disabled)
  fastify.patch('/v1/keys/:key/disable', async (request, reply) => {
    const key = request.params.key;
    await disableKey(key, 'admin');
    notifyAdminKeyDisabled({ maskedKey: displayKey(key) });
    writeAuditLog({ actorEmail: request.user.email, action: 'key_disable', meta: { key: displayKey(key) } });
    reply.status(200);
    return { status: 'disabled', key: displayKey(key) };
  });

  // Bulk enable keys; compromised keys are skipped rather than failing the batch
  fastify.post('/v1/keys/bulk-enable', {
    schema: {
      body: {
        type: 'object',
        required: ['keys'],
        properties: {
          keys: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 100 },
        },
      },
    },
  }, async (request) => {
    const results = await mapLimit(request.body.keys, 10, async key => {
      try {
        await enableKey(key);
        return { key: displayKey(key), status: 'enabled' };
      } catch (err) {
        return { key: displayKey(key), status: 'skipped', error: err.code === 'KEY_QUARANTINED' ? 'quarantined' : 'failed' };
      }
    });
    writeAuditLog({ actorEmail: request.user.email, action: 'bulk_key_enable', meta: { count: results.filter(r => r.status === 'enabled').length } });
    return { results };
  });

  // Bulk disable keys
  fastify.post('/v1/keys/bulk-disable', {
    schema: {
      body: {
        type: 'object',
        required: ['keys'],
        properties: {
          keys: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 100 },
        },
      },
    },
  }, async (request) => {
    const results = await mapLimit(request.body.keys, 10, async key => {
      try {
        await disableKey(key, 'admin');
        return { key: displayKey(key), status: 'disabled' };
      } catch {
        return { key: displayKey(key), status: 'skipped', error: 'failed' };
      }
    });
    const disabled = results.filter(r => r.status === 'disabled');
    if (disabled.length === 1) notifyAdminKeyDisabled({ maskedKey: disabled[0].key });
    else if (disabled.length > 1) notifyAdminKeyDisabled({ maskedKey: `${disabled.length} keys (bulk)` });
    writeAuditLog({ actorEmail: request.user.email, action: 'bulk_key_disable', meta: { count: disabled.length } });
    return { results };
  });

  // Clear all temporary cooldowns (restore to active pool)
  fastify.post('/v1/keys/clear-cooldowns', async (request) => {
    const restored = await clearAllCooldowns();
    writeAuditLog({ actorEmail: request.user.email, action: 'clear_cooldowns', meta: { restored } });
    return { restored };
  });

  // Key pool statistics
  fastify.get('/v1/keys/pool-stats', async () => {
    return getPoolStats();
  });

  // Per-key usage stats from MongoDB
  fastify.get('/v1/keys/:key/stats', async (request, reply) => {
    const keyMasked = request.params.key;
    let db;
    try {
      db = await getDb();
    } catch (err) {
      reply.status(503);
      return { error: 'Database unavailable', code: 'DB_UNAVAILABLE' };
    }

    const [stats] = await db.collection('requests').aggregate([
      { $match: { api_key_masked: keyMasked } },
      {
        $group: {
          _id: null,
          total_requests: { $sum: 1 },
          success_count:  { $sum: { $cond: [{ $eq: ['$status', 'success'] }, 1, 0] } },
          failure_count:  { $sum: { $cond: [{ $ne:  ['$status', 'success'] }, 1, 0] } },
          avg_latency_ms: { $avg: '$latency_ms' },
          last_used:      { $max: '$created_at' },
        },
      },
    ]).toArray();

    if (!stats) {
      reply.status(404);
      return { error: 'No data found for this key' };
    }

    return {
      key: keyMasked,
      total_requests: stats.total_requests,
      success_count:  stats.success_count,
      failure_count:  stats.failure_count,
      avg_latency_ms: Math.round(stats.avg_latency_ms || 0),
      last_used:      stats.last_used,
    };
  });
}
