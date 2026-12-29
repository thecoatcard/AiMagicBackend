# Android voice contract (opt-in, v1)

This change is local-only until separately reviewed and deployed. The default is disabled. Set
`FLOW_ANDROID_ENABLED=true` in a non-production test deployment to advertise the capability.
Existing `GATEWAY_HTTP_ENABLED` and `GATEWAY_LIVE_ENABLED` still control runtime availability.
No provider secrets, account tokens, or service credentials belong in the Android application.

## Authentication

1. GET /auth/capabilities. Require android.contractVersion=1, android.nativeLiveEnrollment=true,
   and otp.flowAndroidScoped=true before requesting email OTP.
2. POST /auth/login, then POST /auth/verify with client=flow_android. Use only fresh scoped OTP.
3. POST /auth/v2/installations/session with the bootstrap bearer and
   {product:flow_android,platform:android,version:<app version>}. The account-bound bootstrap
   is limited to five minutes, consumed atomically before enrollment, and cannot access other products.
4. Use v2 bearer for identity, model/status discovery, Android generation and live sessions only.
   Refresh and logout through the existing installation endpoints with the installation ID and refresh token.
   A separate product installation has its own session slot. Android v2 access requires a fresh authoritative
   installation and account binding.

## Live and control

Create /v1/ai/live/sessions with Idempotency-Key, operation=android_voice, model=live_voice,
tools=["android_workflow"] or []. Connect the one-time ticket over the existing Live websocket protocol.
The relay accepts mono PCM16 at the existing 16 kHz microphone and 24 kHz playback rates.
Video, arbitrary text, attachments, and cleanup prompts are denied for Android. The sole negotiated
workflow has no model arguments and returns a status (started/completed/failed/cancelled/denied/not_run/
requires_review/busy/unavailable), with an optional negotiated categorical reason. The client must bind it to a finalized, current user utterance,
capture interval and review state; never treat model-generated words as authorization.
Use POST /v1/ai/generate with unique Idempotency-Key, operation=android_control, model=text_fast,
input={text:<current finalized user utterance>}, tools=[]. The server injects the fixed classifier
instruction and accepts only validated JSON action proposals (open_app, open_settings, navigate,
dial, set_timer, web_search, share_text, unsupported). The phone validates target and intent,
owns execution, and requires separate user review for externally consequential actions.
No API executes phone actions or supports arbitrary packages, URIs, shell or accessibility.

## Limits and operational checks

Both operations share bounded Android product quota (120 requests / 600,000 tokens per hour,
two concurrent operations) and existing account/provider limits. Android does not inherit owner
product-limit exemption. Live lasts at most ten minutes, idle timeout 60s; control has 4 KiB input,
512 output tokens and 15-second provider deadline. Existing shared credential pool mode is respected.
When pools are separate (off or shadow), explicitly provision an authorized platform credential
scoped to flow_android; existing provider credential scopes are not silently changed. The existing
`node scripts/add-gateway-product.js flow_android --credential <approved-id>` operator tool requires
an explicit credential ID for Android. In enforce mode Android uses the existing shared pool;
Android-only credential scopes do not enlarge the shared pool for existing products.
Before rollout, verify real audio, OTP, two-account isolation, logout and disabled-feature
behavior in an isolated environment. Local mocked tests are not evidence of live Google provider
availability, production authentication, or actual Android hardware behavior.

## Transport diagnostics

Android Live sends provider PCM as soon as the socket can accept it. The Android
playback clock, not server delays, controls play-out speed. Never discard ordinary
speech/audio to hide overload: on an explicit provider interruption, only previous
unsent output PCM is removed, and on inbound capacity exhaustion the connection
closes with a rate-limit reason rather than silently dropping microphone frames.

The server emits two category-only events per Android request/session:

- `live_android_admission`: HTTP status, flags, expiry, concurrent read-only
  preparation/identity/shared-quota durations, durable admission, ticket issue,
  handler duration and elapsed HTTP time. No ticket, tokens, account or prompt.
- `live_android_terminal`: fixed close status/reason, ingress/egress frames and
  byte counters, peak inbound/outbound queue sizes and socket buffered bytes,
  discarded interrupted output bytes, provider send duration maximum, and
  optional first provider audio from ready/first input and provider activity-end
  to next audio measurements. No transcript, audio or tool content.

The existing `live_ready` durations separate waiting for the client hello and
provider connection. They are backend-side measurements, not the phone's actual
microphone-to-speaker latency. A first-input-to-output measurement includes user
speech and waiting; the provider activity-end-to-next-audio metric is emitted
only when an actual start/end pair is received without earlier response audio.

### Arrival jitter and truthful action status

Android retains 50 frames/second and 128 KiB/second sustained ingress limits
for audio plus control messages. Android audio can use up to three seconds of
frame credit (150 frames at 50 fps) but the refill rate remains 50 fps. The
byte burst budget stays 128 KiB, control messages keep their original
one-second frame burst budget, and per-frame, queued memory, session and total
microphone input limits still apply. This specifically covers the observed 57
and 75-frame arrival bursts from a paced real phone. This tolerates brief native AudioRecord, scheduler and
transport batching without retrying stale audio. The fixed observation window
peak frame/byte counts remain visible in terminal diagnostics. A frame or byte
budget rejection closes 4429 with a fixed diagnostic reason
`frame_rate_limited` or `byte_rate_limited`; queued-capacity failures retain
their distinct reasons. The client should still pace capture traffic without
catch-up bursts.

A negotiated Android workflow must be signaled before a spoken action promise.
Wait for its actual status. In particular, a `started` status only reports the
client requested a launch, not that the app is visible or the action completed.
Unsupported, not-run, rate-limited or review-required requests remain unexecuted;
an audio-only session cannot perform phone actions.

### Visible action routing and camera requests

In a negotiated Android workflow voice connection, clear current single requests
for visible scroll, a named navigation tap, Back, Camera shutter, front/rear
lens selection or selfie are signaled through the existing zero-argument
`android_workflow` tool before speaking an acknowledgment. Ordinary requests
do not trigger a redundant confirmation prompt; the installed client decides
whether the required functionality, foreground state, user speech evidence
and manually granted Android permissions are present. Missing functionality,
ambiguous targets and disallowed sensitive controls are not executed. A legacy
client can still report `requires_review` and that result must be honored.

This is a voice-routing change, not automatic camera permission, a new backend
action schema, screen access, arbitrary taps, or verification of a captured
photo. A status-only native launch or gesture receipt must never be described
as proof of selected camera facing or a saved selfie. Camera use must remain
visible and explicitly user-directed; there is no image upload or hidden
capture. The existing audio-only profile, other products, rate budgets,
authentication and control-text proposal schema are unchanged.


### Reviewed local messaging screen plans

An explicitly requested open-chat or unsent-draft workflow can be signaled
with the same zero-argument Android workflow tool. This includes a narrow,
deterministic current-utterance sequence: open a supported messaging app,
open a named chat, type a literal unsent reply. The client alone decides
which installed apps, visible controls and targets it can verify. It requires
local opt-in, a review showing the exact plan, an explicit in-app approval,
and current-screen checks before and after each step. Existing drafts must
not be overwritten. Older clients may decline these requests.

The Live model neither builds plans nor supplies names, message text, screen
content, coordinates or approval in the tool call. No screenshot, chat
history, observed screen content, credential or draft content is returned
through the tool; the status and optional fixed reason carry no screen content. The spoken
request itself uses the existing voice transport. There is no autonomous UI
planning or general screen sharing, no actual send, call, payment, deletion,
permission grant, or arbitrary UI execution. A user's reply request is
interpreted as an unsent draft only. Spoken assent is not client approval.

A requires-review status means the action was not executed; a partially
verified plan can report started, which is not completion. Completed means
only the client reports success preparing the reviewed local draft or
opening the requested chat. It is never evidence that a message was sent,
and the model must not claim sending or invent detailed screen evidence.
The user's phone is the source of the exact review and execution receipt.
Android control-text proposal schema, tool arguments, audio-only behavior,
other products, transport, limits and authorization remain unchanged.


### Android result diagnostics (Test10)

On a negotiated Android voice session with the existing zero-argument
`android_workflow` tool, a new ready limit boolean
`limits.android_tool_result_reason_v1=true` permits an optional `reason`
field beside the existing `response.status`. Clients must omit the field
unless this explicit extension is advertised. Older status-only frames
remain valid; no change applies to other product/tool contracts.

The only reason values are `accessibility_disabled`, `permission_denied`,
`plan_review_required`, `visual_consent_required`, `target_not_visible`,
`ambiguous_target`, `unsupported_action`, `app_not_available`,
`screen_changed`, `step_unverified`, `existing_draft`, `stale_request`,
`cancelled`, `busy`, `unavailable`, `capacity_limited` and
`invalid_request`. Unknown keys or reason values are rejected. Never include
free-form text, a screen title, chat data, message text, a raw error or a
credential. The relay can add a fixed server-owned explanation for the
provider; it is diagnostic only, never new authority or proof of completion.
The provider's occasional missing/null arguments normalize to an empty
object only for the negotiated Android zero-argument workflow; nonempty
objects, arrays or other malformed arguments are rejected.

### Optional static visual help (Test10, separate default-off gate)

This is a separate authenticated read-only Android gateway operation, not
Live screen sharing, video, an accessibility action generator or autonomous
device control. It requires **all three** server deployment flags:
`FLOW_ANDROID_ENABLED=true`, `GATEWAY_HTTP_ENABLED=true`, and the new
`FLOW_ANDROID_SCREEN_HELP_ENABLED=true` (default false). Only when enabled
does the public compatibility endpoint `GET /auth/capabilities` include
`android.screenHelpV1:true`, and the authenticated Android
`GET /v1/ai/models` list the enabled `android_screen_help` operation with
`kind:generate`, `models:["text_fast"]`, `tools:[]` and its limits.
The installed client checks both flags before offering upload; it must
not upload to older servers. This code does not enable the production flag.

The app must let the user explicitly capture one visible frame, redact/crop
it locally, present the *exact final encoded image preview* for review, and
obtain one explicit upload approval. Never capture/upload in the background,
retain raw frames, bypass secure windows, or auto-retry an unclear outcome.
The client consent header below is a marker, not a proof of pixel redaction
or a permission grant. Users should be warned that the image is sent to the
existing AI provider and may still contain sensitive screen details.

Send only after fresh verified Android v2 installation authentication,
with an ordinary bearer token, a fresh UUID `Idempotency-Key`, and
`X-Flow-Android-Visual-Consent: redacted-static-v1`:

```http
POST /v1/ai/generate
Content-Type: application/json
Authorization: Bearer <verified Android v2 token>
Idempotency-Key: <fresh UUID>
X-Flow-Android-Visual-Consent: redacted-static-v1
```

```json
{"operation":"android_screen_help","model":"text_fast","input":{"text":"describe_screen","images":[{"mimeType":"image/jpeg","data":"<base64 JPEG>"}]},"tools":[]}
```

Exactly one standard, padded base64, freshly encoded baseline one-scan JPEG
is accepted (maximum 256 KiB decoded, width/height each at most 1024 pixels).
No EXIF, comments, ICC or other appended/app metadata, embedded thumbnail,
progressive/multiple scan, multiple image, trailing data, files, history,
arbitrary question, system instruction, tools or other request fields. The
server checks this bounded container, not the correctness of pixel redaction.
The request text is the literal operation selector `describe_screen`, replaced
with a fixed server-owned question and read-only instruction. The selected
existing text model receives the single static image; there is no model
change, new credential, provider tool, automatic provider retry, or action
execution. Images, prompts and model text are not persisted by this gateway
operation; only existing idempotency digest/receipt and usage/timing metadata
are retained. Provider-side processing is governed by the service terms;
this is not a promise of provider zero-retention.

Successful response uses the existing read-only generation contract:
`{"request_id":"…","model_used":"text_fast","text":"…","usage":{…}}`
(optional usage and truncated indicator). The output is untrusted advisory
text, never an action plan or input for accessibility execution. The client
displays it only. An idempotent replay returns its existing request ID and
state without re-upload/answer replay; an uncertain outcome must not be
silently retried. Use the original key only for explicitly scoped status
handling. The existing Android product hourly limits (120 requests, 600,000
tokens, two concurrent), 15-second provider deadline, 512-token output cap
and 8 KiB response cap remain in effect; one image is counted by the existing
gateway token estimate. The feature remains default disabled until reviewed
and explicitly activated; tests use only synthetic non-user image data.

### Optional reviewed navigation proposals (Test11)

A separate default-off `FLOW_ANDROID_NAVIGATION_PLAN_ENABLED=true` gate also
requires the existing Android and HTTP gateway gates. Only then does
`GET /auth/capabilities` include `android.navigationPlanV1:true` and the verified
Android installation's `/v1/ai/models` list `android_navigation_plan`. This
operation does not change `android_control` or the Live workflow contract.

Use the existing authenticated `POST /v1/ai/generate` with a fresh UUID
`Idempotency-Key`, `{"operation":"android_navigation_plan","model":"text_fast","input":{"text":"Open WhatsApp, tap Chats, scroll down, then go back"},"tools":[]}`.
Only the current explicitly requested user utterance (maximum 1024 UTF-8 bytes)
is allowed. Never attach screen data, chat contents, history, secrets or
credentials. The fixed server classifier returns the normal gateway text field
containing exactly `{"actions":[...]}` with zero (unsupported) to four ordered
steps, as JSON. Allowed exact step shapes are `open_app` with `app`,
`open_settings` with `screen`, `tap_control` with `label`, `scroll_screen` with
`direction` (`up`, `down`, `left`, `right`), and `back_screen` with no arguments.
Tap and app labels must be literal named targets in the utterance. The server
rejects sensitive requests and malformed/unknown outputs, does not execute or
authorize anything, uses existing quotas and one bounded provider dispatch.

The client must not substitute this response for the user's authorization. It
must independently check requested action/target grounding, resolve a safe
local navigation control without screen uploads, explicitly review the exact
plan with the user, and reverify the local view after each step. Ambiguous or
unavailable targets, changed views, consequential actions, typing, sending,
credentials, payment, deletion, permission grants and settings mutation must
stop, never fall back to coordinates. Server lexical rejection is only defense
in depth, not proof that an arbitrary named screen control is safe. The client
must fail closed for actual unsafe targets and never allow a navigation step to
implicitly perform a consequential action. No provider or global flag changes
are part of the local candidate.

### Execution-first voice turns (Test11)

Device requests signal the zero-argument workflow silently, with at most one
call for current explicit speech. No launch/progress/success narration. Only
final not-run, denied, unavailable, started/unverified or failure outcomes may
receive a succinct actionable failure explanation. Local review and busy
state remain authoritative; background/incidental speech must not restart,
parallelize or cancel an active task. Only a clear user stop/cancel may be
handled by the client. Normal non-device conversational responses remain
available. This instruction changes only the negotiated Android workflow.
