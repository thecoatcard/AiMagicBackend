# Redis authority and accepted batch recovery

All API replicas use the same `REDIS_URL` endpoint (host, port, and database), backed by a managed Redis service if automatic failover is required. The startup check stores a credential-free endpoint fingerprint in MongoDB; an independently configured endpoint cannot become ready. Additional configured addresses are not promoted automatically. Connection retries remain on the configured primary. A planned change to a different datastore requires a coordinated, quiesced cutover and verification of the shared Mongo authority rather than editing one live replica at a time.

Newly admitted batch jobs store bounded queue definitions in MongoDB in the same majority transaction as the usage charge. A background worker checks BullMQ and majority-backed execution receipts. If the current Redis queue loses an unclaimed job, the worker republishes its original job ID. A job with a prior execution claim is never automatically executed again; an uncertain provider result stays explicitly unconfirmed. Status and result routes can show owned, durable information even while Redis is unavailable.

The journal retains pending definitions until every job has a durable execution claim, then removes the input payload. Pending jobs without proof of delivery are not rerun from historical records that predate this journal. A previous provider call with uncertain outcome must be reviewed rather than resubmitted automatically. Drain old Redis-only workers before enabling this release's producers; they cannot enforce the new durable execution guard.

Batches require a MongoDB replica set and primary Redis readiness. Neither this procedure nor the verification pushes, changes hosted settings, or promotes any real Redis endpoint.
