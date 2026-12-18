# Batch result sizes

Batch submission caps maximum output at 16,384 tokens per job and defaults
to 8,192. Single-request generation limits are unchanged.

`GET /v1/queue/batch/:batchId` still reports every job state. It returns up to
512 KiB of inline output in that response, and accepts `results_offset`
and `results_limit` to select output pages without changing the job totals.
If `results_next_offset` is present, pass it as `results_offset` on the
next poll and retain previously received output by job ID.

A single oversized stored result has `result_status: "separate"` and an
account-scoped `result_url`. Each call returns up to 48 KiB of the UTF-8
JSON result as `chunk_base64`. Follow `next_offset`, join the decoded byte
chunks, and parse the full JSON. Older clients can read inline results as
before; they must adopt paging to show output beyond the inline budget.
