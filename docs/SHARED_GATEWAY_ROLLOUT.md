# Shared gateway pool and hourly account caps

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

Plan the Live and legacy rollout separately. It needs explicit rules for how voice session reservations and legacy requests count.

## Local HTTP smoke test

On dedicated local fixtures, set `GATEWAY_TEST_REDIS_URL` to a Redis 7 loopback URL ending in `/9` and `GATEWAY_SHARED_TEST_MONGO_URL` to a MongoDB loopback URL with its port. Run:

```sh
npx vitest run tests/integration/sharedGatewayHttp.integration.test.js
```

The test clears fixture Redis database 9 and drops its randomly named MongoDB database. It exercises the app and API HTTP handlers with real quota counters, durable admissions, encrypted test credentials, and a simulated provider response. Use the production pilot to verify actual provider responses after the shadow window.
