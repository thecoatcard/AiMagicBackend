# Test17 Owner Action Checklist

> **Status:** Single-page summary of remaining **owner-only** actions for `QA16B-t17-secure-setup` (`pr_4l40cjUfzENv`).
> Do **not** commit credentials, private keys, or session URIs. Detailed procedures live in [`docs/test17-two-account-acceptance.md`](test17-two-account-acceptance.md).

---

## 1. Render Sign-In & Environment Check
- [ ] Confirm signed-in Render session targets the intended `aimagicbackend.onrender.com` production service.
- [ ] Verify deployed commit SHA matches the approved release commit.
- [ ] Confirm env flags remain **default-off** until Section 2 is complete:
  - `COMPOSIO_PROJECT_VERIFIER_ENABLED=false`
  - `COMPOSIO_PROJECT_VERIFIER_ORIGIN=https://aimagicbackend.onrender.com`
  - `COMPOSIO_PROJECT_VERIFIER_PROJECT_ID=pr_4l40cjUfzENv`
  - `COMPOSIO_PROJECT_VERIFIER_TRUST_PROXY_TLS=false`
  - `EXTERNAL_REVIEW_SETUP_ENABLED=false`
- **Acceptance criteria:** `GET /health` returns `200`, Mongo/Redis readiness passes, `GET /v3/composio/project-verifier/callback` returns `503 { state: 'unavailable' }` with `private, no-store` headers, and no unintended scheduled jobs resumed.

## 2. External Review Authority & Issuer Inputs (Code Cannot Supply)
- [ ] Enable Composio **project-wide OAuth user verification** on `pr_4l40cjUfzENv` (`anuj876updon_workspace_first_project`; currently `not_configured`).
- [ ] Provision real production **Ed25519 trust descriptor & signing keys** (distinct from local-fixture keys) with:
  - `reviewOrigin`: `https://aimagicbackend.onrender.com`
  - `authorityIssuer`: distinct exact HTTPS origin
  - `projectId`: `pr_4l40cjUfzENv`
- [ ] Confirm **external review authority** endpoint/credentials for server-side `verifyExternalReviewAuthority` approval checks (`setup-post`, `callback-post`).
- [ ] Record explicit **ZDR / log-retention sign-off** (ZDR is currently `false` on `pr_4l40cjUfzENv`).
- [ ] Decide policy review status for custom configs (`atlassian_mcp` / `ac_mSL4i8FSCFyr`, `docnify` / `ac_oc_o3mkx17Rx`); leave disabled until approved.
- **Acceptance criteria:** All external trust inputs and sign-offs exist out-of-band in the deployment secret store / owner record, with zero secrets committed to git.

## 3. Composio Callback Activation Gate
- [ ] Confirm Render/ingress access logs **redact raw query strings** (`session_uri`) on `/v3/composio/project-verifier/callback` and Fastify runs with `disableRequestLogging: true`.
- [ ] Confirm Render sends a **single canonical `x-forwarded-proto: https`** header (no untrusted `x-forwarded-host` or `forwarded`).
- [ ] Inject verified production capability, `authorizeNative`, `resolveNativeSession`, and `verifyExternalReviewAuthority` into `projectVerifierCapabilityRoutes` in `src/server.js`.
- [ ] Enable `COMPOSIO_PROJECT_VERIFIER_ENABLED=true`, `COMPOSIO_PROJECT_VERIFIER_TRUST_PROXY_TLS=true`, and `EXTERNAL_REVIEW_SETUP_ENABLED=true`.
- [ ] Register callback URL in Composio: `https://aimagicbackend.onrender.com/v3/composio/project-verifier/callback`.
- **Acceptance criteria:** Unauthorized `/v3/composio/project-verifier/*` requests return `403` (never `200`/`500`), logs contain zero raw `session_uri` values, and rollback target `8eb035b07092f9ad5268750007ea2f6eea367fad` remains clean.

## 4. Two-Account Live Acceptance (Owner + Non-Owner)
- [ ] Run independent OAuth connection on **Account A (Owner)** and **Account B (Non-Owner)** across distinct desktop installs.
- [ ] Verify **read-only access** succeeds independently on both accounts.
- [ ] Verify **cross-account isolation** (A cannot view B's status, use B's setup/callback handles, or replay B's `session_uri`).
- [ ] Execute **one separately approved harmless reviewed mutation** on Account A, record provider receipt, and confirm replay is rejected with zero duplicate side effects.
- **Acceptance criteria:** All four checks pass cleanly with no cross-account leakage and reversible test artifact cleaned up.

## 5. Batched Admin Test17 Signing Step (Single UAC Session)
- [ ] Build Test17 installer **non-elevated** as ordinary user: `npm run build:win:test17` (uses `electron-builder.test17.json`, `publish: never`).
- [ ] Run independent byte/inventory verification **non-elevated** before elevating.
- [ ] In **one** elevated admin session, review and execute the owner signing workflow (detached local Ed25519 `build-intent` → `promotion` → `installed` proofs; note this is separate from Windows Authenticode signing) and advance `EpochFloor` only with explicit `-ConfirmEpochAdvance`.
- [ ] Verify installed-app authorization against the chained proofs.
- **Acceptance criteria:** Prod installer identity stays untouched, no unsigned installer code runs elevated, private keys never leave the protected trust store, and `verifyInstalledRuntime` passes.
