# Production-shaped independent setup (unmounted local proof)

This module is confined to independently injected fixture trust and a disposable
single-host loopback Mongo replica with an exact synthetic-only marker. It is
not registered by the production or ordinary server, and does not permit a
reachable origin, native email OTP enrollment, a provider account, signing-key
creation, provider dispatch, or approval of a connected action.

The independently audited holder directory must be provisioned separately,
using immutable account ID, independent issuer, subject digest (bound to the
existing review store HMAC namespace), proof digest, active status, exact
review scope and verified time. This helper never creates a holder or infers
one from email or native login. The existing independent ES256 authority,
WebAuthn possession and browser session store remain authoritative. The
verifyBootstrap method is deliberately a precheck only: an eventual production
enrollment adapter must enforce this prebinding in the actual one-use flow
and transaction throughout registration/possession/recovery; mounting the
current raw Stage 1 enrollment endpoint as production would be unsafe.

The pre-link/callback authorizer requires the exact server-owned original
native principal and attempt (missing principal is denied). It converts the
existing session HMAC reference and CSRF to canonical base64url server-only
values, never the raw cookie. The OAuth broker must durably bind the same
independent browser session before exposing a provider link and revalidate
at its own effect boundary; this proof does not grant provider authority.

The setup continuation stores only opaque scope references and immutable
identity, HMAC-hashed handle/nonce, finite expiry and one-use state. A duplicate
source within its live receipt window cannot mint a second intent. Browser
landing is neutral even for an unknown handle. Explicit same-origin POST
checks exact current native/source and independent holder/session, then uses
a transactional compare-and-set; failures do not replay. The browser response
is only a challenge or status. No action or OAuth link is exposed or executed.

Genuine deployment requires a separately audited independent external holder
authority, pre-provisioning and recovery, trusted issuer/RP/TLS and production
trust anchor, verified provider project/account/profile, separately approved
live two-account acceptance and release activation. The local proof is not
that activation.
