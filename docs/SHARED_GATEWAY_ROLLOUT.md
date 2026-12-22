# Shared gateway pool and hourly account caps

## Scope on 14 December 2026 · `4639a0e`

Coatcard voice uses `coatcard_live` with `live_voice` and no tools. Its availability check creates no lease. Exclude that probe, Live sessions and legacy generation from shared HTTP admission comparisons. Use a Flow HTTP request and a Developer API request on the same account to test cross-product accounting. Confirm the active mode on each instance before interpreting counters.

The first rollout covers Developer API chat and embeddings and standard app inference on `/v1/ai`. Live voice and legacy inference keep their current routes and quota policies for this rollout.

## Modes

| `GATEWAY_SHARED_POOL_MODE` | Hourly enforcement | Provider leases |
| --- | --- | --- |
| `off` (default) | Existing product and installation limits | Existing behavior |
| `shadow` | Existing limits enforced while shared account use is recorded | Existing behavior |
| `enforce` | Shared account request and token caps, with product and installation concurrency unchanged | The same durable credential lease for API and standard app inference |

The shared balance resets at the top of each UTC hour and counts admitted requests and estimated tokens. The defaults are 600 requests and 2,000,000 tokens. The existing owner settings apply to both standard app and API inference in enforce mode. Explicit overrides carry over. Each cap can be disabled separately while usage continues to accrue.

Redis determines the hour that gets charged. When a request reaches Redis after the hour recorded in its pending journal entry, admission retries in the Redis hour before it changes either counter. Recovery uses the recorded hour, including when the app clock and Redis clock disagree.

Provider inventory remains in the encrypted credential store. New gateway keys can serve every product. Product capability checks still control which operations and models a session can use.

## First rollout checks

1. Confirm that every intended provider credential is active and assigned to the participating products. Compare current owner cap overrides with the agreed shared defaults.
2. Enable shadow on every gateway instance. Observe a full hour of shadow traffic. Check counts for a beta account that uses the API and at least two app installations. Compare successful requests and admitted token reservations against the shared balance.
3. Test an interrupted connection, a retried request, and a Redis failover in staging. Confirm that usage and concurrency recover without admitting the same request twice, then compare provider selection latency with the current path.
4. Switch to enforce together across instances. Test authenticated chat and embeddings plus a standard app request on the same account. Verify both independent caps, burst protection, a separate account’s balance, and the next UTC hour reset. Monitor quota rejections, provider availability, and app latency.
5. If enforcement causes a regression, switch back to shadow. The old counters continue to accrue during enforcement so rollback does not start those balances at zero.

## Verify shadow accounting

In Render, confirm the deployed commit and set `GATEWAY_SHARED_POOL_MODE=shadow`. Record the deployment time after every instance reports `sharedPoolMode: "shadow"` in its bootstrap log. Observe one complete UTC hour after that point so the starting balance is known. Take the final reading before the Redis key expires at the next hour boundary.

On an authenticated Redis connection, read the owner overrides without changing them:

```text
HMGET system:config developer_api_hourly_requests developer_api_hourly_requests_enabled developer_api_hourly_tokens developer_api_hourly_tokens_enabled
```

Missing values use the defaults for the active mode. A stored `0` in an enabled field disables that cap. Leave any explicit overrides in place until the owner has reviewed them.

For the pilot account, form the Redis key by appending `encodeURIComponent(email.toLowerCase())` to `gateway:quota:account:v1:`. Read the key with `GET` before and after each API chat, API embedding, and standard app request. The value contains three comma-separated numbers in order: UTC hour bucket, admitted requests, and reserved tokens. Each admitted request should add one request and its reserved token units. Check one second installation and a different account. An idempotent retry should leave the first account's balance unchanged. Use the same checks after enforcement and record the HTTP status and request ID for any unexpected refusal.

Plan the Live and legacy rollout separately. It needs explicit rules for how voice session reservations and legacy requests count.

## Local HTTP smoke test

On dedicated local fixtures, set `GATEWAY_TEST_REDIS_URL` to a Redis 7 loopback URL ending in `/9` and `GATEWAY_SHARED_TEST_MONGO_URL` to a MongoDB loopback URL with its port. Run:

```sh
npx vitest run tests/integration/sharedGatewayHttp.integration.test.js
```

The test clears fixture Redis database 9 and drops its randomly named MongoDB database. It exercises the app and API HTTP handlers with real quota counters, durable admissions, encrypted test credentials, and a simulated provider response. Use the production pilot to verify actual provider responses after the shadow window.

### Admin gateway usage: account pages

`GET /v1/admin/ai/usage` keeps `limit` for recent attempt events. `user_limit` sets the independent `by_user` page size (1–100, default 100). Accounts are ordered by logical request count descending, then by email ascending; the existing unattributed group is retained. The `by_user_page` object reports the total grouped rows in the selected scope, `has_more`, and the opaque `next_cursor` (null at the end). To continue, send `user_cursor` with the previous response's `from` and `to` and the same product/email filters. An invalid or mismatched cursor returns 400. The half-open time window is fixed across pages, but not a database snapshot: late arrivals may change counts and ordering.

Recent attempt rows navigate independently: event page size still uses the existing `limit` (default 50, max 200), and `recent_events_page` returns `has_more` and an opaque nullable `next_cursor`. Send it as `event_cursor` with the same explicit dates and filters. You may also retain `user_cursor` without moving the account page. Attempt order is newest occurrence first, then descending event id for ties. Each event page probes at most one row beyond its requested size; it does not provide a separate total.

### Owner gateway health signal

For owners, `GET /v1/admin/health` reports `gateway_failure_rate` with a `durably_recorded` source. This is the number of failed logical requests recorded in the gateway ledger during the last rolling five minutes, not a count of provider retries. It can lag unflushed fast or live writes and excludes requests that did not reach the ledger. Zero means the read found no qualifying failures; null means the probe was unavailable. This signal and the legacy failure count are each compared with the existing threshold rather than added. It does not change scheduled failure-alert emails.

### Coatcard native Live enrollment

Coatcard Live stays off unless both `GATEWAY_LIVE_ENABLED=true` and `GATEWAY_COATCARD_LIVE_ENABLED=true` are set in the deployment. An existing eligible credential must already be scoped to Coatcard. The authenticated `/auth/v2/coatcard/live/availability` endpoint returns a readiness boolean without acquiring a lease or creating an installation. Enrollment with `product: coatcard` and `purpose: coatcard_live` repeats that check before replacing an installation. A check does not reserve capacity or guarantee a future provider session. `maya_chat` is declared only for Coatcard sessions that explicitly request it; desktop permissions remain in charge of actions.
