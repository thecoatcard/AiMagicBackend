
# Android semantic next-step proposals (v1, QA)

## Purpose and boundaries

The existing Android navigation endpoint accepts only a single literal user utterance, creates up to four steps and never observes the actual post-action screen. That is inadequate for adapting to a multi-step interface. This endpoint instead advises **one** next action from a fresh, locally classified semantic observation; the device repeats observe, plan, validate, act, verify and re-observe as its authorized task evolves.

No package name, raw accessibility tree, screen image, geometry, user query, title, account data or arbitrary labels are needed or accepted. No raw text from the screen or user reaches this new operation's provider input. This does not enable visual perception of inaccessible icons or arbitrary app workflows. The native agent must discover targets, maintain original intent and literal query, prove scope and selected role, detect duplicate attempts, carry progress, enforce action limits/authorization, and decide completion based on actual evidence. The backend has no device-control side effects and is stateless across observations; it cannot itself establish the authenticity or freshness of a native observation.

## Negotiation

- Requires `FLOW_ANDROID_ENABLED=true`, `GATEWAY_HTTP_ENABLED=true`, and the separate **default-off** `FLOW_ANDROID_NEXT_STEP_ENABLED=true`.
- Discover via `/auth/capabilities` Android `nextStepV1:true` and authenticated `/v1/ai/models` operation `android_next_step`.
- Endpoint: POST `/v1/ai/generate`, bearer v2 Android installation session, unique UUID `Idempotency-Key`, `X-Flow-Android-Next-Step-Consent: semantic-v1`.
- Header is the client's explicit opt-in assertion, **not** proof that a person granted local device authorization. The client must check the appropriate opt-in setting and user session, and must not upload without it.
- Body: `{ "operation":"android_next_step", "model":"text_fast", "tools":[], "input":{"text":"<JSON-serialized semantic snapshot>"} }`.
- Input max 4096 bytes, 24 targets, no tools, attachments, history, caller prompt, user text or query. Output max 256 tokens / 2048 bytes; upstream max 15s. Existing Android product quota (120 requests / 600k tokens per hour / 2 concurrent); no automatic provider retry.
- Fresh verified installation identity is checked before preparation and again before a successful proposal is returned. No production deployment or live provider call has been performed.

## Request schema

```json
{
  "version": 1,
  "taskId": "3cdc5326-2007-4f53-8c97-c42603049abc",
  "observationId": "3cdc5326-2007-4f53-8c97-c42603049def",
  "goal": "search_and_play",
  "stage": "search_surface",
  "loading": false,
  "targets": [
    {"id":"n0","role":"search_field","focused":true,"enabled":true}
  ],
  "previous": {"action":"tap","outcome":"uncertain"}
}
```

- Random UUID task and observation IDs, task ID stable only for the current task, observation ID fresh whenever local state is re-observed. Identifiers are opaque/ephemeral.
- Goal: `search`, `search_and_play`, `play`, `pause`, `navigate`, `scroll`. For `scroll` only, include `scrollDirection` matching the user's explicit request (`up/down/left/right`).
- Stage: `unknown/search_surface/query_entered/results/target_open/playing/paused`. Stages are local observed evidence, not inferred success.
- Targets: `n0` through `n999` IDs unique within this snapshot; role one of `search_control/search_field/search_submit/matching_result/play_control/pause_control/navigation_control/back_control/scrollable`. Target mapping and geometry stay local. Roles must be established from a fresh scoped native hierarchy; only locally authorized navigation controls and locally verified query matches are eligible. No multiple indistinguishable candidates can be mutated; if target role is ambiguous, ask the user or re-observe.
- Previous: `action:none,outcome:none` initially, otherwise action from allowed actions and `verified/partial/uncertain/blocked`.

## Response and native constraints

Gateway normal success JSON contains a validated proposal serialized within `text`. Example:

```json
{"taskId":"3cdc5326-2007-4f53-8c97-c42603049abc","observationId":"3cdc5326-2007-4f53-8c97-c42603049def","action":"enter_query","targetId":"n0"}
```

- `tap`, `enter_query`, `submit_query`, `scroll`, `back`: require unique enabled target of a compatible role and task stage. `scroll` adds `direction`, explicit scroll must match supplied source-bound direction; other locating goals only up/down. Mutations while loading are rejected. For search-and-play, a play control is eligible only at locally verified target_open, not just a paused player that could contain a different track. Enter and submit are exclusively verified search editor/surface operations; input text is retained locally and never proposed by provider.
- `wait`: no target; only loading or partial/uncertain prior result.
- `inspect_goal`: observation-only, not a success receipt. Only the native agent can prove completion.
- `ask_user`: only fixed `reason`: `ambiguous/missing_target/unavailable/confirmation_required`. Actual alternatives can be displayed locally from fresh screen observation.
- Exact task and observation ID match; duplicate or extra keys, invented targets, stale IDs, malformed responses, wrong role/goal/stage, and truncated provider output denied. State changes after response must invalidate local proposal. Do not directly execute it without a fresh app/window and target check.
- Client must enforce cancellation, bounded loop budget, safe exploration, source intent and approval for consequential operations; no payments/messages/permission changes and no arbitrary text/key injection permitted by this operation.

## Testing and deployment

Pure contract tests cover history/attachment rejection, malicious fields, target/goal/stage binding, duplicate and disabled targets, adaptive search-to-play sequence, directional source binding and non-terminal inspection. Actual server integration with mocked external provider/storage exercises the deployment and consent gates, discovery, authenticated native identity including revocation after provider execution, canonical provider request, single dispatch, stale/invented response rejection and truncation. Real Android acceptance of the client or live provider/production capacity are separate release criteria. No claims of full app-independence or deployment readiness based on these local tests.

Final targeted QA: 112/112 tests passed across 7 suites (15.11 s), including approved gateway profiles, Android action-plan/screen-help boundaries, Android server integration, capability discovery and generate integration. A full offline regression was attempted but the Windows execution transport disconnected before a final summary; full-suite success is not claimed. The before/after timing is local test runtime only, not live model latency.

Cycle 1 review hardening: server deployment kill switch and immutable installation are rechecked at provider dispatch and proposal return. An identical admission key and canonical observation returns only the stored state receipt, not the action proposal; a different observation or payload under that key is a 409 conflict. Removing the explicit consent header denies even replay. A header cannot prove local permission revocation during an already-started request, so client cancellation and revalidation are mandatory. Focused affected route, parser, admission and executor tests: 85/85 passed across 4 suites (6.30 s).
