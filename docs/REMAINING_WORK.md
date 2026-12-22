# Backend release checks

Render marked [4639a0e](https://github.com/thecoatcard/AiMagicBackend/commit/4639a0e25fab42e74bbc2f9831f9773311b60fbf) live on 14 December 2026 at 17:53 IST. The deployed source establishes feature support. Runtime flags, account grants and capacity can change independently.

## Shipped

- OTP supports per-client sessions. Installation refresh has a 30-second retry window and logout checks the token binding.
- Coatcard can preflight voice availability before enrollment. Its gateway profile offers Live only. Flow and Dictation also support HTTP speech synthesis.
- Developer keys, chat, embeddings, models and schema downloads are registered. Standard gateway HTTP and Developer API traffic can share account caps.

## Checks before expanding access

| Area | Evidence to collect |
| --- | --- |
| Developer API | Confirm runtime enablement, beta grants, approved limits and provider terms before opening access. Verify key rotation and revocation with a test account. |
| Shared quotas | Follow the [rollout checks](SHARED_GATEWAY_ROLLOUT.md). Confirm mode consistency, UTC reset, replay accounting and recovery after Redis failover. |
| Voice | Verify unavailable enrollment leaves installations unchanged. With eligible capacity, complete the ticket handshake and confirm audio and cleanup on disconnect. |
| Authentication | Test competing sign-ins, lost refresh responses, late replay and logout isolation across two installations. |
| Capacity | Measure first token and first audio separately. Check persistence backlog and scheduled job ownership before adding replicas. |

See the [API reference](../docs.md) and [test inventory](BACKEND_TEST_COVERAGE.md). Older plans retain their original estimates and checklists.
