# AiMagic Backend API Reference

Render production · 14 December 2026 · [02e83c1](https://github.com/thecoatcard/AiMagicBackend/commit/02e83c12e1e6a3976f0adc097a1120d03924a7c4) · https://aimagicbackend.onrender.com

See also the [Developer API guide](docs/api/GUIDE.md), [shared quota rollout](docs/SHARED_GATEWAY_ROLLOUT.md) and [release checks](docs/REMAINING_WORK.md).

All paths are relative to the server base URL, for example `https://your-host`. All bodies are JSON (`Content-Type: application/json`) unless an endpoint says multipart.

Local development uses port 3001 for Fastify and 3000 for Next. `PORT` overrides the Fastify default. Production and the Docker container listen on 3000 by default. Compose publishes the API on `AIMAGIC_HOST_PORT` (3001) and Grafana on `GRAFANA_HOST_PORT` (3002). Set both variables to retain a different host mapping. Set `FRONTEND_URL` to the Next origin for the mail callback and `CORS_ORIGINS` to any extra browser origins. Next uses `BACKEND_API_URL` for private HTTP and `NEXT_PUBLIC_API_BASE_URL` for the public Live origin. Match the backend's `WEB_BFF_SHARED_SECRET` to Next's server-only `BACKEND_WEB_BFF_SECRET`, and set `EMAIL_API_SECRET` on both servers.

## Contents

[Developer API and integrations](#15-developer-api-and-integrations)

1. [Conventions](#1-conventions)
2. [Authentication](#2-authentication)
3. [Gateway AI (`/v1/ai/*`)](#3-gateway-ai-v1ai)
4. [Live voice (WebSocket)](#4-live-voice-websocket)
5. [Legacy AI (`/v1/generate*`, `/v1/embeddings`)](#5-legacy-ai)
6. [Quota, usage and logs](#6-quota-usage-and-logs)
7. [Users](#7-users)
8. [Support tickets](#8-support-tickets)
9. [Tools, apps, announcements, referrals, payment info](#9-tools-apps-announcements-referrals-payment-info)
10. [Models](#10-models)
11. [Health and metrics](#11-health-and-metrics)
12. [Admin endpoints](#12-admin-endpoints)
13. [Owner endpoints](#13-owner-endpoints)
14. [Error code index](#14-error-code-index)

---

## 1. Conventions

### Roles

| Role | Meaning |
|---|---|
| `user` | Normal account. Default after first login. |
| `admin` | Can manage users, tickets, tools, announcements and see health and usage. Not rate limited. |
| `owner` | Full control (keys, models, queue, system config, audit log). Not rate limited. |

Each endpoint below lists its **Access** level. "Any" means any authenticated user. Roles only apply to the legacy session token (see section 2). Gateway `/v1/ai/*` endpoints need an installation token (or the web session token) instead.

### Plans

| Plan | Daily legacy requests |
|---|---|
| `free` | 5 |
| `premium` | 500 |

An owner can override these per plan (`PATCH /v1/admin/system/plan-limits`) or per user (`PATCH /v1/users/:email/limits`).

### Authentication header

```
Authorization: Bearer <token>
```

Query tokens (`?token=`) may be disabled by the server. On `/v1/ai/*` they are always rejected. Do not use them.

### Error shapes

Most endpoints return one of these:

```json
{ "error": "Human readable message", "code": "MACHINE_CODE" }
```

```json
{ "code": "MACHINE_CODE", "error": "Message", "request_id": "uuid" }
```

Schema validation failures (wrong type, missing required field) return `400` in Fastify's default shape:

```json
{ "statusCode": 400, "code": "FST_ERR_VALIDATION", "error": "Bad Request", "message": "body must have required property 'email'" }
```

### Common statuses

| Status | When |
|---|---|
| 400 | Invalid input |
| 401 | Missing, invalid or expired token |
| 403 | Role too low, blocked account, read-only support session |
| 404 | Resource missing |
| 429 | Rate limit or quota |
| 503 | Dependency (database, Redis, providers) unavailable, or maintenance mode |

### Global gates

After authentication, these apply to protected routes:

| Gate | Response |
|---|---|
| Maintenance mode on (admins bypass) | `503 { error, code: "MAINTENANCE_MODE" }` |
| Generation disabled by admin | `503 { error, code: "GENERATION_DISABLED" }` on legacy AI routes |
| Account blocked | `403 { error: "Account blocked", code: "ACCOUNT_BLOCKED" }` |
| Support (impersonation) session on a write | `403 { code: "IMPERSONATION_READ_ONLY" }` |
| Support session on `/v1/ai/*` | `403 { error: "Support sessions cannot use AI", code: "FORBIDDEN" }` |

Limits: request body 20 MB (gateway generate/stream accept up to 16 MB, embed 64 KB, live session create 4 KB). Multipart file limit 100 MB.

### Timestamps

ISO 8601 strings in UTC. Query windows use `YYYY-MM-DDTHH:mm:ss(.sss)Z`.

---

## 2. Authentication

There are three token kinds.

| Token | Obtained from | Used for |
|---|---|---|
| Session JWT | `POST /auth/verify` | Legacy API, admin panel, users, tickets, tools |
| Installation access token (v2) | `POST /auth/v2/installations/session` | `/v1/ai/*` for the apps `flow`, `interview`, `dictation`, `coatcard` |
| Web session token (v2) | `POST /auth/v2/web/session` (called by the web BFF) | `/v1/ai/*` for product `web` |

### 2.1 Email OTP login (session JWT)

#### `POST /auth/login`

Send a 6 digit OTP to the email. Access: public. Throttled: 5 per minute per IP, 3 per 10 minutes per email.

For a per-app session, send the same optional `client` on login and verification. The accepted values are `web`, `flow`, `dictation`, `interview`, `extension`, `cli`, `coatcard` and `admin-mobile`. Login echoes the accepted client as `session_client`. Staff mobile sign-in requires a staff account and uses its own OTP. Omitting the client selects the legacy shared session.

Body:

| Field | Type | Required |
|---|---|---|
| `email` | string (email) | yes |

Response `200`:

```json
{ "message": "OTP sent to your email. It expires in 10 minutes.", "isNewUser": true }
```

Errors: `403 NOT_WHITELISTED`, `429 RATE_LIMITED`, `502 EMAIL_ERROR`, `503 REGISTRATION_DISABLED`, `503 UNAVAILABLE`.

#### `POST /auth/verify`

Verify the OTP and get a session token. Access: public. Throttled: 10 per minute per IP, 10 per 10 minutes per email.

Body:

| Field | Type | Required | Notes |
|---|---|---|---|
| `email` | string (email) | yes | |
| `otp` | string | yes | Exactly 6 digits |
| `referralCode` | string | no | Applied only on first signup |

Response `200`:

```json
{ "token": "<jwt>", "message": "Logged in successfully." }
```

If the user has too many sessions, the oldest one is invalidated and the message says so. Errors: `401 OTP_INVALID` (`error` holds the reason, such as `too_many_attempts`), `429 RATE_LIMITED`.

#### `POST /auth/logout`

Invalidate the current session. Access: any. Response `200`: `{ "message": "Logged out successfully." }`

#### `GET /auth/me`

Access: any. Response `200`: `{ "email": "a@b.com", "role": "user" }`

### 2.2 Installation sessions (desktop and mobile apps)

#### `GET /auth/v2/coatcard/live/availability`

With the original session JWT, check for `{"available":true}` before enrolling for voice. The response is uncached. Support, impersonated, admin-mobile and v2 sessions are ineligible. The check requires a working relay and an eligible credential. It neither reserves capacity nor calls the provider.

When available, send the following body to the installation session endpoint with the same JWT.

```json
{"product":"coatcard","purpose":"coatcard_live","platform":"windows","version":"1.0"}
```

The optional purpose triggers a second availability check before enrollment. Another product gets 400 INVALID_REQUEST, an ineligible session gets 403 FORBIDDEN and unavailable voice gets 503 GATEWAY_UNAVAILABLE. On success use the installation access token for section 4.

#### `POST /auth/v2/installations/session`

Exchange a session JWT for an installation token pair. Support and staff mobile sessions receive `403`.

Body:

| Field | Type | Required | Notes |
|---|---|---|---|
| `product` | string | yes | `flow`, `interview`, `dictation`, `coatcard`. Coatcard uses legacy HTTP inference and gateway Live voice. Check `/v1/ai/models` for available operations. |
| `platform` | string | yes | `windows`, `macos`, `linux`, `android` |
| `version` | string | yes | App version, 1 to 100 chars |
| `public_key` | string | no | 16 to 4096 chars |

Response `200`:

```json
{
  "installation_id": "uuid",
  "product": "flow",
  "access_token": "<jwt>",
  "access_expires_in": 900,
  "refresh_token": "<opaque>",
  "refresh_expires_at": "2026-12-31T00:00:00.000Z",
  "user": { "email": "a@b.com", "role": "user", "plan": "free" }
}
```

Errors include `403 ACCOUNT_UNAVAILABLE`, `403 FORBIDDEN`, `409 SESSION_SUPERSEDED` on a competing login and `503 UNAVAILABLE` on a temporary storage failure.

#### `POST /auth/v2/installations/refresh`

Rotate the refresh token. Access: public (the refresh token is the credential).

Body: `{ "refresh_token": "<32-256 chars>", "installation_id": "<8-128 chars>" }` (both required).

Response `200` returns the rotated token pair, installation ID, product and user. A 30-second retry window permits recovery from a lost response. Later reuse revokes the family. A mismatched installation ID is rejected before rotation.

Errors: `401 UNAUTHORIZED` (`Invalid refresh token` or `Refresh token replayed`), `403 FORBIDDEN` (installation mismatch).

#### `POST /auth/v2/installations/logout`

Body: `{ "refresh_token": "...", "installation_id": "..." }` (`refresh_token` required, `installation_id` optional). Access: public. Response `200`: `{ "logged_out": true }`

Logout resolves the installation from the refresh token. An unknown token or a mismatched ID leaves other installations untouched. Web logout uses the same binding with the server-only BFF header. A v2 access token sent to `POST /auth/logout` signs out its own installation.

### 2.3 Web sessions (BFF only)

These three endpoints are meant for the first-party web server, not browsers. They need the header `x-web-bff-secret: <shared secret>`; otherwise `503 UNAVAILABLE`.

| Endpoint | Body | Response |
|---|---|---|
| `POST /auth/v2/web/session` (also needs `Authorization: Bearer <session JWT>`) | `{ "version"?: string }` | `{ access_token, access_expires_in, refresh_token, refresh_expires_at, user: {email, role, plan} }` |
| `POST /auth/v2/web/refresh` | `{ "refresh_token": string }` | Same shape as above |
| `POST /auth/v2/web/logout` | `{ "refresh_token": string }` | `{ "logged_out": true }` |

### 2.4 Support impersonation

Used by the owner to view the app as a user (read only).

#### `POST /auth/impersonation/exchange`

Access: public (the grant is the credential). Body: `{ "grant": string(32-128, [A-Za-z0-9_-]), "tab_nonce": string(16-128, [A-Za-z0-9_-]) }`. Response `200`: support session payload (token and `impersonating` email). Error `401 UNAUTHORIZED` for an invalid or expired grant.

#### `POST /auth/impersonation/revoke`

Header `Authorization: Bearer <support token>`. Response `200`: `{ "revoked": true }`. Errors: `401`, `403 FORBIDDEN` (not a support token).

Grants are created with `POST /v1/users/:email/impersonation-grant` (owner).

---

## 3. Gateway AI (`/v1/ai/*`)

The modern AI API. It uses installation tokens (section 2.2) or the web session token. The product is fixed by the token (`web`, `flow`, `interview`, `dictation`, `coatcard`), and each product has fixed operations.

Common rules:

- Header `Authorization: Bearer <access_token>` required. Otherwise `401 { code: "UNAUTHORIZED", error: "Installation session required" }`.
- `generate`, `stream`, `embed` and live session creation also need `Idempotency-Key: <1-128 chars of A-Z a-z 0-9 . _ : ->`. Reusing a key with the same body replays the original request state. Reusing it with a different body gives `409 IDEMPOTENCY_CONFLICT`.
- Responses are `Cache-Control: no-store` on read endpoints.
- Quota is counted per installation product per hour (see limits below), not the legacy daily quota.

### 3.1 Products and operations

| Product | Operation | Kind | Model alias | Tools |
|---|---|---|---|---|
| web | `web_chat` | stream | `text_fast` | none |
| web | `web_generate` | generate | `text_fast` | none |
| web | `web_embed` | embed | `embed_default` | none |
| web | `web_live` | live | `live_voice` | none |
| flow | `flow_chat` | stream | `text_fast` | `google_search` |
| flow | `flow_solve` | generate | `text_fast` | none |
| flow | `flow_ask` | generate | `text_fast` | `google_search` |
| flow | `flow_cleanup` | generate | `text_fast` | none |
| flow | `flow_command` | generate | `text_fast` | none |
| flow | `flow_speak` | speak | `tts_default` | none |
| flow | `flow_live` | live | `live_stt` | none |
| interview | `interview_chat` | stream | `text_fast` | none |
| interview | `interview_answer` | generate | `text_fast` | none |
| interview | `interview_agent` | generate | `text_fast` | `google_search` |
| interview | `interview_live` | live | `live_voice` | `report_question` |
| dictation | `dictation_cleanup` | generate | `text_fast` | none |
| dictation | `dictation_ask` | generate | `text_fast` | `google_search` |
| dictation | `dictation_command` | generate | `text_fast` | none |
| coatcard | `coatcard_live` | live | `live_voice` | `maya_chat` (optional) |
| dictation | `dictation_speak` | speak | `tts_default` | none |
| dictation | `dictation_live` | live | `live_stt` | none |

Always call `GET /v1/ai/models` for the live truth; the table can change with the policy version (currently `2026-12-22.1`).

Per class limits (current policy):

| Class | Used by | Max input | Max output tokens | Requests/hour | Tokens/hour | Concurrent | History turns | Attachments |
|---|---|---|---|---|---|---|---|---|
| stream | `*_chat` | 48 KiB text | 8192 | 120 | 400,000 | 2 | 40 | 8 (6 MiB each, 10 MiB total) |
| long | solve, ask, answer, agent, generate | 48 KiB text | 4096 | 120 | 300,000 | 2 | 20 | 4 (4 MiB each, 8 MiB total) |
| short | cleanup, command | 16 KiB text | 2048 | 600 | 300,000 | 4 | 0 | 0 |
| embed | `web_embed` | 32 KiB | n/a | 120 | 200,000 | 2 | n/a | n/a |

Interview overrides the standard HTTP quotas with 600 requests, 2,000,000 tokens and four concurrent requests. Short operations allow 8 KiB of system instructions. Long and streaming operations allow 16 KiB. In shared enforce mode standard HTTP requests use account-wide hourly caps. Live keeps its own policy.

### 3.2 `GET /v1/ai/models`

Capability discovery for the caller's product.

Response `200`:

```json
{
  "policy_version": "2026-12-22.1",
  "product": "flow",
  "operations": [
    {
      "operation": "flow_chat",
      "kind": "stream",
      "models": ["text_fast"],
      "tools": ["google_search"],
      "enabled": true,
      "limits": {
        "max_input_bytes": 49152,
        "max_output_tokens": 8192,
        "max_history_turns": 40,
        "max_attachments": 8,
        "max_attachment_bytes": 6291456
      }
    }
  ]
}
```

Limits keys by kind: live gives `max_session_ms`, `max_audio_frame_bytes`, `max_message_bytes`, `max_frames_per_second`. Embed gives `max_input_bytes`, `max_texts`, `dimensions`. Others give the generate keys shown above.

### 3.3 `GET /v1/ai/status`

Response `200`:

```json
{ "status": "available", "policy_version": "2026-12-22.1", "product": "flow", "capabilities": { "http": true, "live": true } }
```

`status` is `available` or `unavailable`.

### 3.4 `POST /v1/ai/generate`

One shot text generation. Max body 16 MiB.

Headers: `Authorization`, `Idempotency-Key`.

Body (no other top level fields allowed):

| Field | Type | Required | Notes |
|---|---|---|---|
| `operation` | string | yes | A generate operation of your product, such as `flow_solve`. Pattern `^[a-z][a-z0-9_-]{0,63}$` |
| `model` | string | yes | A model alias from `/v1/ai/models`, such as `text_fast` |
| `input` | object | yes | See below |
| `tools` | string[] | no | Up to 16 unique tool names allowed for the operation, such as `["google_search"]` |

`input` fields (no others allowed):

| Field | Type | Rules |
|---|---|---|
| `text` | string | Required, non-empty |
| `systemInstruction` | string | Non-empty, max 16 KiB (the profile may allow less) |
| `history` | array of `{ role: "user"\|"model", text: string }` | 1 to 100 turns (profile caps it lower) |
| `images` | array of `{ mimeType, data }` | 1 to 16, mime `image/jpeg`, `image/png`, `image/webp`, `image/gif`, `data` is base64, max 8 MiB decoded |
| `files` | array of `{ mimeType, data }` | 1 to 16, mime `application/pdf`, `text/plain`, base64, max 8 MiB decoded |
| `temperature` | number | 0 to 2 |
| `thinkingBudget` | integer | 0 to 24576 |
| `responseFormat` | string | Only `"json"` |

Example:

```bash
curl -X POST $BASE/v1/ai/generate \
  -H "Authorization: Bearer $ACCESS" \
  -H "Idempotency-Key: 6f1c2a7e-0001" \
  -H "Content-Type: application/json" \
  -d '{"operation":"flow_solve","model":"text_fast","input":{"text":"What is 17 * 23?"}}'
```

Response `200`:

```json
{
  "request_id": "uuid",
  "model_used": "text_fast",
  "text": "391",
  "usage": { "source": "observed", "input_tokens": 12, "output_tokens": 3, "total_tokens": 15 }
}
```

`usage` is present when known.

Other outcomes:

| Status | Body | Meaning |
|---|---|---|
| 200 / 202 | `{ request_id, state }` | Replay of an earlier request with the same key. `202` while still running (`ADMITTED`, `RESERVED`, `DISPATCHING`), `200` when final (`SUCCEEDED`, `FAILED`, `CANCELLED`). The original answer text is not replayed. Poll `/v1/ai/requests/:id` for state |
| 400 | `INVALID_REQUEST` | Bad body or bad `Idempotency-Key` |
| 401 | `UNAUTHORIZED` | No installation session |
| 403 | `CAPABILITY_DENIED` | Operation, model, tool, size, history or attachment not allowed for the product |
| 409 | `IDEMPOTENCY_CONFLICT`, `OUTCOME_UNKNOWN`, `REQUEST_CANCELLED` | See codes |
| 429 | `QUOTA_EXCEEDED` with optional `quota_reason`: `requests`, `tokens`, `concurrent`, `recovering` | Hourly quota |
| 502 | `PROVIDER_FAILED`, `INVALID_PROVIDER_RESPONSE` | Upstream failure |
| 503 | `GATEWAY_UNAVAILABLE` | Gateway disabled or down |

### 3.5 `POST /v1/ai/stream`

Same body and headers as generate, but for `stream` operations such as `flow_chat`, `web_chat`, `interview_chat`. The response is Server-Sent Events.

Response headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Request-Id`.

Each event looks like:

```
id: 3
event: delta
data: {"event_id":3,"request_id":"uuid","text":"Hello"}

```

| Event | Data fields | Meaning |
|---|---|---|
| `started` | `event_id`, `request_id`, `model_used` | First event, always |
| `delta` | `event_id`, `request_id`, `text` | A text chunk. Concatenate in order |
| `completed` | `event_id`, `request_id`, `model_used`, `state: "SUCCEEDED"`, `usage` (object or null) | Last event on success |
| `error` | `event_id`, `request_id`, `code`, `error`, `state` | Last event on failure. `code` is `PROVIDER_FAILED`, `REQUEST_CANCELLED`, `OUTCOME_UNKNOWN`, `GATEWAY_UNAVAILABLE` (and the stream can also be cut with limit errors) |

Before the first event, failures return a normal JSON error (same as generate: 400, 401, 403, 409, 429, 503). Closing the connection cancels the request. Stream limits per request: 4096 events, 16 KiB per event, 1 MiB total.

JavaScript example (fetch + manual SSE parse):

```js
const res = await fetch(`${BASE}/v1/ai/stream`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${access}`, 'Idempotency-Key': crypto.randomUUID(), 'Content-Type': 'application/json' },
  body: JSON.stringify({ operation: 'flow_chat', model: 'text_fast', input: { text: 'Tell me a joke' } }),
});
const reader = res.body.getReader();
const decoder = new TextDecoder();
let buf = '';
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += decoder.decode(value, { stream: true });
  let i;
  while ((i = buf.indexOf('\n\n')) >= 0) {
    const frame = buf.slice(0, i); buf = buf.slice(i + 2);
    const event = /^event: (.+)$/m.exec(frame)?.[1];
    const data = JSON.parse(/^data: (.+)$/m.exec(frame)[1]);
    if (event === 'delta') process.stdout.write(data.text);
  }
}
```

### 3.6 `POST /v1/ai/embed`

Body (max 64 KB):

| Field | Type | Required | Notes |
|---|---|---|---|
| `operation` | string | yes | `web_embed` |
| `model` | string | yes | `embed_default` |
| `input` | object | yes | Exactly `{ "texts": string[] }`, 1 to 32 non-empty strings |

`tools` is not allowed. Response `200`:

```json
{ "request_id": "uuid", "model_used": "embed_default", "embeddings": [[0.01, -0.02, "... 768 numbers"]], "usage": { "source": "observed", "total_tokens": 9 } }
```

One vector per input text, in order, each with 768 dimensions. Errors are the same as generate.

### 3.7 `GET /v1/ai/requests/:requestId`

State of one gateway request owned by the caller. `requestId` is a UUID.

Response `200`:

```json
{
  "request_id": "uuid",
  "state": "SUCCEEDED",
  "operation": "flow_solve",
  "created_at": "2026-12-04T10:00:00.000Z",
  "updated_at": "2026-12-04T10:00:02.000Z",
  "usage": { "source": "observed", "input_tokens": 12, "output_tokens": 3, "total_tokens": 15 }
}
```

`state` values: `ADMITTED`, `RESERVED`, `DISPATCHING`, `SUCCEEDED`, `FAILED`, `CANCELLED`, `UNRESOLVED`. `usage` is `null` when not available. Errors: `404 NOT_FOUND` (also for a request owned by someone else), `503 GATEWAY_UNAVAILABLE`.

### 3.8 `GET /v1/ai/usage`

Token and byte totals for the caller's account and product.

Query (both required, only these two allowed): `from`, `to` as UTC ISO timestamps. Window must be positive and at most 31 days.

Response `200`:

```json
{
  "from": "2026-12-01T00:00:00.000Z",
  "to": "2026-12-04T00:00:00.000Z",
  "observed":  { "event_count": 40, "counters": { "input_tokens": 1200, "output_tokens": 800, "total_tokens": 2000 } },
  "estimated": { "event_count": 3, "audio_event_count": 5, "counters": { "audio_input_bytes": 960000, "audio_input_duration_ms": 30000 } },
  "missing":   { "event_count": 1 }
}
```

Possible counter names: `input_tokens`, `output_tokens`, `total_tokens`, `cached_input_tokens`, `reasoning_tokens`, `audio_input_bytes`, `audio_output_bytes`, `audio_input_duration_ms`, `audio_output_duration_ms`. A counter appears only when at least one event reported it. Relay PCM byte and duration counters always appear under `estimated`, even when the same event has observed provider tokens. The optional `estimated.audio_event_count` counts all events with relay audio counters; the primary `event_count` buckets remain exclusive. Recent event usage and live usage checkpoints include `audio_source: "estimated"` when relay audio counters are present. Errors: `400 INVALID_REQUEST`, `503 GATEWAY_UNAVAILABLE`.

### 3.9 `GET /v1/ai/usage/events`

Paged list of the caller's usage events, newest first.

Query (only these allowed): `limit` (string 1 to 100, default 25), `cursor` (opaque, from `next_cursor`).

Response `200`:

```json
{
  "events": [
    {
      "event_id": "attempt-final:uuid",
      "request_id": "uuid",
      "operation": "flow_chat",
      "status": "SUCCEEDED",
      "occurred_at": "2026-12-04T10:00:02.000Z",
      "latency_ms": 1800,
      "retries": 0,
      "usage": { "source": "observed", "total_tokens": 15 }
    }
  ],
  "next_cursor": null
}
```

`status` is `SUCCEEDED`, `FAILED`, `CANCELLED` or `UNRESOLVED`. `next_cursor` is `null` on the last page.

---

### 3.10 POST /v1/ai/speak

Use the installation bearer token and a fresh Idempotency-Key. For Dictation substitute `dictation_speak` in this Flow example.

```json
{"operation":"flow_speak","model":"tts_default","input":{"text":"Your notes are ready."}}
```

Supply only nonblank text in input, up to 1,200 UTF-16 code units and 4,800 UTF-8 bytes. Omit tools. The result includes `audio`, `mime_type` and `sample_rate`.

## 4. Live voice (WebSocket)

Real-time audio sessions (speech to text, voice chat, interview agent). Create a session over HTTP, then connect with the one-use ticket.

### Coatcard desktop chat

Start with `{"operation":"coatcard_live","model":"live_voice","tools":["maya_chat"]}` using a Coatcard installation token. Omitting tools keeps the voice-only setup. The gateway supplies Maya’s voice instructions and advertises a single desktop function for opted-in sessions.

A `maya_chat` call carries `args.request`, a natural-language request for the desktop agent. Route it through chat with the active workspace, mode and permission prompts. Return a `tool_result` with the matching call ID and name, plus a response object containing the result or an error. Cancel pending work on `tool_cancel` or disconnect. A tool request never grants approval.

### 4.1 `POST /v1/ai/live/sessions`

Headers: `Authorization`, `Idempotency-Key`. Body (max 4 KB, no other fields):

| Field | Type | Required |
|---|---|---|
| `operation` | string | yes. A live operation: `web_live`, `flow_live`, `interview_live`, `dictation_live`, `coatcard_live` |
| `model` | string | yes. `live_voice` or `live_stt` as listed by `/v1/ai/models` |
| `tools` | string[] | Optional. `interview_live` accepts `report_question`. `coatcard_live` accepts `maya_chat`. |

Response `201`:

```json
{
  "session_id": "uuid",
  "installation_id": "uuid",
  "ticket": "<one-use string>",
  "ticket_expires_at": "2026-12-04T10:00:30.000Z",
  "connect_path": "/v1/ai/live/connect",
  "subprotocol": "aimagic-live.v1",
  "limits": { "max_session_ms": 300000, "max_audio_frame_bytes": 32768, "max_message_bytes": 262144, "max_frames_per_second": 50 }
}
```

Send both returned IDs in the first WebSocket `hello`. The ticket lives 30 seconds. If unused, the session is cancelled. Replay with the same `Idempotency-Key` returns `200 { session_id, state }`.

Errors: `400 INVALID_REQUEST`, `401 UNAUTHORIZED`, `403 CAPABILITY_DENIED`, `409 IDEMPOTENCY_CONFLICT`, `429 QUOTA_EXCEEDED`, `503 GATEWAY_UNAVAILABLE`.

### 4.2 `DELETE /v1/ai/live/sessions/:sessionId`

Cancel a session you own. Responses: `200 { session_id, state: "CANCELLED" }` (closed now), `200 { session_id, state }` (already finished), `202 { session_id, state: "OPEN" }` (cancel requested, still closing), `404 NOT_FOUND`, `503`.

### 4.3 WebSocket connect

Open `wss://host/v1/ai/live/connect` with two subprotocols:

```js
new WebSocket(`${WS_BASE}/v1/ai/live/connect`, ['aimagic-live.v1', `ticket.${ticket}`]);
```

The server selects `aimagic-live.v1`. The ticket is consumed on connect.

Client to server:

| Frame | Type | Fields | Notes |
|---|---|---|---|
| `{"type":"hello"}` | text | `session_id`, `installation_id` | Send first (within 5 s) |
| Audio | binary | raw PCM 16 kHz 16-bit mono | Max `max_audio_frame_bytes` per frame |
| `audio_end` | text | optional `cleanup: { system: string }` (max 16,384 chars) | Marks end of speech. With `cleanup`, the server also returns cleaned text |
| `text` | text | `text` (max 32,768 chars), optional `image: { mime, data }` | Send text in the session |
| `video` | text | `mime` (`image/jpeg`, `image/png`), `data` (base64) | A screen or camera frame |
| `tool_result` | text | `call_id`, `name`, `response` (object) | Answer to a `tool_call` |
| `reauth` | text | `access_token` | Extend the session when `auth_expiring` arrives |
| `ping` | text | optional `id` | Server answers `pong` |
| `close` | text | none | Graceful end |

Server to client (all JSON text, except audio which is binary):

| Frame | Fields | Meaning |
|---|---|---|
| `ready` | session info | Upstream connected, you can send audio |
| binary | PCM 24 kHz 16-bit mono | Model audio (voice sessions) |
| `transcript` | `role` (`input`/`output`), `text`, `final` | Speech transcript |
| `text` | `text` | Model text |
| `tool_call` | `call_id`, `name`, `args` | Run the tool, reply with `tool_result` |
| `tool_cancel` | `call_ids` | Cancel pending tool calls |
| `turn_complete`, `interrupted` | none | Turn boundaries |
| `cleanup_started`, `cleaned` | `cleaned` has `source`, `text` (or null) | Result of audio_end cleanup |
| `usage_checkpoint` | `sequence`, `usage` | Periodic usage |
| `auth_expiring` | `expires_at`, `grace_ms` | Send `reauth` before the grace ends |
| `auth_extended` | `expires_at` | Reauth accepted |
| `warning` | `code` (`TOOL_NOT_ALLOWED`, `DRAINING`) | Non fatal |
| `pong` | optional `id` | Reply to ping |
| `closing` | `code`, `message`, `close_code` | Sent right before the server closes |

Close codes:

| Code | Meaning |
|---|---|
| 1000 | Normal |
| 1001 | Server draining, reconnect later |
| 1009 | Frame too big |
| 4400 | Invalid frame |
| 4401 | Token expired |
| 4403 | Forbidden (session does not belong to this installation) |
| 4408 | Idle timeout |
| 4409 | Session limit (duration or input budget) |
| 4410 | Revoked |
| 4429 | Too many frames |
| 4500 | Provider session failed |
| 4503 | Gateway unavailable |
| 4508 | Client too slow reading |

Session limits (current policy): `flow_live` and `dictation_live` 5 minutes, `interview_live` 15 minutes, `web_live` 10 minutes. Audio in at most 256 to 512 KiB per second.

---

## 5. Legacy AI

Older API using the session JWT and the daily plan quota. Rate limited per minute (default 60 per user, admin settable) and per day (plan based). Admin and owner skip limits. A failed call refunds the quota.

Rate limit errors (all `429`):

```json
{ "error": "Rate limit exceeded: max 60 requests per minute", "code": "RATE_LIMIT_EXCEEDED", "reset_in_seconds": 41 }
```

```json
{ "error": "Daily quota exceeded: max 5 requests per day (free plan)", "code": "DAILY_LIMIT_EXCEEDED", "limit": 5, "reset_in_seconds": 3600 }
```

Access for the endpoints below: any authenticated user, generation must be enabled.

### 5.1 `POST /v1/generate`

Body:

| Field | Type | Notes |
|---|---|---|
| `prompt` | string | Min 1 char. One of `prompt`, `images`, `files`, `parts` is required |
| `images` | array (max 16) | `{ type?: "base64"\|"url", mimeType, data?, url? }`. mime: `image/jpeg`, `image/png`, `image/gif`, `image/webp`. `base64` needs `data`. `url` must be `https://` |
| `files` | array (max 5) | `{ mimeType, data (base64), name? }`. mime: pdf, xlsx, xls, csv, mp4, webm, quicktime, webm/wav/mp3/mpeg/ogg audio |
| `model` | string | Must be a supported model or in the active fallback chain, else `400 INVALID_MODEL`. Default: the configured primary model with fallbacks |
| `temperature` | number 0 to 2 | |
| `maxOutputTokens` | integer >= 1 | |
| `systemInstruction` | string 1 to 32768 chars | Legacy generation and streaming only. Gateway profiles have separate UTF-8 byte caps. |
| `history` | array (max 200) | `{ role: "user"\|"model"\|"function", text?, parts? }` |
| `thinkingBudget` | integer 0 to 24576 | |
| `responseModalities` | string[] | For example `["AUDIO"]` |
| `speechConfig` | object | Provider speech config |
| `parts` | object[] | Raw provider parts |
| `tools` | object[] | Provider tool declarations |
| `toolConfig` | object | Provider tool config |

Response `200`:

```json
{
  "text": "Hello!",
  "audio": null,
  "mimeType": null,
  "functionCalls": null,
  "model": "gemini-3.5-flash-lite",
  "usageMetadata": { "promptTokenCount": 5, "candidatesTokenCount": 3, "totalTokenCount": 8 },
  "request_id": "uuid",
  "retries": 0,
  "latency_ms": 640
}
```

For audio responses, a single provider part is returned as base64 `audio` and its `mimeType`. Multiple raw PCM parts with identical declared MIME types are combined into one `audio` buffer. If parts cannot safely share a raw stream (such as WAV containers or mixed MIME formats), `audio` and `mimeType` still refer to the first part, and `audioParts` contains the ordered `{ data, mimeType }` parts for clients that support them.

The server retries across keys and models automatically. Errors: `400 BAD_REQUEST`, `400 INVALID_MODEL`, `429` (limits above), `502 UPSTREAM_ERROR`, `502 EMPTY_RESPONSE`, `503 NO_MODELS`, `503 POOL_EXHAUSTED`, `503 NO_KEYS`, `503 DEADLINE_EXCEEDED`, `503 RETRIES_EXHAUSTED`. Provider HTTP errors pass the provider status as `code`.

Basic input validation runs before charging. If the service rejects a model or file during validation after the quota gate, it credits the charge.

### 5.2 `POST /v1/generate/stream`

Same body as `/v1/generate`. Response is `text/event-stream` forwarding the provider stream: each `data:` line is a JSON chunk in Gemini format (`candidates[0].content.parts[0].text`). On failure mid stream the server writes `data: {"error":"Stream interrupted: ...","code":"STREAM_ERROR"}` (or `STREAM_IDLE_TIMEOUT`) and ends. Failures before the first byte return JSON: `400`, `429`, `502`, `503 DEADLINE_EXCEEDED`, `503 RETRIES_EXHAUSTED`.

Legacy stream accounting records only the latest valid provider token snapshot from SSE `usageMetadata`; cumulative snapshots are not added together. Missing token metadata stays absent. Server accounting records success only after a successful provider finish reason or a valid done marker following provider output; an early EOF does not rewrite the forwarded SSE body.

### 5.3 `POST /v1/embeddings`

Body: `{ "text": string | string[] (required), "model"?: string }`. Batches contain 1–32 texts. If omitted, `model` defaults to `gemini-embedding-2-preview`. Also supported: `gemini-embedding-2` and `gemini-embedding-001`. Other model IDs (including unknown configured Coatcard variants) return 400 INVALID_MODEL before quota or provider calls. Response `200`: the provider embedding result plus `model`, `request_id`, `retries`, `latency_ms` (single text: `embedding.values`; array: `embeddings`). Errors as in 5.1.

### 5.4 `POST /v1/generate/batch`

Queue up to 100 prompts. Every prompt counts toward quota.

Body: `{ "prompts": string[] (1-100, required), "model"?, "temperature"?, "maxOutputTokens"? }`.

Response `200`:

```json
{
  "batch_id": "uuid",
  "total": 2,
  "jobs": [ { "job_id": "uuid", "request_id": "uuid", "prompt_index": 0 }, { "job_id": "uuid", "request_id": "uuid", "prompt_index": 1 } ],
  "status_url": "/v1/queue/batch/<batch_id>"
}
```

If queue admission could not be confirmed, status is `202` and the body adds `admission_status: "unknown"`. Poll the status URL.

### 5.5 `GET /v1/queue/batch/:batchId`

Access: owner of the batch, or owner role. Response `200`:

```json
{
  "batch_id": "uuid", "total": 2, "completed": 1, "failed": 0, "pending": 1,
  "jobs": [
    { "job_id": "uuid", "prompt_index": 0, "state": "completed", "result": { "text": "..." } },
    { "job_id": "uuid", "prompt_index": 1, "state": "active" }
  ]
}
```

Job `state`: `waiting`, `active`, `completed`, `failed`, `delayed`, `deleted` (result expired). Failed jobs carry `error`. Errors: `403 FORBIDDEN`, `404`.

---

## 6. Quota, usage and logs

### `GET /v1/quota`

Access: any. Response `200`:

```json
{ "plan": "free", "used_today": 2, "limit": 5, "remaining": 3, "reset_in_seconds": 41000, "plan_details": { "label": "Free", "daily_requests": 5 } }
```

For admin and owner: `plan` is the role, and `limit`, `remaining`, `reset_in_seconds` are `null`.

### `GET /v1/usage`

Legacy request statistics. Normal users see their own, admin and owner see everyone. Response `200`:

```json
{
  "overall": { "total_requests": 120, "total_retries": 4, "avg_latency_ms": 900, "max_latency_ms": 7000 },
  "by_model": [ { "model": "gemini-3.5-flash-lite", "requests": 100, "success": 98, "avg_latency_ms": 850 } ],
  "by_status": { "success": 118, "error": 2 }
}
```

`overall` is `null` when there is no data.

### `GET /v1/usage/services`

Per product breakdown (Web App, AiMagic Flow, Dictation, Interview, Coatcard AI, Legacy Web API) for the caller. Coatcard AI is returned as a zero-usage row even when no usage has been recorded.

Query: `days` (1 to 30, default 30). Response `200`:

```json
{
  "days": 30, "daily_used": 12, "daily_limit": 500,
  "total_requests_today": 12, "total_requests_window": 340,
  "services": [ { "service": "flow", "requests_today": 5, "requests_window": 120 } ]
}
```

Each service row also carries labels and token counts (such as `label`, tokens and limit ceilings). Outcome counts distinguish `succeeded`, `failed`, and `cancelled`; a cancelled legacy stream contributes to request totals but not to failures.

### `GET /v1/logs`

Request log. Normal users see only their own.

Query: `limit` (1-MAX, default set by server), `skip`, `model`, `status` (`success`, `error`, `exhausted`), `user_email` (honoured for admin and owner only). Response `200`: `{ "total": 10, "limit": 50, "skip": 0, "logs": [ { request_id, user_email, model, status, latency_ms, retries, created_at, ... } ] }`.

### Admin and owner analytics

| Endpoint | Access | Query | Response |
|---|---|---|---|
| `GET /v1/analytics/users` | admin | `limit` 1-100 (20), `days` 1-90 (7) | `{ days, users: [{ email, total_requests, success_count, error_count, avg_latency_ms, last_request }] }` |
| `GET /v1/analytics/time-series` | owner | `interval` `hour`\|`day` (day), `days` 1-90 (7) | `{ interval, days, buckets: [{ _id: {year,month,day,hour?}, total, success, errors, avg_latency_ms }] }` |
| `GET /v1/analytics/errors/summary` | owner | `days` 1-90 (7) | `{ days, by_type: {type: n}, by_model: {model: n}, recent: [...10 errors] }` |
| `GET /v1/errors` | owner | `limit`, `skip`, `type`, `model` | `{ total, limit, skip, errors: [...] }` |
| `GET /v1/logs/export` | owner | `days` 1-90 (7), `limit` 1-10000 (5000) | CSV file (`text/csv`) with columns `request_id,user_email,model,status,latency_ms,retries,created_at` |
| `DELETE /v1/logs` | owner | `older_than_days` >= 1 (30) | `{ deleted: n, cutoff: "ISO" }` |

For owner web traffic and instability, `scope=portfolio` opts in on time series and error summary only (up to 31 days).
The default remains legacy-only. Portfolio uses bounded, half-open UTC windows and separately sourced legacy request logs and gateway usage events.
The API reports coverage: `from`, `to`, and `legacy_from` (legacy logs have a 15-day retention policy).
Older buckets are gateway-only, not evidence of no historical legacy traffic. The gateway counts only attributable, persisted events; unpublished or in-flight activity is not included.

Traffic volume is logical requests, with gateway attempts shown separately in the corresponding request bucket. A retry does not add another gateway request.
Failed, cancelled and unresolved are separate outcomes. The reported average latency uses legacy measurements only and is null without such samples.
Instability adds grouped gateway outcomes separately from legacy error diagnostics; neither source invents per-model gateway failure reasons. Legacy detail records and the users endpoint are unchanged.

All analytics endpoints can return `503 { error: "Database unavailable", code: "DB_UNAVAILABLE" }`.

---

## 7. Users

User objects include fields such as `email`, `role`, `status` (`active` or `blocked`), `plan`, `premium_expires_at`, `limits` (`max_requests_per_min`, `max_requests_per_day`), `referral_code`, `referral_count`, `gift_count`, `allow_previous_otp`, `created_at`, `last_login`.

### Self service (any user)

| Endpoint | Body | Response |
|---|---|---|
| `GET /v1/users/me` | none | Your user object (or `{ email, role, status: "active" }` if the database is unreachable) |
| `PATCH /v1/users/me/otp-settings` | `{ "enabled": boolean }` (required) | `{ "updated": true, "allow_previous_otp": true }` |

### Admin endpoints

| Endpoint | Access | Input | Response |
|---|---|---|---|
| `GET /v1/users` | admin | Query: `limit` 1-500 (50), `skip`, `role` (`user`/`admin`/`owner`), `plan` (`free`/`premium`), `status` (`active`/`blocked`), `email` (search), `sort` (`created`/`email`/`usage`) | `{ users: [...], total }` |
| `GET /v1/users/stats` | admin | none | Aggregate user counts (totals by plan, role, status) |
| `GET /v1/users/:email` | admin | none | User object. `404 { error: "User not found", email }` |
| `POST /v1/users/bulk` | admin | `{ emails: string[] (1-100), action: "block"\|"unblock"\|"set_plan", plan?, duration?: "1w"\|"1m" (1m) }`. `plan` required for `set_plan` | `{ matched, modified, action, emails }`. Your own email and the owner are skipped. `400 NO_ELIGIBLE_USERS`, `400 MISSING_PLAN` |
| `PATCH /v1/users/:email/block` | admin | none | `{ updated: true, email, status: "blocked" }`. Cannot block yourself or the owner (`403 FORBIDDEN`). Kills their sessions |
| `PATCH /v1/users/:email/unblock` | admin | none | `{ updated: true, email, status: "active" }` |
| `PATCH /v1/users/:email/limits` | admin | `{ max_requests_per_min?: int>=1, max_requests_per_day?: int>=1 }` | `{ updated: true, email, limits }` |
| `PATCH /v1/users/:email/plan` | admin | `{ plan: "free"\|"premium" (required), duration?: "1w"\|"1m" (1m) }` | `{ updated: true, email, plan, premium_expires_at }`. Premium stacks on an unexpired premium |

### Owner endpoints

| Endpoint | Input | Response |
|---|---|---|
| `PATCH /v1/users/:email/role` | `{ "role": "user"\|"admin" }` | `{ updated: true, email, role }`. Cannot change yourself or the owner |
| `DELETE /v1/users/:email` | none | `204`. Cannot delete yourself or the owner |
| `POST /v1/users/:email/impersonate` | none | `{ token, expires_in: "1h", impersonating: email }`. Read-only legacy token. `400 INVALID` for yourself |
| `POST /v1/users/:email/impersonation-grant` | `{ "tab_nonce": string(16-128, [A-Za-z0-9_-]) }` | One-use grant to give to `POST /auth/impersonation/exchange`. `403 FORBIDDEN` if unavailable |

---

## 8. Support tickets

Ticket object:

```json
{
  "id": "objectId",
  "user_email": "a@b.com",
  "subject": "Cannot login",
  "priority": "medium",
  "status": "open",
  "screenshot_id": null,
  "messages": [ { "role": "user", "text": "...", "screenshot_id": null, "created_at": "ISO" } ],
  "admin_notes": "only visible to admin and owner",
  "created_at": "ISO",
  "updated_at": "ISO"
}
```

`status`: `open`, `in_progress`, `resolved`, `closed`. `priority`: `low`, `medium`, `high`. Message `role`: `user`, `admin` or `owner`. Normal users never see `admin_notes`.

| Endpoint | Access | Input | Response |
|---|---|---|---|
| `POST /v1/tickets` | any | **multipart/form-data**: `subject` (min 3 chars), `description` (min 10), `priority` (default `medium`), optional file field `screenshot` (JPG, PNG or WebP) | `201` ticket. Errors `400 BAD_REQUEST`, `400 INVALID_PRIORITY`, `400 INVALID_FILE` |
| `POST /v1/tickets/direct` | admin | `{ userEmail (email), text (min 1) }` | `201` ticket (a "Direct Support Chat" the user is emailed about) |
| `GET /v1/tickets` | any | Query: `status`, `priority`, `limit` 1-200 (50), `skip`, `search` (max 100), `from`, `to`, admin may filter by user | `{ tickets: [...], total }`. Normal users see only their own |
| `GET /v1/tickets/stats` | admin | none | `{ total, by_status: {...}, by_priority: {...} }` |
| `POST /v1/tickets/bulk-close` | admin | `{ ids: string[] (1-100), status: "resolved"\|"closed" }` | `{ matched, modified }` |
| `GET /v1/tickets/:id` | owner of ticket or admin | none | Ticket. `404`, `403 FORBIDDEN` |
| `GET /v1/tickets/:id/screenshot` | owner of ticket or admin | none | Image bytes. `404 NOT_FOUND`, `403 FORBIDDEN` |
| `POST /v1/tickets/:id/messages` | owner of ticket or admin | **multipart/form-data**: `text` and/or file `screenshot` or `image` | Updated ticket. `400 BAD_REQUEST` if both are empty, `400 INVALID_FILE` |
| `PATCH /v1/tickets/:id` | admin | `{ status?, priority?, admin_notes? (max 2000) }` (at least one) | Updated ticket. Users get an email when set to `resolved` or `closed` |
| `DELETE /v1/tickets/:id` | owner | none | `204`. `404` if missing |

---

## 9. Tools, apps, announcements, referrals, payment info

All endpoints here need a session JWT (any role unless noted).

### Tools (downloadable utilities)

Tool object:

```json
{
  "id": "objectId", "name": "My Tool", "description": "...", "icon": null,
  "type": "zip", "file_id": "objectId", "file_name": "tool.zip", "file_size": 123456,
  "external_url": null, "version": "1.0.0", "tags": ["dev"],
  "download_count": 10, "is_active": true,
  "created_by": "owner@x.com", "created_at": "ISO", "updated_at": "ISO"
}
```

`type` is `zip` (file stored on the server) or `external` (link).

| Endpoint | Input | Response |
|---|---|---|
| `GET /v1/tools` | Query: `limit` 1-200 (50), `skip`, `tag` | `{ total, items: [tool] }`. Normal users see only `is_active` tools |
| `GET /v1/tools/:id` | none | Tool. `404 { error: "Tool not found", id }` |
| `GET /v1/tools/:id/download` | none | `zip`: file stream (`application/zip`, `Content-Disposition: attachment`). `external`: `302` redirect to the URL. Counts a download. Errors `404 FILE_NOT_FOUND`, `502 NO_EXTERNAL_URL` |

### Apps catalog

`GET /v1/apps`. Response `200`:

```json
{
  "items": [
    {
      "id": "aimagic-flow", "name": "AiMagic Flow",
      "description": "Voice dictation, chat and quick answers for Windows.",
      "platform": "windows", "repo": "thecoatcard/AiMagic-Flow",
      "latest": "1.0.7",
      "versions": [ { "version": "1.0.7", "published_at": "ISO", "notes_url": "https://github.com/...", "file_name": "AiMagic-Flow-Setup-1.0.7-x64.exe", "size": 90000000, "url": "https://github.com/.../download/...", "sha256_url": null } ],
      "available": true, "error": null
    }
  ]
}
```

Known app ids: `aimagic-flow`, `flow-dictation-desktop`, `flow-dictation-android`, `interview-copilot`. Data comes from GitHub releases and is cached for 10 minutes. If GitHub is unreachable for one repo, that app has `available: false`, an empty `versions` array and an `error` string.

### Announcements

`GET /v1/announcements`. Returns an array, newest first, of `{ _id, title, content (markdown), target_audience: "all"|"premium", created_by, created_at }`. Premium users see both audiences, others only `all`.

### Referrals

| Endpoint | Body | Response |
|---|---|---|
| `GET /referrals/me` | none | `{ referral_code, referral_count, premium_referrals_count, gift_count }` |
| `POST /referrals/gift` | `{ "email": string (email) }` | `{ "message": "Successfully gifted 1 month of Premium to ..." }`. Premium users with an available gift only (5 premium referrals earn a gift). Failures are `400` with the reason in `message` |
| `GET /referrals/list` | none | `{ referrals: [{ email_masked: "ab***@x.com", created_at, plan }] }` |

### Payment info (premium upgrade)

| Endpoint | Response |
|---|---|
| `GET /v1/system/payment-details` | `{ upi_1, upi_2, has_qr: boolean, qr_id: string \| null }` |
| `GET /v1/system/payment-qr` | The QR image (`image/png`, `image/jpeg` or `image/webp`). `404 QR_NOT_FOUND` |

---

## 10. Models

| Endpoint | Access | Response |
|---|---|---|
| `GET /v1/models/available` | any | `{ "models": ["gemini-...", "..."] }` flat list for dropdowns (legacy API model names) |

Owner model management is in [section 13](#13-owner-endpoints).

---

## 11. Health and metrics

| Endpoint | Access | Response |
|---|---|---|
| `GET /health` | public | `{ "status": "ok" }` |
| `GET /health/deep` | public | `200 { status: "ok", redis: "ok", mongo: "ok" }`, or `503 { status: "degraded", redis: "ok"\|"error", mongo: "ok"\|"error" }` |
| `GET /internal/metrics` | Prometheus bearer token (`Authorization: Bearer <scrape token>`) | Prometheus text. `401` wrong token, `503` when no scrape token is configured |
| `GET /v1/metrics` | owner | Prometheus text (`registry.contentType`) |

---

## 12. Admin endpoints

Access: role `admin` or `owner`.

### `GET /v1/admin/health`

Live system overview. Parts that fail come back as `{ "status": "error", "error": "..." }` instead of failing the whole call.

```json
{
  "timestamp": "ISO",
  "pulse": "healthy",
  "load_pct": 12,
  "mongo": { "status": "up", "user_count": 100, "ticket_count": 5 },
  "redis": { "status": "up", "latency_ms": 2, "used_memory": "5M", "peak_memory": "9M" },
  "key_pool": { "active": 10, "cooldown": 1, "disabled": 0 },
  "queue": { "waiting": 0, "active": 1, "completed": 20, "failed": 0, "delayed": 0, "paused": 0 },
  "latency": { "queue_wait": { }, "generation": { } },
  "failure_rate": { "last_5_min": 0, "alert_threshold": 10 },
  "system_config": { "maintenance_mode": false, "generation_enabled": true, "registration_enabled": true, "default_per_min": 60, "worker_concurrency": 4 }
}
```

`pulse` is `healthy`, `degraded` or `critical`.

### `GET /v1/admin/ai/usage`

Gateway usage across all users and products.

Query (all optional): `from`, `to` (UTC ISO, default last 7 days, max 31 day window), `product` (`web`, `flow`, `interview`, `dictation`), `email` (filter), `limit` (1-200, default 50).

Response `200`:

```json
{
  "from": "ISO", "to": "ISO",
  "totals": { "total_requests": 0, "succeeded": 0, "failed": 0, "cancelled": 0, "unresolved": 0, "observed_tokens": 0, "estimated_tokens": 0 },
  "by_product": [ { "product": "flow", "requests": 0, "succeeded": 0, "failed": 0, "cancelled": 0, "unresolved": 0, "observed_tokens": 0, "estimated_tokens": 0 } ],
  "by_user": [ { "email": "a@b.com", "requests": 0, "succeeded": 0, "failed": 0, "products": ["flow"], "observed_tokens": 0, "estimated_tokens": 0, "last_active": "ISO" } ],
  "recent_events": [ { "event_id": "...", "request_id": "uuid", "email": "a@b.com", "product": "flow", "operation": "flow_chat", "status": "SUCCEEDED", "occurred_at": "ISO", "latency_ms": 900, "retries": 0, "usage": null } ]
}
```

`by_user` is the top 100. Errors: `400 INVALID_REQUEST`, `503 GATEWAY_UNAVAILABLE`.

### `GET /v1/admin/ai/keys/health`

Counts only, never key material. Response `200`: `{ "keys": { ...counts by health... } }`. `503 UNAVAILABLE`.

---

## 13. Owner endpoints

Access: role `owner` only. Writes are recorded in the audit log.

### 13.1 System config

| Endpoint | Input | Response |
|---|---|---|
| `GET /v1/admin/system` | none | Flags and numbers: `maintenance_mode`, `generation_enabled`, `registration_enabled`, `hivemind_enabled`, `gateway_fast_path`, `default_per_min`, `alert_failure_threshold`, `alert_queue_threshold`, `alert_pool_low_threshold`, `gen_temperature` (or null), `gen_max_tokens` (or null), `max_sessions_user`, `max_sessions_admin`, `payment_upi_1`, `payment_upi_2`, `payment_qr_path`, `payment_qr_file_id` |
| `PATCH /v1/admin/system` | Any of the fields above that are writable, at least one: booleans (`maintenance_mode`, `generation_enabled`, `registration_enabled`, `hivemind_enabled`, `gateway_fast_path`), integers >= 1 (`default_per_min`, three alert thresholds, `max_sessions_user`, `max_sessions_admin`), `gen_temperature` number 0-2 or `null`, `gen_max_tokens` integer or `null`. No other fields | `{ updated: true, changes }` |
| `GET /v1/admin/system/plan-limits` | none | `{ free: { label, daily_requests }, premium: { label, daily_requests } }` |
| `PATCH /v1/admin/system/plan-limits` | `{ plan: "free"\|"premium", daily_requests: int>=1 }` | `{ updated: true, plan, daily_requests, caches_busted }` |
| `PATCH /v1/admin/system/payment` | `{ upi_1?, upi_2? }` (max 100 chars each) | `{ updated: true, upi_1?, upi_2? }` |
| `POST /v1/admin/system/payment-qr` | **multipart**: one image file (`.jpg`, `.jpeg`, `.png`, `.webp`) | `{ success: true, filename, fileId }`. `400 NOT_MULTIPART`, `NO_FILE`, `INVALID_TYPE` |
| `DELETE /v1/admin/system/payment-qr` | none | `{ success: true }` |
| `GET /v1/admin/system/emails` | none | `{ security, status, tickets, quota, admin_health, otp: true }` (booleans; OTP email cannot be turned off) |
| `PATCH /v1/admin/system/emails` | Any of `security`, `status`, `tickets`, `quota`, `admin_health` (boolean) | `{ updated: true, ...fields }` |

### 13.2 Login whitelist

| Endpoint | Input | Response |
|---|---|---|
| `GET /v1/admin/whitelist` | none | Whitelist rules (emails and domains) |
| `POST /v1/admin/whitelist` | `{ type: "email"\|"domain", value: string (1-200), note?: string (max 500) }` | `201 { added: true, type, value }`. `409 { error: "Rule already exists", reason }` |
| `DELETE /v1/admin/whitelist` | JSON body `{ type, value }` | `{ removed: true, type, value }`. `404 { error: "Rule not found" }` |

### 13.3 Alerts

| Endpoint | Input | Response |
|---|---|---|
| `GET /v1/admin/alerts/throttles` | none | `{ throttles: [{ key, ttl_seconds }] }` |
| `DELETE /v1/admin/alerts/throttles` | none | `{ cleared: n }` |
| `DELETE /v1/admin/alerts/throttles/:key` | none | `{ cleared: 1, key }`. `404` if missing |
| `GET /v1/admin/alerts/thresholds` | none | `{ alert_failure_threshold, alert_queue_threshold, alert_pool_low_threshold }` |
| `PATCH /v1/admin/alerts/thresholds` | Any of the three fields (integer >= 1), at least one | `{ updated: true, thresholds }` |
| `POST /v1/admin/alerts/test` | none | `{ sent: true, to }`. `422` if no owner email configured, `502` on mail failure |
| `POST /v1/admin/alerts/daily-summary` | none | `{ triggered: true }` (email is sent in the background). `422` if no owner email |

### 13.4 Announcements

| Endpoint | Input | Response |
|---|---|---|
| `POST /v1/admin/announcements` | `{ title, content (markdown), target_audience: "all"\|"premium" }` | The created announcement. It is also emailed to the audience in the background |
| `GET /v1/admin/announcements` | none | Array of all announcements |
| `DELETE /v1/admin/announcements/:id` | none | `{ success: true }`. `404` if missing |

### 13.5 Tools management

| Endpoint | Input | Response |
|---|---|---|
| `POST /v1/admin/tools` (zip tool) | **multipart**: one `.zip` file plus fields `name`, `description`, optional `icon`, `version`, `tags` (JSON array string) | `201` tool |
| `POST /v1/admin/tools` (external tool) | JSON `{ name, description, external_url, icon?, version?, tags? }` | `201` tool |
| `PATCH /v1/admin/tools/:id` | `{ name?, description?, icon?, external_url?, version?, tags? }` (at least one) | Updated tool. `404` |
| `PATCH /v1/admin/tools/:id/toggle` | none | `{ id, is_active }` |
| `DELETE /v1/admin/tools/:id` | none | `204` |

Errors: `400 INVALID_FILE_TYPE`, `MISSING_FILE`, `MISSING_FIELDS`, `INVALID_TAGS`, `MISSING_EXTERNAL_URL`; `409 DUPLICATE_NAME`; `503 DB_UNAVAILABLE`.

### 13.6 Audit log

`GET /v1/admin/audit-log`. Query: `actor_email`, `action`, `target_email`, `from`, `to`, `limit` (1-500, default 100), `skip`. Bounds use YYYY-MM-DD (UTC midnight) or an ISO timestamp with a timezone, and are inclusive. For a whole end date, pass its final millisecond (e.g. 2024-02-29T23:59:59.999Z). Invalid or reversed bounds return 400 INVALID_REQUEST. Response: paged list of audit entries (actor, action, target, meta, timestamp). `503 DB_UNAVAILABLE`.

### 13.7 Provider key management

Keys are never returned in clear text. Legacy pool keys are shown masked (`abcd…a1b2c3…wxyz`). Gateway credentials use a UUID `id`.

Gateway credentials (used by `/v1/ai/*`):

| Endpoint | Input | Response |
|---|---|---|
| `GET /v1/keys/gateway` | none | `{ credentials: [{ id, display_hint, status, created_at, reason?, cooldownRemainingMs?, lastTest?, stats?: {calls, success, fail} }] }`. `status`: `active`, `disabled`, `cooldown`, `quarantined`, `leaked`, `revoked`, `restricted`, `invalid` |
| `POST /v1/keys/gateway/bulk-add` | `{ keys: string[] (1-20, unique) }` | `{ model, saved, results: [{ index, status: "saved"\|"already_exists"\|"rejected"\|"failed", display_hint?, provider_status?, reason? }] }`. Each key is tested before storing (encrypted). `503 CREDENTIAL_STORE_UNAVAILABLE` |
| `POST /v1/keys/gateway/test` | `{ credential_ids: uuid[] (1-20), model?: string }` | `{ model, results: [{ id, display_hint, status: "healthy"\|"rejected"\|"failed"\|"inactive"\|"not_found", ok, category, model, provider_status, latency_ms, reason? }] }`. `400 INVALID_MODEL` |
| `PATCH /v1/keys/gateway/:id/enable` | none | `{ id, status: "enabled" }`. `409` if quarantined, `404` |
| `PATCH /v1/keys/gateway/:id/disable` | none | `{ id, status: "disabled" }` |
| `POST /v1/keys/gateway/bulk-enable` | `{ credential_ids: uuid[] }` | `{ results: [{ id, status: "enabled"\|"quarantined"\|"failed" }] }` |
| `POST /v1/keys/gateway/bulk-disable` | `{ credential_ids: uuid[] }` | `{ results: [{ id, status: "disabled"\|"not_found"\|"failed" }] }` |
| `POST /v1/keys/gateway/bulk-delete` | `{ credential_ids: uuid[] }` | `{ results: [{ id, removed, error? }] }` |
| `POST /v1/keys/gateway/clear-cooldowns` | none | `{ status: "cooldowns_cleared", cleared }` |
| `GET /v1/keys/gateway/:id/stats` | none | `{ id, display_hint, total_requests, success_count, failure_count, avg_latency_ms, last_used }`. `404` |

Legacy pool (used by `/v1/generate*`):

| Endpoint | Input | Response |
|---|---|---|
| `GET /v1/keys` | none | Masked key list with state |
| `POST /v1/keys` | none | Always `410 OPERATOR_PROVISIONING_REQUIRED` (use bulk-add) |
| `POST /v1/keys/legacy/bulk-add` | `{ keys: string[] (1-20) }` | Same result shape as gateway bulk-add |
| `POST /v1/keys/bulk-test` | `{ keys: masked[] (1-100), model? }` | `{ model, summary, results }` |
| `POST /v1/keys/bulk-delete` | `{ keys: masked[] (1-100) }` | `{ results: [{ key, removed, ... }] }` |
| `POST /v1/keys/bulk-enable` | `{ keys: masked[] }` | `{ results: [{ key, status: "enabled"\|"skipped", error? }] }` |
| `POST /v1/keys/bulk-disable` | `{ keys: masked[] }` | `{ results: [{ key, status: "disabled"\|"skipped", error? }] }` |
| `POST /v1/keys/clear-cooldowns` | none | `{ restored: n }` |
| `GET /v1/keys/pool-stats` | none | Pool counts (`active`, `cooldown`, `disabled`, ...) |
| `POST /v1/keys/:key/test` | `{ model? }` | Test result for one key. `404` |
| `PATCH /v1/keys/:key/enable` | none | `{ status: "enabled", key }` |
| `PATCH /v1/keys/:key/disable` | none | `{ status: "disabled", key }` |
| `GET /v1/keys/:key/stats` | none | `{ key, total_requests, success_count, failure_count, avg_latency_ms, last_used }`. `404`, `503 DB_UNAVAILABLE` |

`:key` is the masked form, URL encoded. Masked pattern: `^.{4}…[a-f0-9]{6}….{4}$`.

### 13.8 Models management

Gateway routing (which model serves which product operation):

| Endpoint | Input | Response |
|---|---|---|
| `GET /v1/models/gateway-routing` | none | Current routing: `{ routes: [{ product, operation, kind, ... }], imported: [...] }` |
| `PATCH /v1/models/gateway-routing` | Routing change object (max 64 KB) | New routing. `400 INVALID_ROUTING_CHANGE`, `503` |
| `GET /v1/models/gemini-catalog` | none | `{ models: [...] }` provider catalog |
| `POST /v1/models/gateway-routing/recommend` | `{ product: string, operation: string }` (exactly these two) | `{ model: id \| null }`. Picks a model with the provider decision API. `400` unknown task, `503` |

Legacy fallback chain:

| Endpoint | Input | Response |
|---|---|---|
| `GET /v1/models` | none | `{ models: [health stats per model] }` |
| `GET /v1/models/:name/stats` | none | Stats for one model. `404 { error: "No data for this model yet" }` |
| `PATCH /v1/models/:name` | `{ "action": "reset" }` | `{ status: "reset", model }` |
| `GET /v1/models/config` | none | Primary model and ordered fallback chain |
| `PATCH /v1/models/config` | `{ primary_model?: string, fallback_models?: string[] (min 1) }`, at least one | New config. `400 BAD_REQUEST` |
| `POST /v1/models/config/fallback` | `{ model: string, position?: "start"\|"end" (end) }` | `{ added: true, model, ...config }`. `409 ALREADY_EXISTS` |
| `DELETE /v1/models/config/fallback/:name` | none | `{ removed: true, model, ...config }`. `404 NOT_FOUND` |
| `POST /v1/models/config/fallback/:name/toggle` | `{ disabled: boolean }` | `{ toggled: true, model, disabled, ...config }`. `404` |
| `GET /v1/models/config/image` | none | `{ image_models: string[] }` |
| `PUT /v1/models/config/image` | `{ image_models: string[] (min 1) }` | `{ image_models }` |

### 13.9 Queue

| Endpoint | Input | Response |
|---|---|---|
| `GET /v1/queue/status` | none | `{ queue: "name", counts: { waiting, active, completed, failed, delayed, paused } }` |
| `POST /v1/queue/retry` | Query `limit` 1-1000 (200) | `{ retried: n }` retries failed jobs |
| `POST /v1/queue/pause` | none | `{ paused: true }` |
| `POST /v1/queue/resume` | none | `{ paused: false }` |
| `DELETE /v1/queue/failed` | none | `{ drained: n }` |
| `DELETE /v1/queue/completed` | none | `{ drained: n }` |
| `POST /v1/queue/jobs/:jobId/retry` | none | `{ retried: true, jobId }`. `404` |

### 13.10 Debug

| Endpoint | Input | Response |
|---|---|---|
| `POST /v1/debug/test-model` (admin) | `{ model: string }` | `{ ok: true, status: 200, latency_ms, model }` or `{ ok: false, status, error, latency_ms, model }`. `503 { ok: false, error: "No keys available" }` |
| `POST /v1/debug/test-key` (admin) | none | Always `410 OPERATOR_PROVISIONING_REQUIRED` |

---

### Gateway retention maintenance (CLI only)

The retention script requires an explicit `MONGODB_URI` and a `--database` matching `MONGODB_NAME`. It is a dry run unless `--apply` is supplied. `--page-size` (default 500) and `--max-pages` (default 10) bound reads per collection per invocation.

Start with `node scripts/purge-gateway-records.js --database <configured-db> --resume start`. Pass the JSON report's `resumeToken` as `--resume <token>` on the next invocation against the same database in the same mode. A null token means the sweep finished. Start a new sweep with `--resume start` to revisit records that were previously protected by open attempts or missing usage records. The script does not schedule work or apply changes automatically.

## 14. Error code index

| Code | Status | Meaning |
|---|---|---|
| `UNAUTHORIZED` | 401 | Missing, bad or expired token, or installation session needed |
| `FORBIDDEN` | 403 | Not allowed for this role or owner |
| `ACCOUNT_BLOCKED` | 403 | Account blocked by an admin |
| `IMPERSONATION_READ_ONLY` | 403 | Support session tried to write |
| `NOT_WHITELISTED` | 403 | Email not allowed to sign in |
| `OTP_INVALID` | 401 | OTP wrong, expired or too many attempts |
| `RATE_LIMITED` | 429 | Auth throttle |
| `RATE_LIMIT_EXCEEDED` | 429 | Per minute request limit |
| `DAILY_LIMIT_EXCEEDED` | 429 | Daily plan quota |
| `QUOTA_EXCEEDED` | 429 | Gateway hourly quota (see `quota_reason`) |
| `INVALID_REQUEST` | 400 | Gateway body or query invalid |
| `CAPABILITY_DENIED` | 403 | Gateway operation, model, tool or size not allowed |
| `IDEMPOTENCY_CONFLICT` | 409 | Key reused with a different payload |
| `OUTCOME_UNKNOWN` | 409 | Original request outcome unknown |
| `REQUEST_CANCELLED` | 409 | Request was cancelled |
| `PROVIDER_FAILED` | 502 | Provider could not finish |
| `INVALID_PROVIDER_RESPONSE` | 502 | Provider reply unreadable |
| `GATEWAY_UNAVAILABLE` | 503 | Gateway down or disabled |
| `MAINTENANCE_MODE` | 503 | Maintenance is on |
| `GENERATION_DISABLED` | 503 | Generation switched off by admin |
| `REGISTRATION_DISABLED` | 503 | New sign-ins switched off |
| `DB_UNAVAILABLE` | 503 | Database unreachable |
| `UNAVAILABLE` | 503 | Auth service or dependency unreachable |
| `INVALID_MODEL` | 400 | Model not supported |
| `BAD_REQUEST` | 400 | Generic invalid input |
| `NO_MODELS`, `NO_KEYS`, `POOL_EXHAUSTED` | 503 | No model or key available (legacy AI) |
| `RETRIES_EXHAUSTED`, `DEADLINE_EXCEEDED` | 503 | Legacy AI gave up |
| `UPSTREAM_ERROR`, `EMPTY_RESPONSE` | 502 | Legacy provider failure |
| `STREAM_ERROR`, `STREAM_IDLE_TIMEOUT` | in stream | Legacy stream broke |
| `OPERATOR_PROVISIONING_REQUIRED` | 410 | Endpoint retired, use the bulk-add flow |
| `NOT_FOUND`, `FILE_NOT_FOUND`, `QR_NOT_FOUND` | 404 | Resource missing |
| `ALREADY_EXISTS`, `DUPLICATE_NAME` | 409 | Duplicate |

## 15. Developer API and integrations

| Access | Routes |
| --- | --- |
| Developer key | GET /api/v1/models, POST /api/v1/chat/completions, POST /api/v1/embeddings |
| Public downloads | GET /api/v1/openapi.json, /api/v1/openapi.yaml or /api/v1/guide.md |
| Account console | GET /v1/developer/status, GET or POST /v1/developer/keys, POST /v1/developer/keys/:id/rotate, DELETE /v1/developer/keys/:id, GET /v1/developer/usage |
| Owner | GET /v1/admin/developer/keys, DELETE /v1/admin/developer/keys/:id, PUT /v1/admin/developer/access/:email |
| Owner | POST /v1/models/gateway-routing/recommend |

### Composio

Use an authenticated account session. Impersonated and admin-mobile sessions receive 403. An unconfigured integration returns 503 COMPOSIO_UNAVAILABLE.

Concurrent session setup for the same account is coalesced within one server process. The persisted session ID is shared, but separate server replicas are not coordinated during a simultaneous creation or replacement.

1. Browse GET /v1/composio/toolkits with search and cursor. Search tools with GET /v1/composio/search?q=... and inspect GET /v1/composio/tool-meta?tool=...
2. POST /v1/composio/connect or /v1/composio/disconnect with a toolkit field.
3. POST /v1/composio/execute with tool and arguments. If you supply trustedVersion, the server checks that the current version matches and the metadata identifies a read-only tool.
