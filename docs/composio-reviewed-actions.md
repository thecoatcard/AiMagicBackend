# Reviewed connected-app actions (local Wave 1 foundation)

The feature is disabled unless all trusted server adapters and infrastructure are
present. The local tests use synthetic identities, an in-memory ES256 private
key and a disposable MongoDB replica. They do not establish an actual production
passkey enrollment, review-origin deployment or live provider proof.

- Native routes require a fresh, authenticated header-only V2 identity. The
  active installation UUID is the immutable session epoch. Never derive either
  binding from action arguments or an ordinary bearer claim without the strict
  account-and-installation database check.
- The review origin must be an explicitly configured HTTPS origin. Deploy only
  behind a correctly configured trusted reverse proxy; do not globally trust
  arbitrary forwarded protocol/host headers. Browser review sessions must be
  separate from native bearer sessions, independently authenticated and
  protected by origin and CSRF checks. The browser page displays escaped exact
  effective arguments and invokes WebAuthn with user verification required.
- The independently enrolled credential registry is not populated through an
  ordinary bearer, caller-supplied installation key, linked-mail OTP, or this
  module. Enrollment and recovery require a separately trusted identity factor
  and an audited operational flow. Missing enrollment or browser review support
  means no reviewed mutation can execute. No production config is added here.
- The narrowly supported initial policy is concrete, version-pinned, text-only
  Gmail draft/send, never attachment staging or account override. The actual
  provider adapter must re-resolve a verified private target and revision,
  fetch current exact schema and an independently verified human-readable
  mailbox identity, and attest that the execution path pins the
  version without bypassing provider restrictions. If not possible, deny.
- One durable Mongo record binds the exact action and unique semantic locks.
  Majority transactions and acknowledged readback are required. The broker
  calls the provider once, with retries disabled. A provider status or network
  error alone never proves that no action happened. Uncertain locks survive
  restart and expiry; do not infer non-delivery from a missing search result.
  Same-content unknown sends are conservatively denied within the same owner
  and toolkit even when a reconnect changes provider account ID. This may
  block a deliberate repeated message to the same recipients from another
  mailbox until the earlier outcome is independently resolved.
- The MAC key is separate from envelope encryption keys and must remain stable
  across deployments. Its persisted keyed namespace fingerprint prevents silent
  rotation from bypassing unresolved dedupe locks. Rotation requires an audited
  migration preserving all active unknown/dispatching locks (or verified closure
  of those outcomes) and an explicit outage/rollback plan. Never overwrite the
  namespace record or delete lock records to restore availability. The same
  migration rule applies to changes in semantic fence algorithms.
- Envelope encryption has a separate AES-GCM keyring and key ID. Retain prior
  envelope keys until short-lived proposed/approved actions are expired or
  cancelled. No raw action payload is retained after claim. Run the bounded
  maintenance sweep to remove expired envelopes and mark abandoned claims
  uncertain. Confirmed-success cooldown may release only verified locks.
- The legacy generic execution path is not considered safe until exact
  server-reviewed read capability enforcement is integrated and all direct
  mutation paths (including disconnect and administrative reconciliation) are
  denied or protected by the same review proof. No automatic routine grant is
  enabled in this foundation.

A user-presence assertion protects against an ordinary bearer holder directly
approving its own action; it is not a guarantee against a compromised browser,
OS or authenticator. Do not deploy these routes as an enabled mutation service
without the independent enrollment, review-session and provider version-pinning
gate, and separate operational review.
