# Owner queue operation receipts

Bulk retry and drain take one bounded snapshot. Supply an `Idempotency-Key`
to safely repeat an HTTP request without starting a second operation. Reuse the
same key only with the same action and limit. A new batch of work requires a
new key.

A response includes an operation ID, status URL, the number of confirmed
mutations, and per-job results. Poll the authenticated status URL after an
interrupted or pending response. "Unconfirmed" does not mean a job was left
unchanged; review its current queue state before starting another operation.
Jobs whose state changed before their action are skipped. `has_more` means
the original snapshot exceeded the requested page size, not that the current
queue still has that remainder.

Receipts are stored in MongoDB before work starts. A pending or unresolved
operation is not rerun under the same key. This does not make the upstream
provider's batch execution exactly once.
