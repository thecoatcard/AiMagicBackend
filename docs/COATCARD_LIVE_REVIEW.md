# Coatcard Live: contract fixture, not a release

At production source baseline e21b153 the native installation endpoint
already accepts `product: "coatcard"` for an authenticated account. Use the
existing OTP sign-in followed by `POST /auth/v2/installations/session`,
platform/version registration, and securely stored rotating installation
refresh credentials. Refresh uses the same installation ID. Do not relabel
a Flow/Web token or copy refresh credentials. Legacy installs should obtain a
fresh Coatcard installation session; no product-name DB backfill is needed.

Proposed Live request: `POST /v1/ai/live/sessions` with a current v2 bearer,
a new Idempotency-Key per attempt, and
`{"operation":"coatcard_live","model":"live_voice","tools":[]}`. The fixture
tests policy only. Deployed routes and capability discovery are unchanged.

The backend has no verified product entitlement for Coatcard Live. The
ability to register an installation does not prove access; Premium alone is
not a documented Coatcard Live entitlement. Before connecting server routes,
establish authoritative server-controlled enrollment and an independent
opt-in switch. Check active account, product-bound v2 installation and
eligibility on discovery, admission, upgrade before provider connection,
and during periodic/reauth authorization so revoked grants end a session.
Capacity is proposed only; review quotas, shared balance and credential/model
scope rather than expanding existing limits. If launch is audio-only, reject
video/text/cleanup frames in the relay; its generic implementation permits
them independent of the fixture. Verify on isolated accounts against a fake
upstream before considering a real pilot. No deployment or secrets needed.
