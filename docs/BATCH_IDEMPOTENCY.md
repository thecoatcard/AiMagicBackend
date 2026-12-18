# Batch submission and status

On `POST /v1/generate/batch`, an optional `Idempotency-Key` scopes a
submission to the authenticated account and the exact normalized request.
Repeating the same request and key returns the original batch and job IDs
without charging quota or enqueuing again. Changing the payload while
reusing a key is a conflict. Requests without a key retain the legacy
admission behavior.

Keep the key and poll the returned `status_url` if admission is unknown.
An unknown acknowledgment is not enough reason to resubmit with a new
key. A confirmed `not_queued` receipt means no enqueue was attempted;
use a new key if you intentionally want to try a new submission.
