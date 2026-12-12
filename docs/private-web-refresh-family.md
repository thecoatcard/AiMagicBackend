# Atomic private web refresh family experiment

**Review only, unmounted.** No existing login or refresh handler, token format, JWT, grace window, user sessions, OTP delivery, app startup, or config changes. No token strings are persisted or logged. Fixture accounts are synthetic; no live database is used.

## Boundary

The isolated private family document binds one trusted, already-minted web installation to its original immutable Mongo account ID. It stores only that ID, installation ID, family UUID, generation, state, absolute expiry (24 hours, never extended by refresh), and one SHA-256 digest of a 48-byte random secret. The raw secret is returned only to the trusted experimental caller after successful majority acknowledgement and rechecks. Only one generation is current. There are no recovery secrets, grace siblings, token histories, or references to the legacy refresh collection.

Refresh derives identity from the matching family record. It requires that exact active account and installed private binding, and uses one majority-write compare-and-swap over the expected old digest, generation, owner, installation, expiry, and active state. Same-document revocation clears the digest and competes with the CAS. Before publishing, check live account/installation and majority-read that the exact new generation is still active. A revoke immediately after the last read is not prevented by this postcheck; any eventual authorization path must verify ongoing generation/family/installation state and cannot rely on a completed refresh alone. A replacement account never becomes a grant on the old family; installation/user changes are separate documents, so this is not a cross-document serializable fence.

If a client loses an acknowledged response, the previous digest has already been consumed: a repeated old secret cannot produce a sibling. The recovery is fresh sign-in. If the service cannot tell whether its CAS committed, return no credential and attempt majority revocation of only the affected family and old-or-next generation. This may conservatively revoke a winning concurrent rotation. If both the CAS and compensating write are unobservable, revocation is **not guaranteed**; no credential is returned, and if neither write actually committed the original digest may remain until independently revoked or expired. Do not present that outcome as revoked or implement client retries. Fresh sign-in/recovery needs independent generation fencing when wired. A normal conditional miss does not revoke a another winning rotation, because the CAS was definitively not applied.

## Gates before wiring

1. Integrate a durable, purpose-bound fresh OTP/account-generation handshake. This primitive accepts an internal trusted issuance context and does not verify freshness itself; never expose issuance/revoke parameters as browser-supplied owner identities.
2. Define production schema/index/TTL provisioning (including disposal of expired or revoked families), one-family-per-login/recovery supersession, privilege and data retention review, and ensure issuance of an installation and initial family can be published atomically or has a proven recovery boundary. Do not silently bind existing families or reuse legacy refresh grace.
3. Ensure account deletion and installation/family changes honor a common generation fence; check the current generation on subsequent private access. Test actual public handler retries, cookie loss, recovery and multi-node failover/stepdown before release. This suite uses a **single-node disposable replica** and injects storage outcomes, not actual majority loss or network partitions.
4. Keep private routes, new identity-bound features and hosted flags off pending independent auth review. No rollout is authorized by this branch.

## Reproduce

Default check: `npx --no-install vitest run tests/routes/private-web-refresh-family.test.js`. Real service check: start a fresh disposable loopback Mongo replica set named `privateRefreshReview` (single node is enough for this suite), wait for a writable primary, and set `PRIVATE_REFRESH_REVIEW_MONGO_URI=mongodb://127.0.0.1:<test-port>?replicaSet=privateRefreshReview`. Run the same command. The gated suite refuses non-loopback or other replica sets and drops only a fresh random-named test database. Never reuse an existing database or account.
