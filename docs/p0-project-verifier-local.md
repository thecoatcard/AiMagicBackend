# Project verifier OAuth setup, local proof only

The standalone local fixture capability is not mounted by the ordinary server. Production reserves its namespace with a fail-closed route; a separate signed production bootstrap and native readback do not provide a real production capability. Stage 1 remains isolated.

## Local contract

- Trust is explicitly signed by a fixture root, uses a distinct provider-proof key, reserved HTTPS fixture origins, current expiry, exact per-toolkit auth config and policy digest, and optionally an explicit local fixture profile tool, version and input/output schema digest. Missing or forged trust denies. There is no environment activation.
- The native setup request uses the trusted immutable account and installation, exact session ID/policy fingerprint, and a single owner-wide unresolved majority-durable record. It returns only an opaque same-origin setup link.
- The independent browser authority receives the exact stored principal, attempt ID and setup handle. Browser proof/CSRF and one-use nonce are required before an exact, no-retry private SDK authorize. The actual expected account ID and a separate browser continuation cookie digest are persisted before exposing the hosted link.
- Project-wide callback receives only an opaque session URI. It is never fetched or logged; a bounded encrypted slot is staged, then a clean 303 neutral landing is returned. A same-origin user click follows the landing; the cross-site redirect chain itself requires no Strict cookie or identity. Same-site browser confirmation resolves the original exact attempt by its pre-link Secure/HttpOnly/Strict cookie, then independently reauthenticates the same browser and native installation.
- A unique durable URI digest and exact state/revision CAS admit at most one completeAuth call. Expiry or uncertainty cannot clear unknown fences or reissue a link. Exact known before-dispatch failure can record no effect.
- Current private session, explicit auth config, exact account ID, raw revision and independent signed policy proof are rechecked. In the fixture only, an explicitly pinned profile tool/version and exact schema readback plus actual fixed read-only scalar projection produce a signed profile evidence digest; no raw profile label is returned or retained. A null profile can verify private connection metadata only, never the reviewed-profile predicate.

## Still required before any real provider use

Project-wide callback verifier configuration, trusted ingress logging policy, actual independently enrolled browser authority, exact real Composio project/auth config and key scopes, OAuth provider consent eligibility, live tool/profile version and schema evidence, and review of a separately authorized staging real-account test are required. Reserved fixture origins, synthetic proof keys and literal fixture profile schema cannot establish these. There is no production mutation grant or automatic legacy connection import in this lane.
