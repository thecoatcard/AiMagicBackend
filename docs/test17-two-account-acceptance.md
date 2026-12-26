# Test17 Two-Account Live Acceptance & Rollback Runbook

> **Scope:** Non-secret operational checklist for `QA16B-t17-secure-setup` (`pr_4l40cjUfzENv`, `anuj876updon_workspace_first_project`).
> Do **not** commit credentials, API keys, tokens, or session URIs. Do **not** enable `COMPOSIO_PROJECT_VERIFIER_ENABLED=true` until all Section 3 external inputs are genuinely provisioned.

---

## 1. Two-Account Live Acceptance Procedure (Owner + Non-Owner)

### Prerequisites
- Two distinct live accounts: **Account A (Owner)** and **Account B (Non-Owner)**.
- Two distinct clean desktop installations (separate `installationId` and browser profiles).
- Production backend deployed with verified project verifier capability, distinct HTTPS `authorityIssuer`, and `disableRequestLogging === true`.
- Custom configs (`atlassian_mcp` / `ac_mSL4i8FSCFyr`, `docnify` / `ac_oc_o3mkx17Rx`) remain **excluded** unless separately approved after policy review (`policyReviewRequired: true`, `approvedForGeneralUsers: false`).

### 1.1 Independent OAuth Connection (`pr_4l40cjUfzENv`)
1. On **Account A**, initiate `/v3/composio/project-verifier/start` with an approved managed OAuth2 toolkit (e.g. `github` / `ac_xl-Ly1h2LFAv` or `gmail` / `ac_PmehsxyHcRps`) and a fresh `clientRequestId` (UUID).
   - Verify no hosted provider link is returned to the native `/start` or `/status/:attemptId` endpoints.
   - Verify the browser completes `/setup/:handle` (GET then POST with valid `nonce` + `csrf` + `SameSite=Strict` cookie) before redirecting to `https://connect.composio.dev/link/...`.
2. Complete the OAuth flow in the browser and verify callback routing:
   - `GET /v3/composio/project-verifier/callback?session_uri=...` returns `303` to `/callback/landing/:handle`.
   - User click navigates same-origin to `/callback/continue/:handle` (GET then POST with `nonce` + `csrf`).
   - Response confirms `verified_active`, clears `__Host-aimagic-project-link`, and binds the exact `accountId`, `toolkit`, `authConfigId`, and `connectionRevision`.
3. Repeat steps 1–2 independently on **Account B** using Account B's own provider identity.
   - Confirm Account A's and Account B's `expectedAccountId`, `sessionId`, and `browserSessionRef` are distinct.

### 1.2 Read-Only Access
1. On **Account A**, execute one read-only operation against Account A's connected toolkit.
   - Confirm success, accurate Account A data, and `Cache-Control: private, no-store` on verifier responses.
2. On **Account B**, execute the same read-only operation against Account B's connected toolkit.
   - Confirm success and accurate Account B data.

### 1.3 Cross-Account Isolation
1. With **Account A's** bearer token, call `GET /v3/composio/project-verifier/status/:attemptId` using **Account B's** `attemptId` → must deny (`403` / `{ state: 'unavailable' }`).
2. With **Account B's** browser session, attempt to open Account A's `/setup/:handle` or `/callback/continue/:handle` → must deny (`403` / `{ state: 'unavailable' }`).
3. Replay Account A's already-consumed `session_uri` against `/callback` or attempt to bind it to Account B → must deny (`403` / `{ state: 'unavailable' }`) with zero state mutation.
4. Confirm Account A cannot read Account B's connected account or trigger actions on Account B's `accountId`.

### 1.4 Separately Approved Harmless Reviewed Mutation + No-Replay Check
1. Obtain explicit owner approval for **one** harmless, reversible mutation (e.g., creating and later deleting a test draft/note/label on a disposable test target).
2. Execute the mutation under **Account A's** verified connection proof:
   - Verify the external review authority proof is checked server-side before execution.
   - Record the **provider receipt** (non-secret receipt ID / timestamp / target confirmation).
3. Attempt to **replay** the exact same mutation request / `clientRequestId` / approval nonce:
   - Must be rejected (idempotency / single-use nonce / no duplicate provider side effect).
   - Confirm on the provider side that only **one** mutation occurred.
4. Clean up the harmless test artifact if reversible.

---

## 2. Render Deployment & Rollback Verification Checklist

### Deployment Verification
- [ ] **Live commit SHA match:** Verify the deployed Render service commit matches the approved QA/release commit (not an unreviewed branch or stale build).
- [ ] **Health check:** `GET https://aimagicbackend.onrender.com/health` returns `200` with healthy status.
- [ ] **Mongo & Redis readiness:** Verify startup readiness gate passes and live connections to MongoDB and Redis are healthy (no fallback/degraded state).
- [ ] **Unauthorized route rejection:**
  - `GET /v3/composio/project-verifier/callback` without prerequisites returns `503 { state: 'unavailable' }` with `Cache-Control: private, no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`.
  - `POST /v3/composio/project-verifier/start` without valid native bearer returns `503` (disabled) or `403` (enabled).
  - Unauthenticated `/v1/*` routes continue to reject missing/invalid JWTs.
- [ ] **No unintended scheduler resume:** Verify `FLOW_SCHEDULED_TASKS_ENABLED` remains in its intended state and no paused/legacy scheduled jobs resumed automatically on deploy.
- [ ] **Request logging hygiene:** Confirm raw request-target / query-string logging is disabled for `/v3/composio/project-verifier/callback` so `session_uri` is never written to logs.

### Rollback Verification (Target: `8eb035b07092f9ad5268750007ea2f6eea367fad`)
- [ ] Redeploy Render to commit `8eb035b07092f9ad5268750007ea2f6eea367fad`.
- [ ] Confirm `GET /health` returns `200` and Mongo/Redis readiness passes.
- [ ] Confirm no destructive schema changes occurred (existing user/account/gateway data intact).
- [ ] Confirm legacy auth enforcement remains intact and `/v3/composio/project-verifier/*` is no longer active (returns `404` / fails closed).
- [ ] Confirm no unintended scheduled tasks resumed after rollback.

---

## 3. Outstanding External Inputs Required Before Enabling Callback

Before enabling `https://aimagicbackend.onrender.com/v3/composio/project-verifier/callback`, **all** of the following external inputs must be genuinely provisioned:

1. **Composio project-wide OAuth user verification remains unset** on `pr_4l40cjUfzENv`. Do not activate it as a prerequisite; activate it only after verified positive production composition, separate-project real acceptance, release approval and rollback validation. It applies to all project OAuth connections, including dashboard-initiated connections.
2. **Real production Project Verifier capability & signed trust descriptor** (distinct Ed25519 production keys, not local-fixture keys):
   - `reviewOrigin`: `https://aimagicbackend.onrender.com`
   - `authorityIssuer`: distinct exact HTTPS origin
   - `projectId`: `pr_4l40cjUfzENv`
3. **External review authority integration** with a genuinely independently operated issuer, immutable holder directory, revocation and replay-safe production enrollment, browser review, and provider-policy proof. Existing fixture implementations are not production factories. A signed production bootstrap alone is not the capability.
4. **Native auth and session resolver** are now wired to the production bootstrap, but a real production connection capability and independently verified browser review authorizer must still be supplied. Native readback cannot create a provider session or approve an action.
5. **Ingress log-redaction confirmation** proving Render / reverse-proxy access logs do not record raw query strings (`session_uri`) on `/v3/composio/project-verifier/callback`, plus `disableRequestLogging: true` on the Fastify instance.
6. **Explicit Render environment configuration only after the actual capability and proofs are ready:** see [the owner checklist](test17-owner-checklist.md) for exact signed bootstrap fields. Until then leave both feature flags false.
   - `COMPOSIO_PROJECT_VERIFIER_ENABLED=true`
   - `COMPOSIO_PROJECT_VERIFIER_ORIGIN=https://aimagicbackend.onrender.com`
   - `COMPOSIO_PROJECT_VERIFIER_PROJECT_ID=pr_4l40cjUfzENv`
   - `COMPOSIO_PROJECT_VERIFIER_TRUST_PROXY_TLS=false` (proxy mode is currently denied; implement a genuine trusted-ingress composition, not a client-header check, before changing this flag)
   - `EXTERNAL_REVIEW_SETUP_ENABLED=true` (only once external review authority is live)
7. **Policy review decision** for custom auth configs (`atlassian_mcp` / `ac_mSL4i8FSCFyr`, `docnify` / `ac_oc_o3mkx17Rx`) — keep disabled until individually reviewed and approved.
8. **Zero Data Retention (ZDR) / log retention sign-off** acknowledging that ZDR is currently `false` on `pr_4l40cjUfzENv` (request/response payloads stored in Composio logs).
