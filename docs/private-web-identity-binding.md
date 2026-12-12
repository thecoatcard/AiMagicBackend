# Private web identity: isolated issuance and refresh experiment

**Do not wire or deploy this experiment.** It is a separate, explicitly opted-in local helper. Existing sign-in, OTP delivery, public routes, access/refresh exchange, native products, and current user sessions are unchanged. It creates no grants by default.

## Invariant

A private web grant is tied to the exact Mongo `users._id` selected as part of a trusted **fresh** sign-in, and the verified, active web installation that owns that identity. An address alone never authorizes a private grant.

The experimental helper captures a process-local, 60-second, single-use capability after verifying the exact original active account. The capability is an opaque object known only to the helper, not a serialized HTTP payload. After consuming it, the helper rechecks the exact account, mints a new web installation using the real auth library, writes `project_account_id` once on that exact active installation, and rechecks the immutable account before exposing the new synthetic session to its internal caller. No auth field comes from user input. Refresh reads the persisted installation from the existing token lookup, checks the original active account before and after the real rotation, and never changes the binding. Verify rechecks uncached installation/account state after standard v2 verification; an unbound, revoked, native, inactive or replaced account cannot receive a private grant.

A concurrent change may leave metadata under the old ID, but cannot mint a grant as the new account. This experiment cannot guarantee atomicity for ordinary auth. The existing mint library can supersede a prior session before binding succeeds, and a normal refresh family can rotate before a final private postcheck fails. Those side effects occur only with explicitly synthetic users in this experiment; downstream production integration must make publication, rollback, and supersession safe before activation. Never call this helper on existing users or as a migration.

## Before wiring

- The service that confirms **fresh OTP** must provide the canonical ID at the original trusted account selection (not by resolving current email later). A previous fallback OTP, unbound existing refresh families and legacy clients must not gain the private grant. Mixed-case or historical rows that cannot meet exact canonical identity rules stay denied until freshly authenticated through a separately reviewed migration path.
- With the current two-request login→exchange design, replace the process-local demonstration capability with a durable short-lived single-use proof from the trusted server that verified the fresh sign-in, bound to the original user generation and purpose, or make the bind/mint part of the same service transaction. Do not pass the canonical owner from a browser request, mint from an old credential, guess by timestamps, or backfill existing installs from current email.
- Existing sessions continue their original behavior while the private feature is unavailable. UX fallback is explicit fresh sign-in using the new trusted issuance path, not silently granting access or forcing a global sign-out. A fresh installation must never expose the deleted account’s old data. Keep all new identity-bound features off until deployment-safe issuance, refresh/revocation behavior, cleanup, and rollout/backout have been reviewed. Authorization for live PR #5 is unrelated and does not permit deploying this work.

## Verification

The default test asserts no activation and no forged capability. The gated suite uses actual v2 mint, verify and rotation with isolated Mongo and Redis, and synthetic account records (no real OTP). It checks single use, expiry, unbound/revoked rejection, stable identity after refresh, replacement between proof and issuance, and replacement between refresh precheck and final verification. The account-binding write stays on the original installation and never migrates notes or identity.

Run only on disposable services bound to loopback, using `PRIVATE_BINDING_SMOKE=true`, a new `MONGODB_NAME=private_binding_test_<32 lowercase hex>`, `MONGODB_URI`, `REDIS_URL` (no alternatives), and a new local `JWT_SECRET` (at least 32 characters), then `npx --no-install vitest run tests/routes/private-web-identity-binding.test.js`. The suite drops only its disposable database. Tested against MongoDB Community 7.0.50 and a disposable cached official Redis 7 image.
