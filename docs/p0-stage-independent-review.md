# Stage 1 independent connected-action review adapter

This is a local-only adapter, not an enabled production or hosted staging service.
`createStagingReviewedCapability` requires a separately authenticated stage
composition and exact synthetic dependencies. It refuses default construction,
non-loopback Mongo, a non-replica database, mismatched database/stage names,
non-independent authority, missing profile proof contract, and reused key
material. The existing unconfigured production server remains disabled.

## Independent authority and browser ceremony

The authority contract is a separately operated human-identity verifier with a
pinned ES256 public key, exact HTTPS issuer, audience and public-key fingerprint.
Its operational identity verification is **not implemented or verified here**.
No native app bearer, linked mailbox OTP, local installation key, provider
profile, displayed email, ordinary account login/session, or request-supplied
account ID can authorize enrollment/recovery. The host must prove the independent
operator's identity and provision keys out of band before any real use.

`GET /v2/composio/review-auth` is the browser entry point. No private action,
review bearer or arbitrary redirect is embedded. `POST /begin` establishes a
five-minute opaque flow cookie and CSRF binding, generating a 256-bit challenge.
The separately operated verifier must issue a compact canonical JSON ES256 JWS
with header `{alg:"ES256",typ:"aimagic-review-bootstrap+jwt"}`. Its exact claims:

- `iss`, `aud`, `sub` (stable non-email opaque independent subject),
- `accountId` (immutable server account ID verified independently),
- `purpose` (`enroll` or `recover`), `nonce` (exact one-time flow challenge),
- `origin` (exact HTTPS review origin), `stageId`, integer `iat` and `exp`,
- `jti` (at least 192 random bits in canonical base64url), and
- `assurance: "independent-human-verified-v1"`.

The trust anchor verifies the signature and claims, not just field names. Issuer
must be distinct from the review origin. Maximum lifetime is five minutes; the
Mongo transaction consumes the proof ID once, binds the independently verified
subject to exactly one account, and establishes an enrollment-only challenge.
The Stage 1 adapter additionally admits only active synthetic accounts with
`.invalid` email domains, never deriving the account ID from that domain or email.

The browser uses WebAuthn `create()` with resident key and user verification
required. The server accepts a bounded explicit none attestation + ES256 P-256
COSE profile, exact origin, RP ID hash, challenge, UP and UV. Registration alone
is not key possession: a second fresh `get()` challenge must return a verified
ES256 signature and exact user handle before the credential and session are
committed in a majority transaction. A none attestation does not prove hardware
provenance; this design is not proof against a compromised browser/OS/authenticator
or independently malicious identity issuer. A real Stage 3 ceremony still needs
separate authority and authenticator acceptance. Unsupported authenticators,
missing proof or ambiguous results fail closed.

Passkey login uses a discoverable credential and exact user handle, fresh one-use
challenge, active independent registry entry, matching account and enrollment
epoch, and CAS signature counter update. Counterless authenticators are permitted
only under the existing challenge/one-use invariant. The session cookie is a
random 256-bit token, server-hashed and stored separately from native auth. The
cookie names are `__Host-aimagic-review` and `__Host-aimagic-review-flow`, both
Secure, HttpOnly, SameSite=Strict, Path=/, without Domain. Session CSRF is separate
from the cookie secret. HTTPS exact host and POST origin checks apply on each
request. No auth token in query or bearer header is accepted. CSP, no-store,
no-referrer and escaped review data remain enforced. Sign-out revokes the browser
session; explicit credential revocation requires a fresh matching passkey proof.
Recovery requires a new independent assertion and new key possession, and revokes
prior active credentials and sessions atomically before the new credential is
active. It never clears action locks. Untrusted or expired review session is
revalidated at approval, claim transaction and immediately before dispatch.

## Stage provider proof and ledger

The Stage 1 composition must inject `allowsConnectedProof` from the durable
connection broker and an independently evidenced private mailbox adapter. An
unresolved attempt cannot authorize reviewed writes even if provider reports
ACTIVE. Mailbox proof must bind owner, session, toolkit, connected account,
connection revision, session policy fingerprint, exact signed-descriptor profile
tool/version/schema digest and a `.invalid` mailbox. Profile metadata is also
included in the reviewed mutation's persistent exact binding. Real provider
profile slug/schema/version assurance is not inferred. Initial support remains
pinned text-only Gmail draft/send and `.invalid` synthetic destinations only.
No real provider execution or arbitrary connected writes are authorized.

Ledger semantic MAC key, session/identity MAC key and every AES-GCM envelope key
must be distinct. The review identity namespace fingerprint blocks silent key,
issuer, pinned key or audience changes on an existing registry. The action ledger
retains stable dedupe namespace and unresolved fences. Review session validation
writes transaction guards to the actual session and credential, alongside the
existing account/installation guards. Final post-claim check denies revoked
review sessions before any provider invocation; a definite broker preflight
non-dispatch releases only that claim. After a dispatch claim, outcome uncertainty
continues to fence repeat action. No blind retry. The final transaction uses the action's exact expiry, and the
last synchronous pre-dispatch check requires the earlier of action and browser
session expiry plus the host's signed-stage `stageCurrent` guard. Browser
enrollment and review transactions also check the signed-stage guard.
There is no atomic transaction
across external provider network and Mongo; real provider proof and effect
reconciliation remain required before real acceptance.

## Local tests and operational hold

Synthetic tests generate ephemeral EC keys and signed bootstrap assertions in
memory, exercise actual Fastify registration/review endpoints and Mongo replica
transactions with a unique disposable `aimagic_stage_<stageId>` namespace, and
use a synthetic provider implementation. Tests reject non-loopback Mongo and
never clone or read real records. The host must verify the exact signed stage
descriptor and directly trusted HTTPS ingress. Local test proxy is explicitly
loopback scoped, not a deployed trust-proxy setting. Before any hosted stage,
separate authorization is needed for dedicated host/DB/provider project, rate
limiting, externally managed independent authority and identity policy, TLS and
approved user-present passkey ceremonies. Stage 1 passing fixtures do not close
P0 findings or authorize any actual send, enrollment, OAuth callback, deployment,
configuration, data migration, installation or release.

WebAuthn reference: https://www.w3.org/TR/webauthn-3/ (registration and assertion
verification algorithms). Local constrained profile is intentionally narrower
and denies unsupported forms rather than silently weakening verification.
