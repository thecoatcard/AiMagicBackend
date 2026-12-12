# Private project-workspace scope experiment

This branch adds an **unwired read-only internal contract**, with no changes to default workspace memory, collection initialization, production routes, note movement, or app flags. There are no workspace writes, invites, or sharing.

## Decision

- Treat each project workspace as **private to one immutable account ID**. The caller must first authenticate the existing web session, reject support impersonation, and load the canonical `users._id` from the verified account. Pass that actual Mongo `ObjectId` to the reader, never an email, owner hint, session ID, or ID from a client. The selector contains only `workspaceId`.
- IDs use 24 lowercase hexadecimal characters for compatibility with the existing internal memory scope type. Generate using 12 cryptographically random bytes, not an ID that encodes the user, name, or create time. The reserved `default` ID is never accepted by this contract.
- The dedicated `private_project_workspace_scopes` collection uses `owner_id` (canonical users ObjectId serialized as hex), `workspace_id`, `status` (`active` or `archived`), and integer `slot` from 0 through 15. Reads return at most 16 active IDs. They query the owner + requested active scope **before** returning an authorization object; callers must not fall back to default or query existence without the owner. Missing, foreign, invalid and archived selectors all return the same null result. The API adapter, if later created, maps them to one indistinguishable not-found response and maps storage failure to a generic unavailable response.
- An archived scope is not authorized and is not selectable. Existing notes remain governed by their unchanged expiry; this stage does not move, expose, erase, or revive any notes. No archived project or default workspace appears in this list.
- For this experiment there is no client-provided member list. The successful internal authorization result has only `ownerId` and `workspaceId` for use with existing scoped storage, and should be acquired for each relevant operation, never cached as a grant.

## Before wiring writes or routes

1. Agree on project names, create limits, restore/purge behavior, and whether archived entries occupy capacity (recommended yes initially, so the space cap always has meaning). Only then design UX. Do not silently migrate notes or create a default project.
2. Provision an explicit collection validator enforcing exact types and length/range above, a unique index on `workspace_id`, a unique compound index on `(owner_id, slot)`, and a lookup/list index keyed by `(owner_id, status, slot, workspace_id)`. Both archived and active use integer slots under the same uniqueness rule; writers must allocate atomically under races and reject cap exhaustion. These are rollout prerequisites, not claimed to exist in any deployment.
3. Before introducing archive writes, guarantee that a concurrent in-flight mutation cannot slip past a committed archive. A read precheck alone does not provide that guarantee across Mongo collections. Use a per-project fence/guard participating in the same transaction as each project note mutation and state transition (mutations acquire a guarded write against the scope row so archive conflicts), or choose an equivalent atomic design. Test the race and retries on a disposable replica set. This branch has no mutations and does not claim that guarantee.
4. Add adapter tests for valid user→canonical owner lookup, account changes, support/non-web denial, archived masking, unchanged default flows, and acceptance testing for stale or forged client selectors. Do not expose the scope list until the product decides what user-facing project metadata is available.

The focused regression tests verify canonical identity binding, exact owner-scoped queries, bounded stable selection, invalid data handling, and non-distinguishing private misses.
