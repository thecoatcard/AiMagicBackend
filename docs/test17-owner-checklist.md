# Test17 owner release checklist

Compatibility note: the verified source currently reserves the production route but has no production connection capability. The signed production bootstrap and native identity/session readback are implemented; fixture factories cannot be reused. A verified bootstrap does **not** grant a live connection or a reviewed mutation. Keep the project-wide callback unset until a real production end-to-end path and rollback have been validated.

## 1. Production service and exact release

- Verify the intended Render service, live commit, health/readiness, Mongo and Redis health, and scheduler configuration.
- The old live commit is a rollback candidate, not proof a new release is ready.
- Test a disabled route only after the relevant candidate is deployed in an approved verification environment. An old service may return 404 rather than the candidate's 503.
- Keep COMPOSIO_PROJECT_VERIFIER_ENABLED and EXTERNAL_REVIEW_SETUP_ENABLED false until all production prerequisites have actually been accepted. Do not register the global callback yet.

## 2. Genuine independently operated authority and pins

The deployment operator must select or provision an independently operated identity review authority on a distinct public HTTPS hostname. Neither the existing AiMagic OTP nor provider mailbox identity may create, recover, or adopt a holder. The authority must support the existing strict ES256 signed bootstrap assertion protocol in `src/services/composioReviewEnrollment.js`: immutable issuer/subject/account binding, exact audience, RP origin and nonce, short proof expiry, replay-safe durable consumption, and separately audited holder preprovisioning/revocation. Until the owner chooses an issuer or authorizes a new separately managed service and real enrollment, the production enrollment and browser review capability cannot be constructed.

Provision a real audited holder directory, real per-toolkit provider consent/audience policies and exact profile tool/version/schema evidence. The verified dashboard inventory is not authorization to enable all toolkits. Custom configs atlassian_mcp and docnify stay excluded. Publish signed short-lived production descriptor from an independently trusted Ed25519 root. Supply only public keys and actual signed proof in the deployment secret store:

- COMPOSIO_PROJECT_VERIFIER_ORIGIN: https://aimagicbackend.onrender.com.
- COMPOSIO_PROJECT_VERIFIER_PROJECT_ID: pr_4l40cjUfzENv.
- COMPOSIO_PROJECT_VERIFIER_RELEASE_SHA: exact approved source SHA, matching platform RENDER_GIT_COMMIT.
- COMPOSIO_PROJECT_VERIFIER_AUTHORITY_ISSUER: real distinct public HTTPS origin.
- COMPOSIO_PROJECT_VERIFIER_ROOT_PUBLIC_KEY and COMPOSIO_PROJECT_VERIFIER_ROOT_SHA256: independently pinned Ed25519 descriptor root SPKI public key and SHA-256 fingerprint.
- COMPOSIO_PROJECT_VERIFIER_AUTHORITY_PUBLIC_KEY: actual issuer ES256 P-256 public key.
- COMPOSIO_PROJECT_VERIFIER_PROVIDER_PUBLIC_KEY: independently provisioned Ed25519 provider-policy proof public key, different from root.
- COMPOSIO_PROJECT_VERIFIER_DESCRIPTOR: exact canonical JSON (no additional whitespace or duplicate keys); field/signing tuple contract in `src/services/productionProjectBootstrap.js`. Must bind release SHA, exact project, review origin/RP, issuer/audience, public-key fingerprints, actual holder-directory and ingress-policy evidence digests, current validity and exact approved managed toolkit config/policy/profile pins.
- COMPOSIO_PROJECT_VERIFIER_SIGNATURE: signature over the production descriptor bytes, base64url.

Do not paste credentials, session URIs or signing private keys into chat or git. Verify audit artifacts separately against the descriptor's digests. The local proof tests use ephemeral keys; those keys and .invalid fixture authorities cannot activate production. The production bootstrap currently verifies these inputs and creates a signed assertion verifier, not the complete external issuer or production connection capability.

## 3. Production composition and ingress

Independently implement and audit production storage, genuine holder enrollment/revocation, browser review-session authorizer, real provider-policy and profile proof, connection capability and reviewed-action ledger. The existing `createProjectVerifierConnectionCapability`, `createExternalReviewSetup` and `createStagingReviewedCapability` are deliberately fixture-only. Do not weaken their existing guards. The new production native binding reads only a current verified installation/account and a pre-existing exact private provider session, with an independently signed approved auth config; it does not create or migrate sessions or suppress an unresolved claim.

Verify the ingress independently: Render or any proxy must not log raw callback URLs or session_uri; the provider project currently stores request/response payloads with ZDR disabled. Obtain explicit retention sign-off and verify the actual ingress policy with a harmless canary in an approved verification environment. Verify TLS origin and trusted proxy behavior; never trust client-supplied forwarding headers based solely on an environment flag. The callback route must remain unavailable unless the entire verified capability is present and request-target logging is disabled. No secrets may enter logs.

## 4. Acceptance and activation order

1. Deploy and verify complete production-capable code in the approved verification environment, without changing the live global callback.
2. Confirm real holder enrollment/recovery, independently bound browser/native identity and the approved private provider policy. Test a positive route using a real, separately authorized test project and independently verify that the actual provider account is selected.
3. Complete owner and non-owner OAuth and read-only tests plus the separately approved one harmless reviewed mutation; verify isolation/replay and migration/rollback compatibility. A provider test project callback, if required, must not change the production project callback.
4. Obtain final production release and callback activation approval. Deploy the exact approved backend; verify health, readiness, ingress and secure route behavior. Only then, and only if positive real prerequisites have been demonstrated, update the production Composio project-wide OAuth callback to https://aimagicbackend.onrender.com/v3/composio/project-verifier/callback. This changes all project OAuth flows, including dashboard-initiated connections; never point it at 503.
5. On rollback, restore the prior project callback state first if needed, then roll back server code, check health and access, and verify user/task compatibility. Do not assume rollback is harmless without evidence.

The owner must also provide the authorized real test accounts and an explicit action/destination for the harmless reviewed mutation. A provider test result or signed descriptor is not evidence of completed installed-app acceptance.

## 5. Separate Windows packaging

Use the independently audited Test17 desktop release pipeline. Build non-elevated; elevate only explicit protected signing, promotion, and installed trust transitions. Detached local signatures are not Authenticode. Do not claim an EXE exists or is authorized until bytes, promotion, installed inventory and startup authorization are verified.
