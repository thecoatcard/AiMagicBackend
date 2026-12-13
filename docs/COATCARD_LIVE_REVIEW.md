# Coatcard Live: staged pilot, off by default

Both `GATEWAY_LIVE_ENABLED=true` and the independent
`GATEWAY_COATCARD_LIVE_ENABLED=true` plus valid explicit grants are required.
There is no Coatcard Live entitlement inferred from Premium, email,
installation registration or an existing Flow/Web/Interview grant. Empty,
malformed or conflicting grants disable the pilot. The system will not infer
that a legacy session belongs to a recreated account.

An operator must independently verify a fresh OTP login to the intended
immutable account and capture its newly issued native Coatcard installation
UUID; do not enroll a stale session restored from cache or accept emailed IDs
without verification. After separately verifying these IDs, configure the
comma-separated pairs `<24-hex immutable Mongo users._id>:<native installation UUID>`
(maximum 25). Configuration is operator-managed and read on process startup.
Remove the pair or disable the feature and restart to withdraw the grant;
revoking the installation or deactivating/deleting the account does not need
a config reload. A newly registered or recreated account cannot inherit a
previous pair even if the email is reused. No DB migration or changes to login
or refresh issuance are required.

Use only the product-bound native v2 bearer and rotating installation refresh.
`POST /v1/ai/live/sessions` with a fresh Idempotency-Key on each session plus
`{"operation":"coatcard_live","model":"live_voice","tools":[]}`.
Upgrade with the issued single-use ticket subprotocol; then send the normal
`hello` session and installation identifiers plus `access_token` (native v2
access token, never the refresh token); no token in the URL. No provider call
can start before fresh hello proof and entitlement pass. Only the Coatcard
operation accepts this extra hello field. The relay rejects video, text,
tool-result and cleanup instructions for this audio-only pilot.

No production deployment or enrollments have been performed. Before opening
a staged real pilot verify product credential scope, assigned audio model, the
approved quotas and actual mic/playback on an owned pilot installation. Record
readiness and first-audio timing without recording auth tokens or audio. An
unenrolled account should not discover or use the operation. Roll back by
disabling the independent Coatcard feature and redeploying; no existing
product's profile or quota is changed.
