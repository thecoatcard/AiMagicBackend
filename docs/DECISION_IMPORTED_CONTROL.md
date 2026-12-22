# Default-on imported-model Decision routing

## Why this design

The [Gemini Decisions API guide](https://aistudio.google.com/docs/decisions-api#when-to-use) describes model routing as a use case for typed choices. It returns probabilities rather than generated text. Choices still allocate probability when no option fits, however, and provider context caching is unavailable. Therefore use a small, validated candidate set, confidence-based abstention, a short-lived application cache, background decisions and a deterministic fallback.

The [Models API](https://aistudio.google.com/api-reference/models) describes model metadata and supported generation methods. A catalogue import is permission to consider a model, not proof of a given key's current access, feature support or capacity; the serving gateway must still validate capability family and health and apply existing provider retry/credential checks.

## Runtime control

- The owner can enable or disable Decision routing under AiMagic Frontend > Admin > System Settings. This is a backend setting, not a per-user or desktop setting.
- The default is enabled when the verified durable projection has no owner override. The optional deployment environment switch can explicitly prevent activation. If Redis or the setting is unavailable, the gateway continues deterministic routing rather than assuming on.
- Store the owner setting in the existing Mongo configuration, then publish its revisioned Redis snapshot. No production restart is necessary for a confirmed runtime change; peers converge within the short runtime cache window. The owner UI distinguishes requested and active behavior, and rejects unsupported, unavailable and impersonated sessions.
- GET/PATCH `/v1/models/gateway-routing/decision-status` owner-only. PATCH requires exactly a boolean `enabled`. The GET and successful PATCH response report effective and configured states, deployment guard, default, availability, shadow flag, and aggregate process diagnostics. Applied rank reorders do not prove the final provider model served.

## Model candidate policy

- Only compatible, owner-approved imported text models and the existing configured eligible fallback chain enter automatic text-model selection. Owner-assigned models, disabled models, compatibility and provider health exclusions still follow their existing precedence. Voice, TTS, embedding and Decision models are not treated as interchangeable text models.
- Keep the normal deterministic chain and a bounded shortlist of healthy imported alternatives. With a warm, high-confidence advisory recommendation, an imported alternative can be promoted; with a cold or invalid decision, prefer deterministic order and retain safe imported recovery candidates. When disabled, stop automatic imported alternatives and retain owner assignments and the existing fallback chain.
- Ranking happens outside the foreground request; reuse valid recommendations for five minutes and back off on failures. Throttle background decisions, cap in-flight work and preserve existing bounded provider attempts. A Decision recommendation cannot bypass unavailable credentials, quotas or tool execution rules, and it does not guarantee lower real-world latency or cost.
- If all permitted candidates and keys are exhausted, return a truthful temporary-unavailable response. A classifier cannot supply compute capacity.
- Shared Redis rank cache is a possible next optimization: positive validated permutations only; version by operation, capability shape, context bucket, candidate order and pool policy; no prompt/account data; strict finite TTL, background-only lookup, current candidate validation and safe toggle/revision fencing. Do not add this cross-replica mechanism until its invalidation and outage behavior are tested.

Measure actual model served, completion and failure rates, response time and provider usage. Optimize on observed outcomes rather than treating a Choice probability as an evaluation of real-world response quality. Live Decisions API credentials and production latency require a controlled validation even after local fixtures pass.
