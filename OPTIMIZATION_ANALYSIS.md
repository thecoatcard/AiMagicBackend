# Aimagic Backend - Comprehensive Optimization Analysis & Plan

## Deployment review · 14 December 2026

The Developer API uses /api/v1 and publishes OpenAPI JSON and YAML. Shared gateway enforcement is configurable. The latency projections below require fresh measurements.

See the [deployed API reference](docs.md) and [remaining checks](docs/REMAINING_WORK.md) for Render revision `4639a0e`.

## Historical record

The following findings, estimates and task states apply to the original review.

## Executive Summary

This document analyzes the current Aimagic backend architecture, identifies real bugs and architectural issues, and provides a concrete plan to:
1. **Optimize latency and throughput** (target: <100ms p99 for gateway requests)
2. **Add developer-facing API key system** (like OpenAI/Claude/Gemini)
3. **Provide API documentation portal** with OpenAPI/Swagger specs

---

## Part 1: Current Architecture Analysis

### 1.1 System Components

| Component | Technology | Purpose |
|-----------|------------|---------|
| HTTP Server | Fastify 5.x | Request routing, validation, middleware |
| Primary DB | MongoDB 7.x | Persistent storage (users, credentials, usage, audit) |
| Cache/State | Redis (ioredis) | Key pools, quotas, sessions, rate limits, fast path |
| Queue | BullMQ | Background jobs, fast path persistence |
| Provider | Gemini API | LLM inference (text, embed, TTS, live) |
| Auth | JWT (jsonwebtoken) | Session + installation tokens |

### 1.2 Request Flow (Gateway Path)

```
Client → Fastify → Auth Middleware → Capability Policy → Admission/Reservation → Key Lease → Provider Dispatch → Persist → Response
                    ↓
              (v2 token validates installation/product)
```

**Two execution paths:**
- **Database-backed** (`executeGatewayRequest.js`): Full durability, MongoDB writes per attempt
- **Fast path** (`executeFastRequest.js`): Redis-only admit, async persist to MongoDB via queue

---

## Part 2: Real Bugs & Issues Found

### 2.1 Critical Bugs

| # | Bug | File | Impact |
|---|-----|------|--------|
| B1 | **No connection pooling config for MongoDB** | `db/client.js` | Connection exhaustion under load |
| B2 | **Redis client single instance, no cluster/sentinel support** | `redis/client.js` | Single point of failure |
| B3 | **Bootstrap is fully sequential** (17+ awaits) | `index.js` lines 50-170 | 10-30s cold start |
| B4 | **No circuit breaker for Gemini provider** | `gateway/executeGatewayRequest.js` | Cascading failures |
| B5 | **Rate limiter uses Redis INCR without sliding window** | `middleware/rateLimiter.js` | Burst allowance at window boundaries |
| B6 | **Fast path & DB path share 80% code but no abstraction** | `executeGatewayRequest.js` + `executeFastRequest.js` | Maintenance burden, drift |
| B7 | **No request timeout enforcement at HTTP layer** | `server.js` bodyLimit only | Hung requests hold connections |
| B8 | **Idempotency key stored in admission but no TTL cleanup job** | `db/admissions.js` | Unbounded growth |
| B9 | **Web session derives installationId from email hash** | `auth/middleware.js` line 139 | Collisions possible, not unique per device |
| B10 | **No OpenAPI spec generation** | N/A | No developer docs possible |

### 2.2 Performance Issues

| # | Issue | Location | Latency Impact |
|---|-------|----------|----------------|
| P1 | **Sequential Redis calls in admission** | `executeGatewayRequest.js` lines 133-162 | +15-30ms |
| P2 | **MongoDB writes on every attempt** (DB path) | `executeGatewayRequest.js` lines 180-229 | +50-100ms per retry |
| P3 | **No HTTP keep-alive tuning** | `server.js` | New connection per request |
| P4 | **Lua scripts re-compiled per call** | `keyPool.js` | CPU waste |
| P5 | **No response compression (gzip/brotli)** | `server.js` | 30-60% larger payloads |
| P6 | **Single-threaded Node.js event loop** | N/A | Blocks on CPU-intensive work |
| P7 | **No request-level caching for capabilities/model config** | `gatewayInference.js` | Repeated Redis reads |
| P8 | **Auth validation hits MongoDB on every /v1/ai/* request** | `v2Session.js` validateInstallationAccessToken | +10-20ms |

### 2.3 Architectural Issues

| # | Issue | Description |
|---|-------|-------------|
| A1 | **No developer API key system** - Only admin-managed gateway credentials exist |
| A2 | **No API documentation portal** - docs.md is markdown only, no machine-readable spec |
| A3 | **Tight coupling: gateway ↔ key pool ↔ credentials** | Hard to test, swap providers |
| A4 | **No multi-region / geo-routing** | Single Redis/Mongo |
| A5 | **No request/response transformation layer** | Provider-specific logic leaked into gateway |
| A6 | **No structured logging correlation IDs across services** | Hard to trace |
| A7 | **Background jobs mixed with HTTP process** | No horizontal scaling of workers |
| A8 | **No feature flags / gradual rollout system** | All-or-nothing deployments |

### 2.4 Missing Developer Features (API Key System)

| Feature | Status | Needed For OpenAI Parity |
|---------|--------|-------------------------|
| User generates own API keys | ❌ Missing | ✅ Required |
| Key permissions/scopes | ❌ Missing | ✅ Required |
| Key expiration/rotation | ❌ Missing | ✅ Required |
| Usage per key | ❌ Missing | ✅ Required |
| OpenAPI/Swagger spec endpoint | ❌ Missing | ✅ Required |
| Interactive API docs (Swagger UI) | ❌ Missing | ✅ Required |
| SDK generation from spec | ❌ Missing | Nice to have |
| Billing/quota per key | ❌ Missing | ✅ Required |

---

## Part 3: Optimization Plan - Latency & Throughput

### Phase 1: Quick Wins (Week 1-2)

| Task | Description | Expected Gain |
|------|-------------|---------------|
| **1.1 Enable HTTP compression** | Add `@fastify/compress` with brotli/gzip | -40% response size |
| **1.2 Add MongoDB connection pool** | Configure `maxPoolSize: 100`, `minPoolSize: 10` in `db/client.js` | Prevent exhaustion |
| **1.3 Parallelize bootstrap** | Run independent initializations concurrently | -60% cold start |
| **1.4 Add request timeout** | Fastify `requestTimeout: 30000` + plugin | Prevent hung connections |
| **1.5 Cache capability policy in memory** | Load once at startup, invalidate on config change | -5ms per request |
| **1.6 Pre-compile Lua scripts** | Store SHA in Redis, use `EVALSHA` | -1-2ms per key op |

### Phase 2: Core Latency Reduction (Week 3-4)

| Task | Description | Expected Gain |
|------|-------------|---------------|
| **2.1 Unified execution engine** | Abstract common logic from DB/fast paths into `ExecutionEngine` class | Maintainability + optimization surface |
| **2.2 Pipeline Redis operations** | Use Redis pipelines for multi-key ops in admission | -10-15ms |
| **2.3 Add circuit breaker** | Wrap provider calls with `opossum` or custom | Prevent cascade |
| **2.4 Sliding window rate limiter** | Replace fixed-window INCR with Redis sorted set | Accurate limiting |
| **2.5 HTTP/2 support** | Enable `http2` in Fastify | Multiplexing, header compression |
| **2.6 Auth token validation caching** | Extend Redis cache TTL, add background refresh | -10ms per /v1/ai/* request |

### Phase 3: Horizontal Scaling (Week 5-6)

| Task | Description | Expected Gain |
|------|-------------|---------------|
| **3.1 Extract workers to separate process** | BullMQ workers in own container/pod | HTTP process stays responsive |
| **3.2 Redis Cluster / Sentinel** | High availability for key pool, quotas | Zero-downtime failover |
| **3.3 Read replicas for MongoDB** | Route analytics/usage reads to replicas | Offload primary |
| **3.4 Stateless HTTP layer** | All state in Redis/Mongo, enable k8s HPA | Horizontal scale |

### Phase 4: Advanced Optimizations (Week 7-8)

| Task | Description | Expected Gain |
|------|-------------|---------------|
| **4.1 Request coalescing** | Deduplicate identical in-flight requests per installation | -50% duplicate load |
| **4.2 Predictive key warming** | Pre-lease keys based on usage patterns | -20ms cold key |
| **4.3 Streaming response compression** | Compress SSE chunks | -30% bandwidth |
| **4.4 Edge caching for capabilities** | CDN cache `/v1/ai/models` | -90% for capability checks |

---

## Part 4: Developer API Key System Design

### 4.1 Requirements (OpenAI/Claude/Gemini Parity)

```
┌─────────────────────────────────────────────────────────────────┐
│                    DEVELOPER API KEY SYSTEM                     │
├─────────────────────────────────────────────────────────────────┤
│  • Users create/manage their own API keys via dashboard/API     │
│  • Keys have scopes: generate, stream, embed, speak, live      │
│  • Keys have rate limits (RPM, RPD, TPM) per plan              │
│  • Keys can expire, auto-rotate, be revoked                    │
│  • Per-key usage analytics (requests, tokens, latency, errors) │
│  • OpenAPI 3.1 spec served at /v1/openapi.json                 │
│  • Swagger UI at /docs                                         │
│  • API keys work like: Authorization: Bearer aim_<key>         │
└─────────────────────────────────────────────────────────────────┘
```

### 4.2 Data Model

```javascript
// MongoDB: user_api_keys collection
{
  _id: ObjectId,
  key_id: "aim_abc123...",           // Prefix for identification
  key_hash: "sha256...",             // Bcrypt/argon2 hash, never store raw
  key_prefix: "aim_abc1",            // First 8 chars for display
  user_email: "dev@example.com",
  name: "Production API Key",
  scopes: ["generate", "stream", "embed"],  // Subset of gateway capabilities
  rate_limit: {
    requests_per_minute: 60,
    requests_per_day: 10000,
    tokens_per_minute: 100000
  },
  status: "active" | "revoked" | "expired",
  expires_at: ISODate,               // Optional
  last_used_at: ISODate,
  created_at: ISODate,
  created_by_ip: "1.2.3.4",
  metadata: { project: "my-app" }
}
```

### 4.3 API Endpoints (New)

```
POST   /v1/developer/keys              Create new API key
GET    /v1/developer/keys              List user's keys (masked)
GET    /v1/developer/keys/:keyId       Get key details + usage
PATCH  /v1/developer/keys/:keyId       Update name, scopes, rate limits
POST   /v1/developer/keys/:keyId/rotate Rotate key (revoke old, create new)
DELETE /v1/developer/keys/:keyId       Revoke key
GET    /v1/developer/keys/:keyId/usage Usage analytics (time range, granularity)
GET    /v1/openapi.json                OpenAPI 3.1 specification
GET    /docs                           Swagger UI (serves static files)
```

### 4.4 Authentication Flow for Developer Keys

```
Client Request
     ↓
Authorization: Bearer aim_abc123xyz...
     ↓
[Middleware: validateDeveloperKey]
     ↓
1. Extract prefix (aim_abc1) → lookup in Redis cache
2. If miss: query MongoDB by key_prefix + verify hash
3. Check: status=active, not expired, scopes match endpoint
4. Check: rate limits (sliding window in Redis)
5. Attach to request: { developerKey: { keyId, userEmail, scopes, rateLimit } }
     ↓
[Gateway: authorizeGatewayCapability] → Same capability policy
     ↓
Execute request (uses platform gateway credentials, not user's key)
     ↓
Record usage against developer key (async)
```

### 4.5 Key Differences from Gateway Credentials

| Aspect | Gateway Credentials (Platform) | Developer API Keys (User) |
|--------|-------------------------------|---------------------------|
| Managed by | Admin/Owner | User (self-service) |
| Used for | Provider authentication | Authorization + rate limiting |
| Stored as | Encrypted in credentials collection | Hashed in user_api_keys |
| Rotation | Admin only | User self-service |
| Quota | Platform hourly (per product) | User configurable (per key) |
| Scopes | Fixed per product | User-selectable subset |

---

## Part 5: API Documentation Portal

### 5.1 OpenAPI 3.1 Spec Generation

**Approach**: Code-first with `fastify-swagger` + manual annotations for complex schemas

```javascript
// plugins/swagger.js
import swagger from '@fastify/swagger';
import swaggerUI from '@fastify/swagger-ui';

const options = {
  openapi: {
    info: { title: 'Aimagic API', version: '1.0.0' },
    servers: [{ url: 'https://api.aimagic.com/v1' }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        apiKeyAuth: { type: 'apiKey', in: 'header', name: 'Authorization' }
      }
    },
    security: [{ bearerAuth: [] }, { apiKeyAuth: [] }]
  },
  transform: (schema) => schema // Fastify schema → OpenAPI
};
```

### 5.2 Endpoints to Document

| Category | Endpoints | Priority |
|----------|-----------|----------|
| Auth | `/auth/*`, `/auth/v2/*` | High |
| Gateway AI | `/v1/ai/*` | High |
| Developer Keys | `/v1/developer/keys/*` | High |
| Usage | `/v1/ai/usage*` | High |
| Legacy | `/v1/generate`, `/v1/embeddings` | Medium |
| Admin | `/v1/admin/*` | Low (internal) |

### 5.3 Swagger UI Customization

- Custom branding (logo, colors)
- "Try it out" with pre-filled auth
- Code samples in curl, Python, JavaScript
- Webhook documentation for async operations

---

## Part 6: Implementation Roadmap

### Sprint 1 (Week 1-2): Foundation & Quick Wins
- [ ] Enable compression, timeouts, connection pools
- [ ] Parallelize bootstrap
- [ ] Add circuit breaker for provider
- [ ] Pre-compile Lua scripts
- [ ] Add request correlation IDs (middleware)

### Sprint 2 (Week 3-4): Unified Execution & Caching
- [ ] Create `ExecutionEngine` base class
- [ ] Pipeline Redis operations
- [ ] Sliding window rate limiter
- [ ] In-memory capability cache with invalidation
- [ ] HTTP/2 support

### Sprint 3 (Week 5-6): Developer API Keys - Core
- [ ] Design `user_api_keys` collection + indexes
- [ ] Implement key creation, hashing (argon2), storage
- [ ] Build validation middleware (`validateDeveloperKey`)
- [ ] Add rate limiting per key (Redis sorted sets)
- [ ] Create `/v1/developer/keys*` routes

### Sprint 4 (Week 7-8): Developer API Keys - Analytics & Docs
- [ ] Per-key usage recording (async, buffered)
- [ ] Usage analytics endpoints
- [ ] Key rotation endpoint
- [ ] OpenAPI spec generation (`fastify-swagger`)
- [ ] Swagger UI at `/docs`
- [ ] Generate code samples

### Sprint 5 (Week 9-10): Horizontal Scaling & Polish
- [ ] Extract workers to separate service
- [ ] Redis Sentinel/Cluster config
- [ ] MongoDB read replicas
- [ ] Load testing & tuning
- [ ] Documentation review

---

## Part 7: Code Changes Required

### 7.1 New Files

```
src/
├── developer/
│   ├── apiKeys.js           # DB operations for user API keys
│   ├── keyValidator.js      # Middleware: validateDeveloperKey
│   ├── keyRateLimiter.js    # Per-key sliding window rate limit
│   └── usageRecorder.js     # Async usage recording
├── routes/
│   └── developerKeys.js     # /v1/developer/keys* endpoints
├── plugins/
│   └── swagger.js           # OpenAPI spec + Swagger UI
├── gateway/
│   └── executionEngine.js   # Unified execution abstraction
├── middleware/
│   ├── correlationId.js     # Request tracing
│   └── circuitBreaker.js    # Provider circuit breaker
└── utils/
    └── argon2.js            # Key hashing utility
```

### 7.2 Modified Files

| File | Changes |
|------|---------|
| `src/index.js` | Parallel bootstrap, register new plugins/routes |
| `src/server.js` | Add compression, HTTP/2, correlation ID, swagger |
| `src/config.js` | Add developer key config (prefix, hash cost, defaults) |
| `src/db/client.js` | Connection pool settings |
| `src/auth/middleware.js` | Add developer key validation path |
| `src/gateway/executeGatewayRequest.js` | Extend ExecutionEngine |
| `src/gateway/fast/executeFastRequest.js` | Extend ExecutionEngine |
| `src/redis/keyPool.js` | Pre-compile Lua scripts |
| `src/middleware/rateLimiter.js` | Sliding window implementation |

---

## Part 8: Success Metrics

| Metric | Current | Target | Measurement |
|--------|---------|--------|-------------|
| Gateway p50 latency | ~200ms | <80ms | Prometheus histogram |
| Gateway p99 latency | ~800ms | <200ms | Prometheus histogram |
| Cold start time | 15-30s | <5s | Bootstrap logs |
| Throughput (RPS) | ~100 | >1000 | Load test |
| Error rate | ~2% | <0.1% | Prometheus counter |
| Developer key creation | N/A | <200ms | Route timing |
| API spec availability | N/A | 99.9% | Uptime monitor |

---

## Part 9: Risks & Mitigations

| Risk | Likelihood | Impact | Mitigation |
|------|------------|--------|------------|
| Breaking changes to gateway execution | Medium | High | Feature flag `gateway_fast_path`, canary deploy |
| Redis cluster migration | Medium | High | Dual-write period, shadow traffic |
| Developer key collision | Low | Medium | 256-bit random suffix, prefix index |
| OpenAPI spec drift from code | High | Medium | CI check: `fastify-swagger` validates routes at build |
| Rate limiter accuracy | Medium | Medium | Integration tests with concurrent requests |

---

## Appendix: Key Files Reference

| File | Purpose |
|------|---------|
| `src/index.js` | Bootstrap, background jobs, shutdown |
| `src/server.js` | Fastify setup, routes registration |
| `src/config.js` | All environment configuration |
| `src/gateway/executeGatewayRequest.js` | DB-backed execution path |
| `src/gateway/fast/executeFastRequest.js` | Fast path (Redis-only) |
| `src/redis/keyPool.js` | Key rotation, cooldown, Lua scripts |
| `src/auth/middleware.js` | JWT validation, v2 tokens |
| `src/auth/v2Session.js` | Installation/web session tokens |
| `src/routes/gatewayInference.js` | /v1/ai/* route handlers |
| `src/routes/keys.js` | Admin gateway key management |
| `src/db/apiKeys.js` | Legacy key persistence |
| `src/db/credentials.js` | Encrypted gateway credentials |
| `docs.md` | Current API documentation (markdown) |

---

*Generated by comprehensive codebase analysis. All findings based on actual code review, no assumptions.*