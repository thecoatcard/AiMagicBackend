# AiMagic Developer API v1

## Account access

As of 14 December 2026, an active account needs current Premium access or an admin or owner role. During private access the account also needs beta approval. Check `GET /v1/developer/status` in your signed-in console before creating a key. The service can be paused independently.

Use a Developer API key for this guide. App voice sessions, including Coatcard Live, use installation tokens on a separate gateway. The machine-readable schema is available at [openapi.json](https://aimagicbackend.onrender.com/api/v1/openapi.json).

The Developer API supports the OpenAI Chat Completions, Embeddings, and Models request and response formats. Its base URL is your AiMagic backend origin followed by `/api/v1`.

## Quickstart

Create a Developer API key in the AiMagic console with the capabilities you need. Make these requests from your server or a trusted local shell. Store the key as a server-only secret in `AIMAGIC_API_KEY` and use the URL below for `AIMAGIC_BASE_URL`.

```sh
export AIMAGIC_BASE_URL='https://aimagicbackend.onrender.com/api/v1'
# Set AIMAGIC_API_KEY through your secret manager or shell environment.
```

### curl

```sh
curl --fail-with-body "$AIMAGIC_BASE_URL/chat/completions" \
  -H "Authorization: Bearer $AIMAGIC_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"aimagic-fast","messages":[{"role":"user","content":"Write one sentence about the Moon."}]}'

curl --fail-with-body "$AIMAGIC_BASE_URL/models" \
  -H "Authorization: Bearer $AIMAGIC_API_KEY"
```

### Node.js

Install the SDK with `npm install openai`. Save this example as `chat.mjs` and run `node chat.mjs`.

```js
import OpenAI from 'openai';

const client = new OpenAI({
  apiKey: process.env.AIMAGIC_API_KEY,
  baseURL: process.env.AIMAGIC_BASE_URL,
});

const completion = await client.chat.completions.create({
  model: 'aimagic-fast',
  messages: [{ role: 'user', content: 'Write one sentence about the Moon.' }],
});
console.log(completion.choices[0].message.content);
```

### Python

Install the SDK with `python -m pip install openai`.

```python
import os
from openai import OpenAI

client = OpenAI(
    api_key=os.environ["AIMAGIC_API_KEY"],
    base_url=os.environ["AIMAGIC_BASE_URL"],
)

response = client.embeddings.create(
    model="aimagic-embed",
    input=["The Moon orbits Earth.", "Earth orbits the Sun."],
)
print([len(item.embedding) for item in response.data])
```

## Authentication and routes

Send `Authorization: Bearer <developer-api-key>` to each inference endpoint. Chat requires the `chat` scope and embeddings requires `embeddings`. The model list is filtered by the scopes on the key. Keep the bearer out of browser or mobile code, source control, and logs. Call inference from your own server when building a browser app.

| Method and path relative to the base URL | Purpose |
| --- | --- |
| `GET /models` | List the public aliases available to this key. |
| `POST /chat/completions` | Return a chat completion as JSON or stream it as SSE. |
| `POST /embeddings` | Return one vector per input, in input order. |

## Model contracts

| Model | Input and output | Streaming |
| --- | --- | --- |
| `aimagic-fast` | Text and inline images. Estimated streaming text context of 109,227 tokens. Maximum 8,192 output tokens per completion. | Yes |
| `aimagic-embed` | One nonblank string or 1 to 32 nonblank strings. Up to 32 KiB of text in total. Each vector has 768 dimensions. | No |

The chat context estimate uses the streaming byte caps for current text, history, and system instructions. The API enforces the byte limits below. Both modes allow up to 48 KiB of current user text and 16 KiB of combined system and developer instructions. Text sizes count UTF-8 bytes and image sizes count decoded bytes.

| Chat mode | History | Inline images |
| --- | --- | --- |
| JSON | 20 turns and 128 KiB | 4 images, up to 4 MiB each and 8 MiB total |
| SSE | 40 turns and 256 KiB | 8 images, up to 6 MiB each and 10 MiB total |

The HTTP JSON body limit is 20 MiB for chat and 1 MiB for embeddings.

### Chat request fields

- Send `model` and `messages`. The last `user` message provides the prompt. Earlier `user` and `assistant` messages provide history. `system` and `developer` instructions are joined in encounter order with blank lines between them. An assistant message after the last user message returns 400.
- Message content can be a nonblank string or an array of parts. Text parts have `type: "text"` and a `text` value. Image parts have `type: "image_url"` and an `image_url.url` containing an inline base64 data URL (JPEG, PNG, WebP, or GIF). Place images alongside nonblank text in the last user message. Remote URLs, image-only prompts, and images in history return 400. Image `detail` is ignored.
- `temperature` accepts numbers from 0 through 2. `response_format.type` accepts `text` and `json_object`.
- `max_tokens` and `max_completion_tokens` accept positive safe integers. If both are supplied, `max_completion_tokens` takes precedence. Values above 8,192 are capped at 8,192, which is also the default.
- `n` may be omitted or set to `1`. Tool or function controls (`tools`, `tool_choice`, `parallel_tool_calls`, `functions`, `function_call`), tool or function history, and log probability controls (`logprobs`, `top_logprobs`) return 400.
- `top_p` and `stop` are accepted and ignored. Other extra fields such as `seed` and penalty controls are ignored.

### Embedding request fields

Send `model` and `input`. Use text strings, since token arrays and blank entries return 400. Extra fields such as `dimensions` and `encoding_format` are ignored. Responses contain 768-dimensional arrays of numbers.

## Streaming and usage

Set `stream: true` in the chat request and use `curl -N` to see the events as they arrive. The response has content type `text/event-stream`. Parse JSON payloads in `data:` frames and use the final `data: [DONE]` marker to detect the end. Read text from `choices[0].delta.content`. Successful streams send a chunk with `finish_reason: "stop"`.

Set `stream_options: { "include_usage": true }` to receive a usage chunk with `choices: []` before `[DONE]` on success. A stream failure after the headers may send an `error` object followed by `[DONE]`. Treat an error frame or an interrupted connection as an incomplete result.

Chat usage includes `prompt_tokens`, `completion_tokens`, and `total_tokens`. Embedding usage includes `prompt_tokens` and `total_tokens`. Missing component counts default to zero. If the total is missing, it is computed from the available components.

## Errors and idempotency

HTTP errors use `{"error":{"message":"…","type":"…","code":null,"param":null}}`. Use the status and any populated `code` or `param` fields to handle failures.

| Status | Code or condition | Meaning |
| --- | --- | --- |
| 400 | Invalid request | Correct the body or field named by `param`. |
| 401 | `invalid_api_key` | Supply a valid Developer API key. |
| 403 | `premium_required`, `key_revoked`, `permission_denied` | The account, key, or scope does not allow the request. |
| 404 | `model_not_found`, route unavailable | Check the endpoint and use one of the aliases listed in the model error. |
| 409 | `idempotency_conflict` | The idempotency key has already been used for this operation. |
| 413 | Body too large | Reduce the request body size. |
| 415 | Unsupported media type | Send the POST body as `application/json`. |
| 429 | `rate_limit_exceeded` | Wait for the `Retry-After` interval in seconds before retrying. |
| 502 | `upstream_error` | The request could not be completed. |
| 503 | `service_unavailable` | The service is temporarily unavailable. Follow `Retry-After` when present. |

For a POST, send a unique `Idempotency-Key` to identify one logical request. Use 1 to 128 characters from letters, digits, `.`, `_`, `:`, and `-`. The server generates a key for missing or invalid values. Reuse the original key when retrying the same request after a network failure. Within the 24-hour idempotency window, a key already admitted for the same account and operation returns the 409 error body, including for an identical payload. Use a fresh key for a new logical request.

## Rate limits

The per-key limit is 60 requests per minute. All keys on an account share hourly caps that default to 600 admitted inference requests and 2,000,000 tokens. The owner can adjust or disable either hourly cap in System Control. Each account can run up to 4 concurrent inference requests. Token counts can include reservations for in-flight work. Token rate limit headers are omitted when the hourly token cap is off.

When shared gateway limits are enabled, API keys and standard AiMagic app requests draw from one balance per account. The default shared caps are 600 requests and 2,000,000 tokens. Shared balances reset at the top of each UTC hour.

| Header | Value |
| --- | --- |
| `x-ratelimit-limit-requests` | Per-key request limit per minute. |
| `x-ratelimit-remaining-requests` | Requests remaining in the per-key window. |
| `x-ratelimit-reset-requests` | Time to the per-key reset, with an `s` suffix. |
| `x-ratelimit-limit-tokens` | Shared account token limit. |
| `x-ratelimit-remaining-tokens` | Estimated tokens remaining in the account window. |
| `x-ratelimit-reset-tokens` | Time to the account token reset, with an `s` suffix. |
| `Retry-After` | Seconds to wait after a 429 and on startup responses that include it. |

Early errors or an unavailable quota snapshot can show zero remaining. Admission makes the final decision on quota.

## Versioning and Postman

The major API version is in the URL (`/api/v1`). Public model aliases are stable across provider changes that preserve their contract. A breaking model contract change gets a new alias and a deprecation notice for the old alias.

The JSON spec (`/api/v1/openapi.json`), YAML spec (`/api/v1/openapi.yaml`), and this Markdown guide (`/api/v1/guide.md`) are public downloads. To import into Postman, choose **File**, then **Import**, and enter your full `openapi.json` URL. Set the request host to your AiMagic backend and use a private environment variable for the bearer key.
