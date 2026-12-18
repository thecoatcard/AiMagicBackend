# Optional terminal status for legacy generation streams

For `POST /v1/generate/stream`, send `X-AiMagic-Stream-Status: v1`. Only use
this contract if the SSE response echoes the header. Other Adapters and
unnegotiated consumers continue to use their existing contracts.

Treat provider frames, including `[DONE]`, as provider data. Continue reading
until the final `aimagic.terminal` event or transport close. Its JSON has a
`request_id` matching the response's `X-Request-Id` and a `status` of
`succeeded` or `failed`. A failure also has a safe `code` and `error` message.
Only accept a receipt with the matching request ID at the end of the stream.
Clean EOF without that receipt is not proof of success; a disconnect or
blocked transport may prevent the server from returning one. An HTTP error
before the stream starts still uses the existing JSON response.
