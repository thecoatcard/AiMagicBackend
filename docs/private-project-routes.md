# Private project workspace adapter: not ready to mount

This experiment adds an **unmounted, default-off** Fastify adapter for exactly `GET /v1/workspaces/projects` and `POST /v1/workspaces/projects`. No startup/config, login, session refresh, public route, frontend, or workspace memory route is changed. No migration, archive, restore, invitations, or sharing is included. Neither endpoint chooses a project for Chat or accepts a project ID or account selector. POST accepts only a bounded JSON `displayName`; both responses contain only private project metadata and are not cacheable.

## Release blocker: trusted immutable user generation

At the prototype base `47e2c81ca6032d3039526e1e1027b3509cbee1b4`:

- `src/auth/v2Session.js:12–21` signs the email and installation ID; `src/db/installations.js:28–40` stores that installation's account email, not the users collection's immutable ID. `src/auth/middleware.js:64–75` returns the v2 session with that email and installation ID.
- `src/db/users.js:116–119` resolves user metadata from email and excludes `_id`; `src/db/users.js:438–443` deletes the account document by email. Email can identify different account generations; a verified installation's email must not be rebound to whichever account currently owns that address.
- `src/routes/auth.js:358–420` returns a legacy session after OTP verification, then `src/routes/auth.js:69–89` exchanges it for a web installation. An immutable binding obtained only by looking up email at this second step is too late; a binding needs to survive from the trusted initial sign-in across the exchange and refresh.

The adapter therefore requires a **server-issued immutable** Mongo `ObjectId` in `installations.project_account_id`. It compares the exact verified web installation, its active state, and original immutable user ID + email + active status using uncached reads. An unbound existing installation intentionally fails closed; no email fallback, normalization guess, timestamp inference, or backfill. If an account changes concurrently after the read, the resolved grant still carries only the original immutable ID; it cannot become a grant to its replacement. Durable cleanup of orphaned project metadata is a later lifecycle concern.

Before mounting either route:

1. Build a separately reviewed opt-in issuance path using a verified fresh sign-in result bound to the original canonical Mongo account ID. Do not upgrade an older unbound credential or issue a project grant from email alone. Preserve the exact ID across installation registration and refresh, with deletion/replacement races tested at each stage. Do not change native product semantics.
2. Audit every writer/revocation path for trusted write-once binding semantics and test that forged or stale client claims, unbound tokens, session replacement, deleted/recreated accounts, revoke/blocked/support sessions and native installs cannot acquire a new account's grant. Do not expose the field in HTTP request/response schemas or add a fallback for users with existing installs.
3. Wire the adapter's strict default-off registration, prepared reader/writer and bootstrap readiness only after issuance is available. Keep generic BFF workspace path denial; review a dedicated allowlisted browser adapter separately. Confirm production index/schema readiness in a disposable replica-set rollout exercise and add a project-specific request abuse budget before any endpoint rollout.

## Evidence

The default tests exercise absence of routes and the non-rebinding invariant even when a synthetic storage response contains a replacement account sharing the same email. The gated integration suite signs real legacy and v2 credentials with actual auth middleware and disposable Redis/Mongo, then explicitly seeds only synthetic trusted bindings to exercise the route contract. Seeding is a fixture, not an issuance implementation. No OTP or refresh coverage is claimed.

To run the integration test, use only dedicated unauthenticated Redis/Mongo bound to loopback and a fresh random-name database `private_project_route_test_<32 lowercase hex>`. Set test-only `PROJECT_ROUTE_SMOKE=true`, `MONGODB_URI`, `MONGODB_NAME`, `REDIS_URL`, and freshly generated `JWT_SECRET` and `WEB_BFF_SHARED_SECRET`, then run `npx --no-install vitest run tests/routes/private-project-routes-mongo.test.js`. Never target a real or shared database; the test drops the synthetic DB at the end. All secrets are process-local and never logged.
