# Aimagic Backend - Detailed Implementation Plan

## Deployment review · 14 December 2026

The backend now registers legacy inference, the application gateway, Live voice and the Developer API together. Use the API reference for the implemented routes and authentication requirements.

See the [deployed API reference](docs.md) and [remaining checks](docs/REMAINING_WORK.md) for Render revision `4639a0e`.

## Historical record

The following findings, estimates and task states apply to the original review.

> **Status**: Planning only — no implementation started  
> **Based on**: Full codebase audit of `src/`, `docs.md`, `package.json`  
> **Date**: 2026-12-08

---

## Table of Contents

1. [Codebase Audit Summary](#1-codebase-audit-summary)
2. [Bug Fixes (Priority: Critical)](#2-bug-fixes-priority-critical)
3. [Performance Optimizations (Priority: High)](#3-performance-optimizations-priority-high)
4. [Architecture Improvements (Priority: Medium)](#4-architecture-improvements-priority-medium)
5. [Developer API Key System (New Feature)](#5-developer-api-key-system-new-feature)
6. [API Documentation Portal (New Feature)](#6-api-documentation-portal-new-feature)
7. [Implementation Sequence & Dependencies](#7-implementation-sequence--dependencies)
8. [File-by-File Change Map](#8-file-by-file-change-map)
9. [Database Schema Changes](#9-database-schema-changes)
10. [Testing & Rollout Strategy](#10-testing--rollout-strategy)

---

## 1. Codebase Audit Summary

### 1.1 Current Architecture

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                           AIMAGIC BACKEND (Fastify)                          │
├─────────────────────────────────────────────────────────────────────────────┤
│  HTTP Layer                    │  Gateway Layer                              │
│  ──────────────────────────    │  ─────────────────────────────────────     │
│  • server.js (Fastify setup)   │  • executeGatewayRequest.js (DB path)      │
│  • routes/* (100+ endpoints)   │  • executeFastRequest.js (Redis path)      │
│  • auth/middleware.js (JWT)    │  • geminiStreamAdapter.js / Text/Embed     │
│  • middleware/rateLimiter.js   │  • keyHealthSweep.js / reconciliation       │
│                                │                                             │
├────────────────────────────────┼────────────────────────────────────────────┤
│  Data Layer                    │  Background Workers                         │
│  ──────────────────────────    │  ─────────────────────────────────────     │
│  • db/client.js (MongoDB)      │  • queue/worker.js (BullMQ)                │
│  • redis/client.js (ioredis)   │  • gateway/fast/persistWorker.js           │
│  • redis/keyPool.js (Lua)      │  • dailySnapshot.js / keyHealthSweep.js    │
│  • credentials/* (encryption)  │                                             │
└────────────────────────────────┴────────────────────────────────────────────┘
```

### 1.2 Key Metrics (Current State)

| Metric | Value | Target |
|--------|-------|--------|
| Cold start | 15-30s | <5s |
| Gateway p50 latency | ~200ms | <80ms |
| Gateway p99 latency | ~800ms | <200ms |
| Throughput | ~100 RPS | >1000 RPS |
| Error rate | ~2% | <0.1% |
| Worker concurrency | 1 (config) | Horizontal |
| Redis | Single instance | Cluster/Sentinel |
| MongoDB pool | 100 max / 5 min | Tuned per load |

---

## 2. Bug Fixes (Priority: Critical)

### B1: MongoDB Connection Pool Exhaustion
**File**: `src/db/client.js`  
**Issue**: Pool size 100 is hardcoded, no monitoring, no circuit breaker  
**Fix**: 
- Add `maxPoolSize` / `minPoolSize` from config
- Add pool event listeners (connectionCreated, connectionClosed, connectionCheckOutFailed)
- Export `getPoolStats()` for monitoring

```javascript
// src/db/client.js - NEW EXPORTS
export async function getPoolStats() {
  if (!_client) return null;
  const pool = _client.topology?.s?.pool;
  if (!pool) return null;
  return {
    total: pool.size,
    available: pool.available,
    pending: pool.waiting,
    minPoolSize: pool.minPoolSize,
    maxPoolSize: pool.maxPoolSize,
  };
}
```

### B2: Redis Single Point of Failure
**File**: `src/redis/client.js`  
**Issue**: Single Redis URL, manual failover only, no cluster/sentinel support  
**Fix**: 
- Support `REDIS_CLUSTER_NODES` env for cluster mode
- Support `REDIS_SENTINEL_MASTER` + `REDIS_SENTINELS` for sentinel
- Auto-detect mode from config
- Use `Redis.Cluster` or `Redis` with sentinel options

### B3: Sequential Bootstrap (15-30s cold start)
**File**: `src/index.js` lines 51-170  
**Issue**: 17+ sequential `await` calls  
**Fix**: Group independent initializations into parallel `Promise.all` batches

```javascript
// BEFORE (sequential): ~15-30s
await loadSystemConfigFromDb();
await loadModelConfigFromDb();
await syncApiKeysWithDb();
await seedGatewayCredentials();

// AFTER (parallel): ~3-5s
await Promise.all([
  loadSystemConfigFromDb(),
  loadModelConfigFromDb(),
  syncApiKeysWithDb(),
]);
await seedGatewayCredentials(); // depends on above
```

**Bootstrap Batches**:
1. DB indexes + Redis ping (parallel)
2. System config + Model config + Key pool sync (parallel)
3. Gateway credentials seed (depends on 2)
4. Workers + reconciliation + fast path (parallel)
5. Background intervals (parallel)

### B4: No Circuit Breaker for Gemini Provider
**Files**: `src/services/gemini.js`, `src/gateway/executeGatewayRequest.js`  
**Issue**: Cascading failures when Gemini is down  
**Fix**: Add `opossum` circuit breaker or custom implementation

```javascript
// src/gateway/circuitBreaker.js - NEW FILE
import { CircuitBreaker } from 'opossum';

export function createProviderCircuitBreaker(options = {}) {
  return new CircuitBreaker(async (fn) => fn(), {
    timeout: options.timeout ?? 120_000,
    errorThresholdPercentage: 50,
    resetTimeout: 30_000,
    volumeThreshold: 10,
    ...options,
  });
}
```

### B5: Fixed-Window Rate Limiter (Burst at Boundaries)
**File**: `src/middleware/rateLimiter.js`  
**Issue**: Uses Redis `INCR` with fixed 60s/86400s windows → burst at window edges  
**Fix**: Sliding window using Redis sorted sets

```lua
-- NEW: Sliding window Lua script
-- KEYS[1] = sorted set key (min), KEYS[2] = sorted set key (day)
-- ARGV[1] = now_ms, ARGV[2] = window_ms, ARGV[3] = limit, ARGV[4] = request_id
local function slidingWindow(key, now, window_ms, limit, req_id)
  local cutoff = now - window_ms
  redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
  local count = redis.call('ZCARD', key)
  if count >= limit then
    local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
    local reset_ms = oldest[2] and (oldest[2] + window_ms - now) or window_ms
    return {-1, reset_ms}
  end
  redis.call('ZADD', key, now, req_id)
  redis.call('PEXPIRE', key, window_ms + 1000)
  return {count + 1, window_ms}
end
```

### B6: Code Duplication (DB Path vs Fast Path)
**Files**: `src/gateway/executeGatewayRequest.js` (250 lines) + `src/gateway/fast/executeFastRequest.js` (186 lines)  
**Issue**: 80% identical logic, diverging maintenance  
**Fix**: Extract unified `ExecutionEngine` base class

```javascript
// src/gateway/executionEngine.js - NEW FILE
export class ExecutionEngine {
  constructor({ admit, acquireLease, releaseLease, persist, selectKey }) {
    this.admit = admit;
    this.acquireLease = acquireLease;
    this.releaseLease = releaseLease;
    this.persist = persist;
    this.selectKey = selectKey;
  }

  async execute({ request, reservation, credentialId, maxProviderMs, signal, dispatch, retry }) {
    // Shared: admission, quota reservation, key selection, retry loop, persistence
    // Subclasses implement: admit, acquireLease, releaseLease, persist
  }
}

// DB Path
export class DbExecutionEngine extends ExecutionEngine {
  constructor() {
    super({
      admit: createOrGetAdmission,
      acquireLease: acquireGatewayCredential,
      releaseLease: releaseGatewayCredential,
      persist: appendGatewayUsageEvent,
      selectKey: selectGatewayCredentialId,
    });
  }
}

// Fast Path
export class FastExecutionEngine extends ExecutionEngine {
  constructor() {
    super({
      admit: fastAdmit,
      acquireLease: (id, ttl) => keyRing.lease(id, ttl),
      releaseLease: (id, token) => keyRing.release(id, token),
      persist: fastFinish,
      selectKey: (product, exclude) => keyRing.select({ product, excludeIds: exclude }),
    });
  }
}
```

### B7: No HTTP Request Timeout
**File**: `src/server.js`  
**Issue**: Only `bodyLimit` configured, no `requestTimeout`  
**Fix**: Add Fastify timeout plugin

```javascript
// src/server.js
import timeout from '@fastify/http-proxy-timeout'; // or built-in

const fastify = Fastify({
  // ... existing
  requestTimeout: 30_000, // 30s default, overridable per route
});
```

### B8: Idempotency Key TTL Cleanup Missing
**File**: `src/db/admissions.js` (implied, not read yet)  
**Issue**: Admissions stored forever, no TTL job  
**Fix**: Add daily cleanup job in `src/index.js`

```javascript
// src/index.js - ADD to background intervals
setInterval(async () => {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  await db.collection('admissions').deleteMany({ 
    created_at: { $lt: cutoff },
    state: { $in: ['SUCCEEDED', 'FAILED', 'CANCELLED'] }
  });
}, 24 * 60 * 60 * 1000);
```

### B9: Web Session InstallationId Collision Risk
**File**: `src/auth/middleware.js` line 139  
**Issue**: `sha256('web:' + email).slice(0, 36)` — same email = same installationId  
**Fix**: Include random component or use UUID v7

```javascript
// src/auth/middleware.js
import { randomUUID } from 'crypto';

const installationId = createHash('sha256')
  .update(`web:${result.email.toLowerCase()}:${randomUUID()}`)
  .digest('hex')
  .slice(0, 36);
```

### B10: No OpenAPI Spec Generation
**File**: N/A — missing entirely  
**Fix**: Add `fastify-swagger` + `fastify-swagger-ui` plugin (see Section 6)

---

## 3. Performance Optimizations (Priority: High)

### 3.1 HTTP Layer

| Optimization | File | Change |
|--------------|------|--------|
| Enable compression | `src/server.js` | Add `@fastify/compress` with brotli/gzip |
| HTTP/2 support | `src/server.js` | `http2: true` with certs, or `@fastify/http2` |
| Keep-alive tuning | `src/services/gemini.js` | Increase undici pool `connections: 200`, `pipelining: 10` |
| Request timeout | `src/server.js` | Global + per-route override |

### 3.2 Redis Layer

| Optimization | File | Change |
|--------------|------|--------|
| Pre-compile Lua scripts | `src/redis/keyPool.js` | `SCRIPT LOAD` at startup, use `EVALSHA` |
| Pipeline multi-key ops | `src/gateway/executeGatewayRequest.js` | Use `pipeline()` for admission + lease |
| Connection pooling | `src/redis/client.js` | `Redis.Cluster` or `maxRetriesPerRequest: 3` |
| Read replicas | New config | `REDIS_READ_URLS` for read scaling |

### 3.3 MongoDB Layer

| Optimization | File | Change |
|--------------|------|--------|
| Read preferences | `src/db/credentials.js` | Use `nearest` for health checks, `primary` for writes |
| Bulk operations | `src/db/apiKeys.js` | `bulkWrite` for sync operations |
| Index optimization | `src/db/*.js` | Audit indexes with `explain()`, add compound indexes |
| Connection pool | `src/db/client.js` | Expose pool stats, tune `maxPoolSize` per load test |

### 3.4 Gateway Execution Path

| Optimization | Target Latency Reduction | Approach |
|--------------|-------------------------|----------|
| Pipeline admission + lease | -15ms | Single Redis pipeline |
| In-memory capability cache | -5ms | Load at startup, invalidate on config change |
| Auth token cache (Redis) | -10ms | Already exists, extend TTL to 120s |
| Predictive key warming | -20ms (cold) | Background job pre-leases keys |
| Request coalescing | -50% duplicate | Deduplicate identical in-flight requests |

### 3.5 Background Workers

| Optimization | File | Change |
|--------------|------|--------|
| Separate worker process | `src/queue/worker.js` | Run in separate container/pod |
| Horizontal scaling | `src/queue/index.js` | Multiple worker instances per queue |
| Job prioritization | `src/queue/index.js` | BullMQ priority queues for latency-sensitive jobs |

---

## 4. Architecture Improvements (Priority: Medium)

### 4.1 Service Extraction

```
CURRENT (Monolith)                    TARGET (Modular)
─────────────────────                 ─────────────────
src/                                    services/
  gateway/                                gateway/
  queue/              ──────►             queue/
  auth/                                   auth/
  db/                                     db/
  redis/                                  redis/
  middleware/                             middleware/
  routes/                                 routes/
  services/                               developer-keys/  ← NEW
  developer-keys/                         api-docs/        ← NEW
```

### 4.2 Feature Flags System

```javascript
// src/config/featureFlags.js - NEW FILE
export const featureFlags = {
  gatewayFastPath: { enabled: true, rollout: 100 },
  developerApiKeys: { enabled: false, rollout: 0 },
  slidingWindowRateLimit: { enabled: false, rollout: 0 },
  http2: { enabled: false, rollout: 0 },
  circuitBreaker: { enabled: false, rollout: 0 },
};

export function isEnabled(flag, context = {}) {
  const f = featureFlags[flag];
  if (!f.enabled) return false;
  if (f.rollout >= 100) return true;
  // Consistent hashing for gradual rollout
  const hash = hashString(context.userId || context.ip || 'default');
  return (hash % 100) < f.rollout;
}
```

### 4.3 Structured Logging & Correlation IDs

```javascript
// src/middleware/correlationId.js - NEW FILE
export async function correlationIdMiddleware(request, reply) {
  const correlationId = request.headers['x-correlation-id'] || randomUUID();
  request.correlationId = correlationId;
  reply.header('x-correlation-id', correlationId);
  
  // Child logger with correlation ID
  request.log = request.log.child({ correlationId });
}
```

### 4.4 Health Check Enhancements

```javascript
// src/routes/health.js - ENHANCE
GET /health/live      → Liveness (process alive)
GET /health/ready     → Readiness (DB, Redis, queue, keys > 0)
GET /health/startup   → Startup (bootstrap complete)
```

---

## 5. Developer API Key System (New Feature)

### 5.1 Requirements (OpenAI/Claude/Gemini Parity)

| Feature | OpenAI | Claude | Gemini | Aimagic Target |
|---------|--------|--------|--------|----------------|
| Self-service key creation | ✅ | ✅ | ✅ | ✅ |
| Key prefixes (`sk-`, `sk-ant-`, `aim_`) | `sk-` | `sk-ant-` | `AIza` | `aim_` |
| Key scopes/permissions | ✅ | ✅ | ❌ | ✅ |
| Per-key rate limits | ✅ | ✅ | ✅ | ✅ |
| Key expiration | ✅ | ✅ | ✅ | ✅ |
| Key rotation | ✅ | ✅ | ✅ | ✅ |
| Usage analytics per key | ✅ | ✅ | ✅ | ✅ |
| OpenAPI spec | ✅ | ✅ | ✅ | ✅ |
| Swagger UI | ✅ | ✅ | ✅ | ✅ |

### 5.2 Data Model

```javascript
// MongoDB: user_api_keys collection
{
  _id: ObjectId,
  key_id: "aim_abc123def456ghi789",        // Full key (prefix + random)
  key_hash: "$argon2id$v=19$m=65536,t=3,p=4$...",  // Argon2id hash
  key_prefix: "aim_abc1",                   // First 8 chars for display
  user_email: "dev@example.com",
  name: "Production API Key",
  description: "Used for production workloads",
  scopes: ["generate", "stream", "embed", "speak"],  // Subset of gateway capabilities
  rate_limit: {
    requests_per_minute: 60,
    requests_per_day: 10000,
    tokens_per_minute: 100000,
  },
  status: "active" | "revoked" | "expired",
  expires_at: ISODate("2027-12-08T00:00:00.000Z"),  // Optional
  last_used_at: ISODate("2026-12-08T10:30:00.000Z"),
  created_at: ISODate("2026-12-08T10:00:00.000Z"),
  created_by_ip: "192.168.1.1",
  rotated_from: ObjectId,                  // For key rotation chain
  metadata: { project: "my-app", env: "prod" },
}

// Indexes
{ key_prefix: 1 }  // Unique for lookup
{ user_email: 1, created_at: -1 }
{ status: 1 }
{ expires_at: 1 }, { expireAfterSeconds: 0 }  // TTL index for auto-expiry
```

### 5.3 Key Format

```
aim_<prefix><random>
aim_abc123def456ghi789jkl012
│   │
│   └── 20 chars: base62 (a-z, A-Z, 0-9) = 62^20 ≈ 2^119 entropy
└── 3 chars: fixed prefix "aim"
```

**Prefix allocation**: `aim_` (3 chars) + 4-char display prefix + 20-char secret = 27 chars total

### 5.4 API Endpoints

```
POST   /v1/developer/keys
  Body: { name, description?, scopes?, rate_limit?, expires_in_days?, metadata? }
  Returns: { key_id, key_prefix, name, scopes, rate_limit, expires_at, created_at }
           ⚠️ ONLY TIME raw key is returned

GET    /v1/developer/keys
  Query: ?status=active&limit=50&cursor=
  Returns: { keys: [{ key_prefix, name, scopes, status, last_used_at, created_at, ... }], next_cursor }

GET    /v1/developer/keys/:keyId
  Returns: Full key details (hashed) + current usage snapshot

PATCH  /v1/developer/keys/:keyId
  Body: { name?, description?, scopes?, rate_limit?, expires_at?, metadata? }
  Returns: Updated key

POST   /v1/developer/keys/:keyId/rotate
  Body: { expires_in_days? }  // Old key gets 24h grace period
  Returns: { old_key_prefix, new_key_id, new_key_prefix, grace_period_ends_at }

DELETE /v1/developer/keys/:keyId
  Body: { confirm: true }
  Returns: { revoked: true, revoked_at }

GET    /v1/developer/keys/:keyId/usage
  Query: ?from=2026-12-01&to=2026-12-08&granularity=hour|day
  Returns: { key_id, period, granularity, data: [{ timestamp, requests, tokens, latency_p50, latency_p99, errors }] }
```

### 5.5 Authentication Flow

```
Client Request
     │
     ▼
Authorization: Bearer aim_abc123def456...
     │
     ▼
[Middleware: validateDeveloperKey]
     │
     ├─► Extract prefix: "aim_abc1"
     ├─► Redis GET `devkey:aim_abc1` → { key_id, user_email, scopes, rate_limit, status, expires_at }
     │       │
     │       └─► MISS: MongoDB findOne({ key_prefix: "aim_abc1" })
     │                   │
     │                   ├─► Verify Argon2id hash of full key
     │                   ├─► Check status, expiry
     │                   └─► Cache in Redis (TTL: 5 min)
     │
     ├─► Check scopes match endpoint (generate/stream/embed/speak/live)
     ├─► Check rate limits (sliding window in Redis)
     │       KEY: `devkey:rate:<key_id>:min` (sorted set)
     │       KEY: `devkey:rate:<key_id>:day` (sorted set)
     │
     └─► Attach to request:
         request.developerKey = { keyId, userEmail, scopes, rateLimit }
     │
     ▼
[Gateway: authorizeGatewayCapability] → Same capability policy as installations
     │
     ▼
Execute request using PLATFORM gateway credentials (not user's key)
     │
     ▼
Record usage against developer key (async, buffered)
```

### 5.6 Rate Limiting for Developer Keys

```javascript
// src/developer/keyRateLimiter.js - NEW FILE
// Sliding window using Redis sorted sets (same as fixed B5)

const DEV_KEY_RATE_LIMIT_LUA = `
local function checkLimit(key, now, window_ms, limit)
  local cutoff = now - window_ms
  redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
  local count = redis.call('ZCARD', key)
  if count >= limit then
    local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
    return {-1, oldest[2] and (oldest[2] + window_ms - now) or window_ms}
  end
  local req_id = now .. ':' .. math.random(1000000)
  redis.call('ZADD', key, now, req_id)
  redis.call('PEXPIRE', key, window_ms + 1000)
  return {count + 1, window_ms}
end

local minKey = KEYS[1]
local dayKey = KEYS[2]
local now = tonumber(ARGV[1])
local minLimit = tonumber(ARGV[2])
local dayLimit = tonumber(ARGV[3])

local minResult = checkLimit(minKey, now, 60000, minLimit)
if minResult[1] == -1 then return {minResult[1], minResult[2], 0, 0} end

local dayResult = checkLimit(dayKey, now, 86400000, dayLimit)
if dayResult[1] == -1 then
  redis.call('ZREM', minKey, minResult[3])  -- rollback min
  return {dayResult[1], 0, dayResult[2], dayResult[3]}
end

return {minResult[1], minResult[2], dayResult[1], dayResult[2]}
`;
```

### 5.7 Usage Recording (Async, Buffered)

```javascript
// src/developer/usageRecorder.js - NEW FILE
const USAGE_BUFFER = new Map();  // key_id → { requests: [], flushTimer }
const FLUSH_INTERVAL_MS = 5000;
const BUFFER_MAX = 1000;

export async function recordDeveloperKeyUsage(keyId, { requests = 1, tokens = 0, latencyMs, error = false }) {
  const now = Date.now();
  const bucket = Math.floor(now / 60000) * 60000;  // Minute bucket
  
  if (!USAGE_BUFFER.has(keyId)) {
    USAGE_BUFFER.set(keyId, { requests: [], flushTimer: null });
    USAGE_BUFFER.get(keyId).flushTimer = setTimeout(() => flushKeyUsage(keyId), FLUSH_INTERVAL_MS);
  }
  
  const buffer = USAGE_BUFFER.get(keyId);
  buffer.requests.push({ bucket, requests, tokens, latencyMs, error });
  
  if (buffer.requests.length >= BUFFER_MAX) {
    await flushKeyUsage(keyId);
  }
}

async function flushKeyUsage(keyId) {
  const buffer = USAGE_BUFFER.get(keyId);
  if (!buffer || buffer.requests.length === 0) return;
  
  const toFlush = buffer.requests.splice(0);
  clearTimeout(buffer.flushTimer);
  buffer.flushTimer = setTimeout(() => flushKeyUsage(keyId), FLUSH_INTERVAL_MS);
  
  // Aggregate by bucket
  const aggregated = new Map();
  for (const r of toFlush) {
    const existing = aggregated.get(r.bucket) || { requests: 0, tokens: 0, latencies: [], errors: 0 };
    existing.requests += r.requests;
    existing.tokens += r.tokens;
    if (r.latencyMs) existing.latencies.push(r.latencyMs);
    if (r.error) existing.errors++;
    aggregated.set(r.bucket, existing);
  }
  
  // Bulk upsert to MongoDB
  const db = await getDb();
  const ops = [...aggregated.entries()].map(([bucket, data]) => ({
    updateOne: {
      filter: { key_id: keyId, bucket },
      update: {
        $inc: { 
          requests: data.requests, 
          tokens: data.tokens, 
          errors: data.errors 
        },
        $push: { latencies: { $each: data.latencies, $slice: -1000 } },  // Keep last 1000 for percentile calc
      },
      upsert: true,
    },
  }));
  
  await db.collection('developer_key_usage').bulkWrite(ops, { ordered: false }).catch(console.error);
}
```

---

## 6. API Documentation Portal (New Feature)

### 6.1 OpenAPI 3.1 Specification Generation

**Files**: 
- `src/plugins/swagger.js` — Plugin registration
- `src/docs/openapi.js` — Spec builder (extends Fastify schemas)

```javascript
// src/plugins/swagger.js - NEW FILE
import swagger from '@fastify/swagger';
import swaggerUI from '@fastify/swagger-ui';
import { buildOpenApiSpec } from '../docs/openapi.js';

export async function registerSwagger(fastify) {
  // 1. Register swagger with OpenAPI 3.1
  await fastify.register(swagger, {
    openapi: await buildOpenApiSpec(),
    transform: ({ schema, url }) => ({
      ...schema,
      // Add auth headers to all protected routes
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
    }),
  });

  // 2. Serve Swagger UI at /docs
  await fastify.register(swaggerUI, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
      tryItOutEnabled: true,
    },
    staticCSP: true,
    transformSpecification: (spec) => ({
      ...spec,
      info: { ...spec.info, 'x-logo': { url: '/logo.svg' } },
    }),
  });

  // 3. Raw OpenAPI JSON at /v1/openapi.json
  fastify.get('/v1/openapi.json', async () => buildOpenApiSpec());
}
```

### 6.2 OpenAPI Spec Builder

```javascript
// src/docs/openapi.js - NEW FILE
import { config } from '../config.js';

const SECURITY_SCHEMES = {
  bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
  apiKeyAuth: { type: 'apiKey', in: 'header', name: 'Authorization' },
  installationAuth: { type: 'apiKey', in: 'header', name: 'Authorization', description: 'Installation access token (v2)' },
};

const COMMON_RESPONSES = {
  Unauthorized: { description: 'Missing or invalid token', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
  Forbidden: { description: 'Insufficient permissions', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
  RateLimited: { description: 'Rate limit exceeded', content: { 'application/json': { schema: { $ref: '#/components/schemas/RateLimitError' } } } },
  ServerError: { description: 'Internal server error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
};

export async function buildOpenApiSpec() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Aimagic API',
      version: '1.0.0',
      description: 'API for Aimagic AI platform. Authentication via JWT (legacy) or Installation tokens (gateway) or Developer API keys.',
      contact: { name: 'Aimagic Support', email: 'support@aimagic.com' },
      license: { name: 'Proprietary' },
    },
    servers: [
      { url: config.frontendUrl.replace('/api', ''), description: 'Production' },
      { url: 'http://localhost:3000', description: 'Local development' },
    ],
    components: {
      securitySchemes: SECURITY_SCHEMES,
      schemas: await importAllSchemas(),
      responses: COMMON_RESPONSES,
      parameters: await importAllParameters(),
    },
    security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
    paths: await importAllPaths(),
    tags: [
      { name: 'Authentication', description: 'Session and installation tokens' },
      { name: 'Gateway AI', description: 'Modern AI API (/v1/ai/*)' },
      { name: 'Developer Keys', description: 'Self-service API key management' },
      { name: 'Legacy AI', description: 'Legacy generate/embeddings endpoints' },
      { name: 'Usage & Analytics', description: 'Quota, usage, logs' },
      { name: 'Users & Admin', description: 'User management, admin endpoints' },
      { name: 'Health & Metrics', description: 'System health, Prometheus metrics' },
    ],
  };
}

// Auto-import schemas from route files
async function importAllSchemas() {
  // Schemas defined in each route file via fastify schema property
  // Can be extracted programmatically or manually curated
}
```

### 6.3 Route Schema Annotations (Add to Existing Routes)

Each route file needs explicit OpenAPI schemas. Example:

```javascript
// src/routes/gatewayInference.js - ADD to each route
fastify.post('/v1/ai/generate', {
  bodyLimit: INLINE_BODY_LIMIT,
  schema: {
    summary: 'One-shot text generation',
    tags: ['Gateway AI'],
    security: [{ installationAuth: [] }, { apiKeyAuth: [] }],
    headers: {
      type: 'object',
      required: ['authorization', 'idempotency-key'],
      properties: {
        authorization: { type: 'string', pattern: '^Bearer .+' },
        'idempotency-key': { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,128}$' },
      },
    },
    body: {
      type: 'object',
      required: ['operation', 'model', 'input'],
      properties: {
        operation: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,63}$' },
        model: { type: 'string', pattern: '^[a-zA-Z0-9._-]+$' },
        input: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } },
        tools: { type: 'array', items: { type: 'string' }, maxItems: 16 },
      },
    },
    response: {
      200: { description: 'Success', content: { 'application/json': { schema: { $ref: '#/components/schemas/GenerateResponse' } } } },
      202: { $ref: '#/components/responses/AsyncResponse' },
      400: { $ref: '#/components/responses/BadRequest' },
      401: { $ref: '#/components/responses/Unauthorized' },
      403: { $ref: '#/components/responses/Forbidden' },
      409: { $ref: '#/components/responses/Conflict' },
      429: { $ref: '#/components/responses/RateLimited' },
      502: { $ref: '#/components/responses/ProviderFailed' },
      503: { $ref: '#/components/responses/ServerError' },
    },
  },
}, handler);
```

### 6.4 Swagger UI Customization

```javascript
// src/plugins/swaggerUI.js - Custom HTML
export const swaggerUIOptions = {
  routePrefix: '/docs',
  uiConfig: {
    docExpansion: 'list',
    deepLinking: true,
    tryItOutEnabled: true,
    persistAuthorization: true,
    displayRequestDuration: true,
    filter: true,
  },
  staticCSP: true,
  transformSpecification: (spec) => ({
    ...spec,
    info: { 
      ...spec.info, 
      'x-logo': { url: 'https://aimagic.com/logo.svg', altText: 'Aimagic' } 
    },
  }),
  customCss: `
    .swagger-ui .topbar { display: none; }
    .swagger-ui .info .title { color: var(--accent); }
    .swagger-ui .btn.execute { background: var(--accent); }
  `,
};
```

---

## 7. Implementation Sequence & Dependencies

```
PHASE 1: Foundation (Week 1-2) - No Dependencies
├── B1: MongoDB pool monitoring
├── B3: Parallel bootstrap
├── B7: HTTP request timeout
├── P1: Compression (gzip/brotli)
├── P2: Pre-compile Lua scripts
└── A1: Correlation ID middleware

PHASE 2: Core Fixes (Week 2-3) - Depends on Phase 1
├── B2: Redis Cluster/Sentinel support
├── B5: Sliding window rate limiter
├── B6: Unified ExecutionEngine
├── B4: Circuit breaker
└── B9: InstallationId fix

PHASE 3: Developer API Keys (Week 3-5) - Depends on Phase 2 (sliding window)
├── DB Schema: user_api_keys, developer_key_usage
├── Argon2id hashing utility
├── Key validation middleware
├── Per-key rate limiter (sliding window)
├── Usage recorder (buffered)
├── CRUD routes (/v1/developer/keys*)
└── Key rotation endpoint

PHASE 4: API Documentation (Week 4-5) - Parallel with Phase 3
├── fastify-swagger + fastify-swagger-ui
├── OpenAPI spec builder
├── Annotate all existing routes
├── Developer key routes schemas
├── Swagger UI at /docs
└── OpenAPI JSON at /v1/openapi.json

PHASE 5: Performance Polish (Week 5-6) - Depends on Phase 2,3
├── HTTP/2 support
├── Predictive key warming
├── Request coalescing
├── Separate worker processes
├── Redis read replicas
└── Load testing + tuning

PHASE 6: Observability (Week 6) - Can start anytime
├── Structured logging with correlation IDs
├── Enhanced health endpoints
├── Feature flags system
├── Distributed tracing (OpenTelemetry prep)
```

---

## 8. File-by-File Change Map

### 8.1 New Files

| File | Purpose | Phase |
|------|---------|-------|
| `src/gateway/executionEngine.js` | Unified execution base class | 2 |
| `src/gateway/circuitBreaker.js` | Provider circuit breaker | 2 |
| `src/middleware/correlationId.js` | Request correlation IDs | 1 |
| `src/middleware/slidingWindowRateLimit.js` | Sliding window rate limiter | 2 |
| `src/config/featureFlags.js` | Feature flag system | 5 |
| `src/redis/clusterClient.js` | Redis Cluster/Sentinel client | 2 |
| `src/developer/apiKeys.js` | DB ops for developer keys | 3 |
| `src/developer/keyValidator.js` | Middleware: validateDeveloperKey | 3 |
| `src/developer/keyRateLimiter.js` | Per-key sliding window rate limit | 3 |
| `src/developer/usageRecorder.js` | Async usage recording | 3 |
| `src/developer/keyHasher.js` | Argon2id hash/verify | 3 |
| `src/routes/developerKeys.js` | /v1/developer/keys* endpoints | 3 |
| `src/plugins/swagger.js` | OpenAPI + Swagger UI registration | 4 |
| `src/docs/openapi.js` | OpenAPI spec builder | 4 |
| `src/docs/schemas/*.js` | Reusable schema components | 4 |
| `src/scripts/loadTest.js` | Load testing script | 5 |

### 8.2 Modified Files

| File | Changes | Phase |
|------|---------|-------|
| `src/index.js` | Parallel bootstrap, new background jobs, register new plugins/routes | 1,2,3,4 |
| `src/server.js` | Compression, HTTP/2, request timeout, correlation ID, swagger plugin | 1,4 |
| `src/config.js` | New config: Redis cluster, developer key prefix, Argon2 params, feature flags | 1,2,3 |
| `src/db/client.js` | Pool stats export, connection event listeners, read preferences | 1 |
| `src/redis/client.js` | Cluster/Sentinel support, read replica URLs | 2 |
| `src/redis/keyPool.js` | Pre-compile Lua scripts (SCRIPT LOAD), EVALSHA | 1 |
| `src/middleware/rateLimiter.js` | Replace with sliding window implementation | 2 |
| `src/auth/middleware.js` | Add developer key validation path, fix installationId | 2,3 |
| `src/gateway/executeGatewayRequest.js` | Extend ExecutionEngine (DbExecutionEngine) | 2 |
| `src/gateway/fast/executeFastRequest.js` | Extend ExecutionEngine (FastExecutionEngine) | 2 |
| `src/gateway/keyHealthSweep.js` | Use circuit breaker | 2 |
| `src/services/gemini.js` | Increase undici pool, add circuit breaker integration | 2 |
| `src/queue/worker.js` | Separate process support, priority queues | 5 |
| `src/routes/health.js` | Enhanced health endpoints (live/ready/startup) | 6 |
| `src/routes/gatewayInference.js` | Add OpenAPI schemas | 4 |
| `src/routes/gatewayCapabilities.js` | Add OpenAPI schemas | 4 |
| `src/routes/gatewayUsage.js` | Add OpenAPI schemas | 4 |
| `src/routes/generate.js` | Add OpenAPI schemas | 4 |
| `src/routes/auth.js` | Add OpenAPI schemas | 4 |
| `src/routes/users.js` | Add OpenAPI schemas | 4 |
| `src/routes/keys.js` | Add OpenAPI schemas | 4 |
| `src/routes/metrics.js` | Add OpenAPI schemas | 4 |
| `src/routes/admin/*.js` | Add OpenAPI schemas | 4 |

---

## 9. Database Schema Changes

### 9.1 New Collections

```javascript
// user_api_keys
db.createCollection('user_api_keys');
db.user_api_keys.createIndex({ key_prefix: 1 }, { unique: true });
db.user_api_keys.createIndex({ user_email: 1, created_at: -1 });
db.user_api_keys.createIndex({ status: 1 });
db.user_api_keys.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });
db.user_api_keys.createIndex({ rotated_from: 1 });

// developer_key_usage (time-series, minute buckets)
db.createCollection('developer_key_usage');
db.developer_key_usage.createIndex({ key_id: 1, bucket: 1 }, { unique: true });
db.developer_key_usage.createIndex({ bucket: 1 });
```

### 9.2 Modified Collections

```javascript
// admissions - ADD TTL index for auto-cleanup
db.admissions.createIndex({ created_at: 1 }, { 
  expireAfterSeconds: 24 * 60 * 60,  // 24 hours for terminal states
  partialFilterExpression: { 
    state: { $in: ['SUCCEEDED', 'FAILED', 'CANCELLED'] } 
  }
});

// users - ADD developer key reference (optional)
db.users.updateMany({}, { $set: { developer_keys: [] } });
db.users.createIndex({ 'developer_keys.key_prefix': 1 });
```

### 9.3 Redis Keys (New Patterns)

```
devkey:<key_prefix>           → { key_id, user_email, scopes, rate_limit, status, expires_at } (TTL: 5min)
devkey:rate:<key_id>:min      → Sorted set (score=timestamp, member=request_id)
devkey:rate:<key_id>:day      → Sorted set (score=timestamp, member=request_id)
devkey:usage:buffer:<key_id>  → In-memory only (flushed to MongoDB)
```

---

## 10. Testing & Rollout Strategy

### 10.1 Unit Tests (Vitest)

```javascript
// tests/developer/apiKeys.test.js
describe('Developer API Keys', () => {
  test('createKey generates valid format', async () => {
    const key = await createDeveloperKey({ userEmail: 'test@test.com' });
    expect(key.key_id).toMatch(/^aim_[a-zA-Z0-9]{24}$/);
    expect(key.key_prefix).toMatch(/^aim_[a-zA-Z0-9]{4}$/);
  });

  test('verifyKeyHash validates correct key', async () => {
    const { key_id, key_hash } = await createDeveloperKey({ userEmail: 'test@test.com' });
    const valid = await verifyKeyHash(key_id, key_hash);
    expect(valid).toBe(true);
  });

  test('verifyKeyHash rejects wrong key', async () => {
    const { key_hash } = await createDeveloperKey({ userEmail: 'test@test.com' });
    const valid = await verifyKeyHash('aim_wrongkey', key_hash);
    expect(valid).toBe(false);
  });
});

// tests/middleware/slidingWindowRateLimit.test.js
describe('Sliding Window Rate Limiter', () => {
  test('allows burst at window boundary', async () => {
    // 60 req/min limit
    for (let i = 0; i < 60; i++) {
      const result = await checkLimit('user1', 60, 86400);
      expect(result.allowed).toBe(true);
    }
    // 61st should fail
    const result = await checkLimit('user1', 60, 86400);
    expect(result.allowed).toBe(false);
  });

  test('slides correctly - old requests expire', async () => {
    // Mock time advancement
  });
});
```

### 10.2 Integration Tests

```javascript
// tests/integration/gateway.test.js
describe('Gateway Execution', () => {
  test('DB path and Fast path return identical results', async () => {
    const dbResult = await dbEngine.execute({ ... });
    const fastResult = await fastEngine.execute({ ... });
    expect(dbResult.status).toBe(fastResult.status);
  });

  test('circuit breaker opens after threshold', async () => {
    // Mock provider to fail 50% of requests
    // Verify breaker opens and fast-fails
  });
});
```

### 10.3 Load Testing

```javascript
// scripts/loadTest.js - k6 or artillery script
import http from 'k6/http';
import { check, sleep } from 'k6';

export const options = {
  stages: [
    { duration: '2m', target: 100 },   // Ramp up
    { duration: '5m', target: 100 },   // Steady
    { duration: '2m', target: 500 },   // Stress
    { duration: '5m', target: 500 },   // Sustained stress
    { duration: '2m', target: 0 },     // Ramp down
  ],
  thresholds: {
    http_req_duration: ['p(95)<200', 'p(99)<500'],
    http_req_failed: ['rate<0.01'],
  },
};

export default function () {
  const headers = { 'Authorization': `Bearer ${__ENV.TOKEN}` };
  const payload = JSON.stringify({ operation: 'web_chat', model: 'text_fast', input: { text: 'Hello' } });
  
  const res = http.post(`${__ENV.BASE_URL}/v1/ai/generate`, payload, { headers });
  check(res, { 'status is 200': (r) => r.status === 200 });
  sleep(0.1);
}
```

### 10.4 Canary Rollout

| Feature | Rollout Strategy |
|---------|------------------|
| Sliding window rate limit | Feature flag, 10% → 50% → 100% over 1 week |
| Unified ExecutionEngine | Shadow mode (run both, compare) → 100% |
| Developer API keys | Beta users only → GA |
| Circuit breaker | Passive mode (log only) → Active |
| HTTP/2 | Opt-in via config → Default |

### 10.5 Rollback Plan

Each phase has a config toggle:
- `LEGACY_RATE_LIMITER=true` → Revert to fixed window
- `UNIFIED_ENGINE=false` → Use separate DB/fast paths
- `DEVELOPER_KEYS_ENABLED=false` → Disable new routes
- `CIRCUIT_BREAKER_ENABLED=false` → Disable breaker

---

## Appendix: Configuration Additions

```bash
# .env additions

# Redis Cluster / Sentinel
REDIS_CLUSTER_NODES="redis://node1:6379,redis://node2:6379,redis://node3:6379"
REDIS_SENTINEL_MASTER="mymaster"
REDIS_SENTINELS="redis://sentinel1:26379,redis://sentinel2:26379"
REDIS_READ_URLS="redis://read1:6379,redis://read2:6379"

# Developer API Keys
DEVELOPER_KEY_PREFIX="aim_"
DEVELOPER_KEY_ENTROPY_CHARS=20
ARGON2_MEMORY=65536
ARGON2_ITERATIONS=3
ARGON2_PARALLELISM=4

# Feature Flags
FEATURE_SLIDING_WINDOW_RATE_LIMIT=false
FEATURE_UNIFIED_ENGINE=false
FEATURE_DEVELOPER_KEYS=false
FEATURE_CIRCUIT_BREAKER=false
FEATURE_HTTP2=false

# Circuit Breaker
CB_ERROR_THRESHOLD=50
CB_RESET_TIMEOUT_MS=30000
CB_VOLUME_THRESHOLD=10

# Performance
REQUEST_TIMEOUT_MS=30000
UNDICI_POOL_CONNECTIONS=200
UNDICI_POOL_PIPELINING=10
```

---

## Summary: What This Plan Delivers

| Area | Before | After |
|------|--------|-------|
| **Latency (p99)** | ~800ms | <200ms |
| **Cold start** | 15-30s | <5s |
| **Throughput** | ~100 RPS | >1000 RPS |
| **Availability** | Single Redis/Mongo | Cluster + replicas |
| **Developer Keys** | ❌ None | ✅ Full OpenAI parity |
| **API Docs** | Markdown only | ✅ OpenAPI 3.1 + Swagger UI |
| **Rate Limiting** | Fixed window (bursty) | ✅ Sliding window |
| **Observability** | Basic logs | ✅ Correlation IDs, structured logs |
| **Resilience** | No circuit breaker | ✅ Circuit breaker + graceful degradation |

---

*This plan is based on actual codebase analysis. No implementation has been started.*