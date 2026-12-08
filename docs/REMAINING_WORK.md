# AiMagic Backend: What Is Left (2026-12-08)

Status after PR #1 (`perf/quick-wins-high-bugs`). Section letters and numbers refer to
`docs/OPTIMIZATION_AND_DEVELOPER_API_PLAN.md`.

## Done in PR #1

## Developer API phase 1 (private beta) built

- **D0 to D14 implemented** on the `feat/developer-api` branch; deployment and public launch remain pending.
- Backend supports private beta keys, inference, usage, admin controls and public OpenAPI/guide downloads. The frontend developer console is tracked on `feat/developers`.
- Render now has `DEVELOPER_API_ENABLED=true`, a generated stable `DEVELOPER_KEY_PEPPER`, and `DEVELOPER_API_PUBLIC=false` staged for the next deploy; no deploy was triggered.
- The owner can pause the API beta at runtime in System Control. Public access stays environment-locked until Phase 3, Phase 4, and the Gemini terms check are complete.
- Review and select production limits in `src/developer/limits.js` before inviting beta accounts.
- Public launch still requires phases 3 and 4, a Gemini API terms check, and owner-selected limit values.

- **Bugs fixed:** A1 (persist worker batching, no stream trimming), A2 (fast path quota is failover-safe and recovered), A6 (legacy key pool rotation), A7 (batch retry amplification).
- **Phase 2 quick wins:**
  - JSON logs in production.
  - 5 s cache for the maintenance and generation flags.
  - EVALSHA plus auto-pipelining.
  - 1 MiB default body limit.
- **Follow-ups from the final review:**
  - The persist worker follows a failover.
  - The quota check runs at startup.
- **Additional fixes on the current branch:** Live setup retries another free key after a lease race (A5), and HTTP gateway execution carries one fast-path decision through key selection and dispatch (A11).
- **Small cleanup:** `pino-pretty` is now a dev dependency, and restoring system config from MongoDB clears cached flags.

## Left, in recommended order

| # | Item | Size | Depends on | Notes |
|---|---|---|---|---|
| 2 | Owner sets premium API limit values (E1, D5) | decision | none | Placeholders live in one file (`src/developer/limits.js`) in item 1. |
| 3 | Check Gemini API terms for resale through rotated keys (D12) | decision | none | Required before public launch, not before the beta. |
| 4 | Phase 0: measure (benchmarks for gateway, fast path, live) | 1 day | none | Proves the targets in C. |
| 5 | Phase 2 deferred: verify the JWT once, a 15 s session/user cache, an in-memory rate-limit cache plus a batched usage `$inc` | 2 days | the uncommitted auth work being committed | Touches `src/auth/*` and `src/middleware/rateLimiter.js`. |
| 6 | A4: one idempotency store (Redis 24 h vs a permanent MongoDB unique index) | 2 to 3 days | none | Blocks item 7. |
| 7 | Phase 3: fast path as the default for all HTTP gateway calls | 3 to 5 days | item 6 | Required before the developer API leaves beta (D12). |
| 8 | Phase 4: key scheduler with per-product shares (replaces exclusive leases, B2, A3, A8) | 1 to 2 weeks | item 7 | Required before the developer API leaves beta (D12). |
| 9 | Recovery ceiling: aggregate fast rows per scope in `listActiveQuotaReservations` | 1 day | none | Today recovery fails closed above 100,000 rows, about 28 requests/s sustained. |
| 10 | Quota restore keeps the larger of the existing and recovered counter | 0.5 day | none | Stops each deploy from dropping fast admits that are not yet persisted. |
| 11 | Gated Redis tests: one db per suite or serial runs; fix "keeps the replay marker…" | 0.5 day | none | That test fails on main too. |
| 12 | Phase 5: Live setup fallback to another key (A5), pre-connect | 2 to 4 days | none | |
| 13 | A9: leader lock for scheduled jobs | 1 day | none | Needed before running more than one instance. |
| 14 | A10, A11, A12: `model_used`, single fast path flag read, IST daily window | 1 day | none | Low severity. |
| 15 | Phase 6: retire the legacy stack | 1 week | items 7 and 8 | |
| 16 | Phase 7: process split and scale-out | 3 to 5 days | item 13 | |
| 17 | Phase 1: region move and paid instance (E4) | owner decision | none | Largest single latency win (B1). |
| 18 | Developer API phase 2: `aimagic-pro`, `/audio/speech`, function calling, IP allowlist, daily usage rollup | 1 to 2 weeks | item 1 | |
| 19 | Small tidy-ups: move `pino-pretty` to devDependencies, invalidate the flag cache in `loadSystemConfigFromDb` | 0.5 day | none | |

## Before deploying PR #1

- Set `JWT_SECRET` in the deploy environment and in the `.env` used by docker-compose. The image now runs with `NODE_ENV=production` and refuses to start without it.
- Watch `gateway_persist_backlog` after deploy.
