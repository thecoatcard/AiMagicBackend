# Backend production-readiness assessment

**Assessment: ready for deployment within the verified scope, subject to the deployment requirements and residual risks below.** All 990 automated tests passed. One configured credential completed real inference and six more passed the catalog check. Sixteen environment entries returned HTTP 401. MongoDB stores eligibility separately from lifecycle state. All sixteen have `quarantined: true`, which excludes them from gateway selection even though their lifecycle state is active. The primary legacy Redis pool contained seven slots, with zero matches for the sixteen rejected entries.

## Scope and statistics

- 126 runtime JavaScript modules and 9 operational scripts were included in the static check. Fastify registered 139 method/path pairs including preflight. The Live socket upgrade is separate. The audit inventory groups these operations into seven functional areas.
- Twenty internal issue groups were repaired: 11 high, 8 medium and 1 low. The suspected active-pool exposure was resolved by checking the full eligibility predicate. The dependency group initially contained six high and three moderate package findings.
- Normal login now avoids unnecessary referral-code lookups. Batch submission uses BullMQ bulk enqueue. These are implementation changes. No production throughput improvement was measured.

## Verification evidence

| Check | Result |
|---|---|
| Baseline | 931 passed, 24 skipped without service fixtures |
| First real-store run | Three failures exposed fixture contamination and incorrect retention expectations |
| Final suite | 990 passed, zero failures or skips across 115 files. Net increase of 35 tests over baseline discovery |
| Persistence | Disposable MongoDB 7 and two independent Redis 7 instances. Exercised fencing, deduplication, quota recovery, retention and concurrent account updates |
| Normal user workflow | Local OTP mail stub, login, profile, referrals, ticket list, logout and subsequent HTTP 401 |
| Real application gateway | Fastify, v2 installation token, encrypted fixture credential, real MongoDB, Redis and Gemini. Generate and embed returned 200 and durable status SUCCEEDED. A separate transient provider 503 produced a 502 with durable status FAILED |
| Provider adapters | Generation returned a candidate. Streaming returned candidate data after a first timeout. Embedding returned 3,072 dimensions. Both Live setup profiles were acknowledged |
| Email | Configured email service accepted one labeled test message for the configured owner with HTTP 200. Inbox receipt was not independently observed |
| Container | Production image built with Node 22 Alpine. Non-root UID 1000, deep health returned healthy MongoDB and Redis, protected route returned 401 without credentials and SIGTERM exited 0 |
| Dependency and static checks | Production npm audit found zero advisories. Compose configuration, ESLint undefined-name and const-assignment checks and git diff --check were exercised. No dedicated lint, typecheck or JS compilation script is defined |

## Remaining risks and deployment requirements

1. Retire stale environment entries during the normal secret-rotation window. A fresh installation may seed from that list. Existing environment values and deployed data were preserved. A catalog response does not establish inference quota. The configured MongoDB and primary Redis both answered read-only ping checks.
2. Ambiguous batch submission returns HTTP 202 and a pollable batch ID. MongoDB and Redis do not share a transaction. Lost acknowledgments may leave reserved quota. Ambiguous file writes may leave unreferenced blobs.
3. Referral accounting spans documents on standalone MongoDB. Conditional debits prevent concurrent overspending. A process crash between debit and credit may still require reconciliation. Historical gateway attempts lacking usage evidence also require operator review.
4. Configure GRAFANA_ADMIN_PASSWORD and PROMETHEUS_SCRAPE_TOKEN before using the updated Compose file. The SheetJS lock entry requires access to the vendor CDN during a clean install. Monitoring image tags remain floating.
5. Production-size load, long-running Live audio/video traffic, multi-process crash recovery and restoration of production-size backups remain unverified. No deployment or historical-data remediation was performed.

## Supporting records

- [Architecture and feature inventory](BACKEND_AUDIT.md)
- [Issue tracker](BUG_TRACKER.md)
- [Route and test evidence](BACKEND_TEST_COVERAGE.md)

## Cleanup

The audit app container, three temporary database/cache containers, their anonymous volumes, isolated Docker network, local audit image tag and named temporary test logs were removed. The configured external MongoDB and Redis received read-only checks. The provider calls and accepted test email are external side effects. The audit did not deploy the application or delete existing data.

A read-only rerun of the application's own health probe checked all 23 configured credentials. The catalog accepted seven. The probe classified sixteen as invalid, with zero inconclusive results. Its write callback was replaced by a no-op for this check.

## Follow-up client integration audit

A later audit of the four shipping clients corrected three server-side contracts. User/key/alert route handlers now consume Fastify's decoded path parameters once. External tool downloads now use the Fastify 5 redirect signature and validate the target scheme. Ticket responses omit internal notes for basic users. Tool-list test fixtures also use the real paginated response shape. These changes passed a subsequent full backend run of 995 tests across 115 files against disposable MongoDB and Redis. The original audit totals above describe the earlier baseline.

The actual clients for web, Flow, Dictation and Interview each completed a separate real Gemini generation through Fastify with a durable success and observed usage. Ordinary client credentials and existing database records were excluded from these fixtures.
