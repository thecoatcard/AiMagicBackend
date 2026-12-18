# Backend audit remediation

- Audit reference: remote main snapshot `8cd44f310aa0a0be689060b2b6ecba3e37885439` (153 Backend findings).
- Implementation: the existing local `main` checkout at `160c412` plus its working tree. It is not the audited remote snapshot. Unrelated local work was not staged, reset, rebased, or pushed.
- Progress: see `BACKEND_AUDIT_REMEDIATION.csv`. One row per audit finding; already-fixed findings do not count as newly patched.

## Batch 1

Patched credential reset stopping on MongoDB failure (0133), exclusive backup creation (0134), the image response crash (0141), whitespace-only stream accounting (0143), shutdown cleanup after rejection (0007), startup promotion during drain (0125), and ticket reply acknowledgment (0036). Dead-letter copy-before-removal (0065) was already implemented locally; rechecked its Lua and its existing mocked failure test.

Focused suites: 66 initial provider/reset/SSE/HTTP checks and 21 later ticket/database/lifecycle/readiness checks passed. Counts overlap with the full suite and are not additive. Lifecycle tests cover a signal racing mocked startup stages, not real OS signal/process timing. Ticket tests use fake DB writes and notifications; no real reset or real support messages were executed.

Full local-main regression after Batch 1: **1,926 passed, 59 skipped, 0 failed** on Windows Node 24.21.0 (194 files passed, 9 skipped). Config used inert loopback store addresses and no live providers. The pass is not evidence for the 59 skipped checks, production Node 22, real process signals, or Render parity. `git diff --check` passed. No final re-audit has been performed.

## Batch 2

Patched the manual digest's IST label (0119), global latency aggregation across all model cohorts (0120), and Redis candidate readiness before local failover publication (0001). The latter does not coordinate different application replicas, replicate pending jobs, or replace the separate post-switch configuration warm-up. Existing Developer API JSON/SSE truncation fixes (0142) passed their HTTP tests and were not counted as new patches.

The focused checks passed, including the admin HTTP boundary fixtures, actual Prometheus histogram samples, and a separate disposable Redis 7 test with an active server, a failed candidate, and a ready backup. Both temporary containers were removed as part of the fixture cleanup. No requests used production services.

Full Batch 2 suite on Windows Node 24.21.0: **1,935 passed, 59 skipped, 0 failed** (196 passing test files, nine skipped). Local ledger: ten newly patched and tested, two verified already fixed, 141 awaiting recheck. Final re-audit remains open.

## Batch 3

Patched queue and worker reset recovery after a rejected close (0003), all-target Redis synchronization after a failed store (0005), and bounded runtime configuration freshness (0121). Controls no longer fall back to expired cached values. Other preferences have a bounded grace window and a failed refresh does not extend it. Superseded reads are fenced after a configuration write. The fixes don't provide cross-store job migration or multi-replica coordination.

The focused queue, Redis sync and worker run passed 36 tests; the configuration/Developer API run passed 87 with four skipped. Existing speech chunk assembly and invalid PCM checks (0068) passed all 14 synthetic-audio tests and were not counted as a new patch.

Full Batch 3 suite on Windows Node 24.21.0: **1,946 passed, 59 skipped, 0 failed** (196 passing test files, nine skipped); `git diff --check` passed. Cumulative ledger: 13 newly fixed, three verified already fixed, 137 to recheck.

## Batch 4

Patched ticket lookup outage handling (0038), duplicate notifications on repeated ticket closure (0045), incidental login timestamps on referral provisioning (0044), and OTP reply validity reporting (0043). Focused tests passed. Existing batch model validation (0072) and embedding retry handling (0067) were rechecked without counting them as new patches.

Initial whole-suite run exposed a pre-existing flaky test that searched a random credential UUID and ciphertext for a three-character string. The test now checks only the relevant display metadata. This was a test assertion fix, not a credential implementation change or a remediation count.

Batch 4 full rerun: **1,958 passed, 59 skipped, 0 failed** on Windows Node 24.21.0. Ledger at that checkpoint: 17 patched, five already fixed, 131 awaiting recheck.

## Batch 5

Time-aware premium referral counting (0053) passed 25 focused tests. The overview now counts in MongoDB rather than retrieving all referrals (part of 0041); the list endpoint still needs paging and client compatibility review.

Composio catalogue cursor clipping (0086) is also fixed. All 17 mocked route tests passed; full suite including both Batch 5 fixes: **1,961 passed, 59 skipped, 0 failed**.

## Batch 6

Validated provider release catalogue data before caching it (0094) and coalesced concurrent requests per repository with a 30-second failure cooldown (0093). Focused catalogue suite: nine passed with fake provider responses. Full suite: **1,968 passed, 59 skipped, 0 failed**.

## Batch 7

Hivemind now stays off when its runtime setting is unavailable (0089), only reports stored context after Redis acknowledges a valid vector (0099), and can recover a terminal Redis connection without reopening it during shutdown (0096). The focused generation/legacy/Hivemind check passed 116 tests; the reconnection/lifecycle/orchestrator check passed 103 tests. No live account data or providers were used.

Full Batch 7 suite: **1,972 passed, 59 skipped, 0 failed**.

## Batch 8

Referral migration logging now omits account emails, assigned codes, and raw database errors (0103). Conditional writes preserve codes or counters that another operation has already set (0102). A bounded sorted walk checkpoints completed pages and supports resume (0104). Tests use injected fake collections; the migration was not run against any database.

Full Batch 8 suite: **1,975 passed, 59 skipped, 0 failed**.

## Batch 9

Gateway accounting now captures the original completion time before retry planning. The test moves a mocked clock across UTC midnight between attempts and verifies both timestamps (0100). Existing legacy embedding cancellation (0084) is already wired from the HTTP disconnect through to provider transport; retained as already fixed.

Full Batch 9 suite: **1,976 passed, 59 skipped, 0 failed**.

## Batch 10

Optional telemetry indexes run once after required database startup, not during shared connection establishment (0105). Failures are reported without breaking unrelated reads. Focused tests simulated rejected and stalled index setup, successful connection sharing, and connection retry. Full run: **1,978 passed, 59 skipped, 0 failed**. Real MongoDB DDL, timeout and permission cases remain unverified.

## Batch 11

Tool download counter errors are surfaced to a redacted warning without failing the response (0092). Fourteen focused DB/HTTP tests passed, followed by the full regression: **1,980 passed, 59 skipped, 0 failed**.

## Batch 12

Archive downloads are counted only after the server finishes sending the entire readable body; external redirects are tracked as intent in a separate counter (0088). This does not prove that a browser saved the file, and historical values were not rewritten. Missing archive responses also no longer carry ZIP headers. Full run: **1,983 passed, 59 skipped, 0 failed**.

## Batch 13

Tool metadata paths distinguish known duplicate rename conflicts (409), database outages (503), and missing records (404) (0091). All 24 focused fake-storage and HTTP tests passed, including the owner-only rename route.

Full Batch 13 suite on Windows Node 24.21.0: **1,988 passed, 59 skipped, 0 failed** (198 passing test files, nine skipped). `git diff --check` passed. Local ledger: 32 newly fixed, six verified already fixed, 114 pending recheck, one partial. Nothing was pushed or deployed.

Full Batch 13 suite: **1,988 passed, 59 skipped, 0 failed**.

## Batch 14

Settings mutations commit a versioned MongoDB snapshot before publication (0122). Redis stages a complete replacement and will not let an older or repeated snapshot overwrite a newer one. A confirmed save with unconfirmed publication reports a different 503 from an unconfirmed save; startup, failover and a periodic refresh can repair the live projection. Boot defaults only initialize a missing MongoDB record.

Forty focused tests and one disposable Redis integration test passed. Real MongoDB replica-set/failover and a mixed old/new application rollout were not exercised. Do not deploy mixed writers against this projection without a coordinated rollout.

Full Batch 14 suite: **1,993 passed, 60 skipped, 0 failed**. The Redis integration is included in that skip count because it ran separately against the disposable fixture.

## Batch 15

Premium gifts now extend a finite entitlement from its later expiry or the current time and do not shorten an indefinite grant (0034). The update to an existing recipient is atomic; settlement between giver debit and recipient credit is a separate open finding. A real-Mongo concurrency fixture is present but was not run here.

Audit pages now have a deterministic tie-break on _id and a matching compound index (0107). This does not give offset pagination snapshot isolation under concurrent inserts. Failed best-effort audit writes now emit bounded aggregate warnings without private event data (0108).

Full Batch 15 run: **1,996 passed, 61 skipped, 0 failed**.

## Batch 16

Invalid announcement IDs now return 400 before the repository runs; valid absent records remain 404 (0114). Admin health reads no longer overwrite sampled credential metrics; disabled and cooling-down keys have distinct gauges (0126). Monitoring probes now report separately and fast-path persistence sampling continues even when a legacy dependency fails or hangs (0127). Existing explicit unknown settings on admin health (0118) was already present.

Full Batch 16 suite: **2,004 passed, 61 skipped, 0 failed**.

## Batch 17

Generic router errors no longer echo request targets (0146). OTP verification only trusts explicit storage success and stops the login flow if verification is unavailable (0139). The full offline suite passed **2,003 tests**, with 61 skipped and zero failures. The total is one lower because the original router tests were consolidated around the new generic response contract.

## Batch 18

The master generation control now guards new app HTTP and Live admissions and Developer API inference (0140), including legacy embeddings. Discovery, status and cancellation remain available. An already-running stream or Live session is not retroactively stopped by this change. Focused coverage: 103 passed, three skipped.

The official OpenAI SDK fixture now explicitly enables generation, avoiding test connections to real infrastructure. This was a fixture-only correction after the first broad run; focused SDK checks passed.

## Batch 19

Shared pool settings reject unsupported modes rather than silently selecting legacy enforcement (0124). Snapshot hydration follows the SCAN cursor within a bound (0128) and counts only acknowledged writes (0129). Credential sweeps count confirmed quarantine changes (0130), do not overlap, and use a bounded shutdown drain (0131).

Full Batch 19 suite: **2,020 passed, 61 skipped, 0 failed**, including the corrected SDK fixture for the master generation switch.

## Batch 20

JWT and Redis session lifetimes now use the same validated seconds (0137). Live setup accounting retains provider usage delivered with the acknowledgement without forwarding ordinary early media (0148). The provider adapter validates its declared audio against the fixed 24 kHz mono PCM relay contract before forwarding (0147). Unsupported formats fail the provider stream; no resampling is implemented, and no live device or provider was used. Focused checks: 57 sign-in tests and 95 Live tests passed.

Full Batch 20 suite: **2,029 passed, 61 skipped, 0 failed**.

## Batch 21

The provider model catalogue tolerates malformed individual display labels while rejecting invalid response envelopes (0144). Usage freshness compares queued and durable requests by their matched IDs in each observation window and abstains when overlap is insufficient (0153). The existing decision timeout override (0152) was verified with a mocked transport; bounds and regression coverage were added without counting an extra new defect fix.

Full Batch 21 suite: **2,038 passed, 61 skipped, 0 failed**.

## Batch 22

Late fast finishes cannot recreate expired request status (0149); persistence still receives the finish event. The status endpoint returns unavailable if Redis fails and Mongo has no confirmed hit (0116), and both status stores apply the same pending-age rule (0117). Focused tests included disposable Redis.

Full Batch 22 suite: **2,044 passed, 62 skipped, 0 failed**.

## Batch 23

Fast-path settings polling no longer overwrites a newer local owner update with an older Redis read (0023). Legacy log cleanup keeps the 15-day age rule and caps each hourly pass at ten 500-row pages per collection (0008). The cleanup tests use fake Mongo records and do not verify live Mongo behavior.

Full Batch 23 suite: **2,049 passed, 62 skipped, 0 failed**.

## Batch 24

Reconciliation shutdown stops scheduling new work, skips later settlement stages after cancellation and bounds the wait for an already-running dependency (0151). A dispatched operation may still settle; no rollback is claimed. Public deep-health calls share in-flight work per dependency until it settles (0009). Tests also confirmed existing handling of absent and unknown batch results as unavailable rather than pending (0027, already fixed). Focused checks: 57 passed.

Full Batch 24 suite: **2,052 passed, 62 skipped, 0 failed**.

## Batch 25

Expired-subscription reads now select at most 100 oldest accounts per tick, with ten-account invalidation groups and no overlapping local cleanup (0010). An unconfirmed later write no longer hides earlier acknowledged downgrades from web limits, session invalidation and audit processing (0011). The unconfirmed write is not counted as a confirmed downgrade. No durable invalidation outbox was added. Focused tests: 30 passed, five optional live Mongo tests skipped.

Full Batch 25 suite: **2,056 passed, 62 skipped, 0 failed** after updating the older partial-expiry fixture. The wider focused rerun passed 47 tests.

## Batch 26

Key-ring rotation evicts expired material and aged metadata, removes material when the last known scope drops it, and leaves existing leases intact (0019). Focused synthetic tests verified removal, re-addition, scope sharing and late loads. The shared HTTP integration that needs dedicated Redis and Mongo fixtures was skipped.

Full Batch 26 suite: **2,059 passed, 62 skipped, 0 failed**.

## Batch 27

Compose now uses the same readiness gate as guarded API requests, while the original liveness endpoint still answers during bootstrap and draining (0006). Fastify tests and static Compose manifest validation passed. Existing handling of an all-disabled fallback pool was reverified (0112, already fixed); it reports no primary.

Full Batch 27 suite: **2,060 passed, 62 skipped, 0 failed**.

## Batch 28

The repository now declares a bounded startup index for string batch IDs (0071). No records are changed or deleted; the live Mongo query plan and legacy duplicate inventory were not checked. Developer API JSON and optional final SSE usage expose an accounting-status marker when counters are unavailable, partial or estimated, while retaining compatible numeric fields (0145). Focused API and SDK checks passed.

Full Batch 28 suite: **2,064 passed, 62 skipped, 0 failed**.

## Batch 29

Live transcript cleanup uses the actual generation profile's UTF-8 byte cap and keeps the raw transcript when an optional instruction is too large (0056). Native Live availability and enrollment use the same readiness state as guarded API calls and recheck it before reporting available (0059). Tests used local synthetic relay, authorization and provider fixtures.

Full Batch 29 suite: **2,067 passed, 62 skipped, 0 failed**.

## Batch 30

Legacy Gemma frames containing only hidden parts keep allowlisted finish and token usage metadata without forwarding hidden content or unrecognized provider fields (0098). Synthetic HTTP and unit tests passed.

Full Batch 30 suite: **2,069 passed, 62 skipped, 0 failed**.

## Batch 31

Gemini streaming classifies a provider refusal before delivering any text from that same event (0064). Observable counters are still recorded; no live provider or real key was used. Fifty-three focused local stream checks passed.

Full Batch 31 suite: **2,069 passed, 62 skipped, 0 failed**.

## Batch 32

Confirmed text completion waits at most 250 ms for trailing usage, shortened to fit the existing deadline (0063). The deliberately stopped trailing read does not undo a confirmed reply; earlier disconnects, provider errors, and incomplete streams are not treated as success. Held-body and error fixtures passed in the 105 focused checks.

Full Batch 32 suite: **2,070 passed, 62 skipped, 0 failed**.

## Batch 33

Queue wait measures only valid first starts instead of mixing in retries or stalled-job restarts (0075). The empty, unimplemented whole-batch completion histogram is no longer exported (0076). Native installation audit rows include product, platform and installation ID (0138). Referral gifting distinguishes confirmed eligibility errors from an unconfirmed storage outcome without reclassifying uncertain work as a safe retry (0115). Atomic cross-account gift settlement remains open separately.

Full Batch 33 suite: **2,073 passed, 62 skipped, 0 failed**.

## Batch 34

The usage benchmark builds canonical records for its authenticated web account and checks two exact nonempty pages (0135, full disposable-service benchmark not run). Public batch polling exposes a fixed failure code without forwarding worker diagnostics (0077). Negotiated desktop actions can outlast audio idle for a bounded two-minute window per original call, without changing absolute limits or renewing on duplicate IDs (0031).

Full Batch 34 suite: **2,077 passed, 62 skipped, 0 failed**.

## Batch 35

Live terminal persistence no longer holds shutdown indefinitely: a receipt times out after five seconds and does not claim release or replay a pending write (0029). In-band reauthentication is single-flight and time-limited without delaying Stop (0032). Queue shadow reports unknown fleet utilization when capacity is unavailable instead of dividing shared active jobs by a local worker limit (0081).

Full Batch 35 suite: **2,082 passed, 62 skipped, 0 failed**.

## Batch 36

Optional Live cleanup now retains only a bounded transcript for profiles that support it (0062); the relay still forwards the original transcript even when optional cleanup stops. Valid provider audio or text near setup is delivered after the Live ready frame, including valid content coalesced with the provider setup acknowledgement (0057). Focused unit/WebSocket fixtures passed.

Full Batch 36 suite: **2,084 passed, 62 skipped, 0 failed**.

## Batch 37

A bounded worker can close a stale OPEN Live record using exact matching terminal usage, request and attempt receipts (0054). It does not replay a provider or release a lease. Live checkpoint retry preserves the original counters and timestamp and acknowledges a duplicate only when majority-confirmed storage matches (0058). Live Mongo failover remains untested.

Full Batch 37 suite: **2,092 passed, 62 skipped, 0 failed**.

## Batch 38

Live ticket Redis operations now follow the active client and fail closed if the generation changes before acknowledgement (0028). The two-disposable-Redis test confirmed new tickets work after switching while retired tickets are not replayed. Interview Live declares only negotiated tools, and omitted calls receive one fixed refusal without reaching the client (0061).

Full Batch 38 suite: **2,095 passed, 63 skipped, 0 failed**. The separately verified Redis failover fixture is opt-in, which accounts for the additional skipped test in the default suite.

## Batch 39

Batch polling re-reads when a newer completion state does not have a result in the first job snapshot (0078). If a consistent result cannot be confirmed, the job is unavailable instead of counted complete.

Full Batch 39 suite: **2,097 passed, 63 skipped, 0 failed**.

## Batch 40

Batch HTTP submission and polling now have bounded request-side deadlines and finite queue producer retries (0073). An uncertain enqueue retains its known IDs and quota instead of planning an unsafe replay. Original-window quota refund guards were already in place (0024) and were reverified with disposable Redis, including a later window left untouched and no recreated expired counter.

Full Batch 40 suite: **2,099 passed, 64 skipped, 0 failed**. The quota boundary test also passed separately with its disposable Redis fixture.

## Batch 41

Payment QR data is read and checked before the response starts, so a failed GridFS stream can fall back to a scoped legacy disk asset (0087). The API publishes the MIME type confirmed by the file signature. Release history pages are bounded, search past the initial page, and explicitly mark incomplete coverage (0095).

Full Batch 41 suite: **2,103 passed, 64 skipped, 0 failed**.

## Batch 42

Optional legacy stream context shares a single deadline across the flag, embedding and lookup stages, propagating cancellation and continuing without context if the budget expires (0083). Retrieval now uses a capped, expiring Redis index for the requesting account instead of scanning the shared namespace (0090). Earlier unindexed context is not deleted or migrated; it ages out under its original TTL. Disposable Redis verified account separation, expiry, and the 96-entry cap.

Full Batch 42 suite: **2,109 passed, 65 skipped, 0 failed**.

## Batch 43

Both shared and database installation receipts use the same bounded local verdict cache (0047). v2 authentication then reads current status, role, and plan from the primary account store even on a cache hit (0046). Installation bindings remain cached; current Mongo readiness is now required to authorize the account. Mixed-case account issuance and refresh were reverified.

Full Batch 43 suite: **2,113 passed, 65 skipped, 0 failed**.

## Batch 44

Cached Developer API grants require fresh confirmation of the current key record before authorizing. Rotate and revoke writes request majority acknowledgment. Management routes distinguish a committed mutation from uncertain cache propagation without hiding a newly rotated secret (0049). A mixed-version rollout was not tested.

Full Batch 44 suite: **2,116 passed, 65 skipped, 0 failed**.

## Batch 45

Daily Redis rotation now pins its original destination and checks lock ownership during both rename and deletion. Image-model assignments recover after Redis rebuild (0012, 0013, 0109). Disposable Redis covered the lock-loss path; Mongo failover was not tested.

Full Batch 45 suite: **2,121 passed, 66 skipped, 0 failed**.

## Batches 46–47

Fallback routing uses a new atomic Redis snapshot on each selection, so writes on other replicas are visible to the next lookup (0110). Announcements now cap responses at 100 rows and preserve the JSON array; clients can follow `X-Next-Cursor` with `?cursor=…`. Date/ID indexes are provisioned separately from reads (0106). Mongo explain and older clients' browsing behavior were not verified.

Combined full suite: **2,128 passed, 66 skipped, 0 failed**.

## Batches 48–50

Live retention uses one MongoDB transaction per page for parent sessions and their checkpoints, without a destructive standalone fallback (0132). A disposable Redis test verified removed standard settings revert to the same defaults on fresh and populated nodes (0123, already fixed). Accounts that lose Developer API entitlement can list and revoke their own active keys, but cannot create or rotate keys (0042).

Combined full suite: **2,134 passed, 68 skipped, 0 failed**. The settings reset also passed against disposable Redis. Actual MongoDB transaction verification remains pending.

## Batches 51–52

Ticket screenshots honor the exact message selection and serve an approved image type, without silently substituting the ticket's root attachment (0051). Legacy generation SSE supports an opt-in terminal receipt for both success and failure; the unnegotiated format remains unchanged (0082). No client was switched to the new receipt.

Combined full suite: **2,145 passed, 68 skipped, 0 failed**.

## Batches 53–54

Single-key fast routing can reselect its credential for a distinct model after confirmed empty text or model incompatibility, while key failures still cannot reuse it via that exception (0021). Provider attempts whose credential preparation outlasts the deadline are no longer reported as unresolved after dispatch. Tests proved no late provider send or early release after a real dispatch (0101).

Combined full suite: **2,152 passed, 68 skipped, 0 failed**.

## Batches 55–56

Live HTTP setup now shares one deadline across admission dependencies, with late session and ticket cleanup (0055). Raw upgrades are bounded and tracked until ownership passes to the WebSocket session. A spent ticket is cancelled after timeout, peer disconnect or drain without starting the provider (0060). Loopback tests used fake datastores and did not simulate a lost Redis write acknowledgment.

Combined full suite: **2,162 passed, 68 skipped, 0 failed**.

## Batches 57–58

A stalled fast-finish write no longer blocks unrelated results or gets retried while still in flight (0018). The regular and fast executors bound retry planning, record the known failure, and ignore late fallback decisions (0022). These changes do not make the in-memory finish queue durable.

Combined full suite: **2,167 passed, 68 skipped, 0 failed**.

## Batch 59

Fallback edits now commit both fields under a MongoDB revision check and project the exact revision into Redis without overwriting newer settings (0111). The concurrent edit test preserved both edits, and disposable Redis refused an older replica's publication. Live MongoDB and mixed-version rollout were not tested.

Full Batch 59 suite: **2,172 passed, 69 skipped, 0 failed**.

## Batches 60–61

Compose pins the reviewed monitoring image manifests and the application image now includes a readiness check (0017). Inference requests with no available new credential can still recover a previously accepted scoped receipt or conflict, without claiming capacity (0069).

Combined full suite: **2,178 passed, 69 skipped, 0 failed**. Compose config was rendered with dummy settings; image startup and separate Developer API receipt lookup remain unverified.

## Batches 62–65

Referral awards atomically claim every reached threshold; counts now come from account links, and the list supports bounded cursor pages (0052, 0035, 0041). The current browser client still needs to follow the cursor for historical pages. Legacy spreadsheet parsing now uses bounded workers, verifies ZIP expansion limits with the pinned [yauzl package](https://www.npmjs.com/package/yauzl?activeTab=versions), and rejects over-budget data before provider I/O (0097). The full run also retested the referral cache fixture with acknowledged writes.

Combined full suite: **2,189 passed, 69 skipped, 0 failed**.

## Batches 66–67

Bulk queue mutations retain a scoped durable receipt with per-job outcomes, optional idempotency, and a bounded page to review (0074). Batch admission persists uncertainty before enqueue, records a matching positive acknowledgment, and can confirm admission later from readback (0026). It never resubmits unknown work.

Combined full suite: **2,195 passed, 69 skipped, 0 failed**. Queue mutations used fake jobs; no live queue was touched.

## Batches 68–69

Keyed batch submissions now claim per-account job IDs before quota and return a stable receipt without repeat enqueue (0070). Batch reads bound inline results, keep job states, and provide pagination and byte chunks for oversized output (0080). Existing frontends have not been switched to the continuation fields.

Combined full suite: **2,201 passed, 69 skipped, 0 failed**.

## Batches 70–71

Scheduled daily summaries share a majority-backed receipt per reporting day (0014). Throttled alerts distinguish accepted, definite pre-send rejection, and unconfirmed broker outcomes (0015). Only a proven pre-send rejection can get one delayed retry in its original window. Manual owner resend behavior is separate.

Combined full suite: **2,205 passed, 69 skipped, 0 failed**. Mail delivery was mocked; no real notifications were sent.

## Batches 72–74

Live cancellation is now a durable installation-scoped request. The owning relay observes it, including when a different replica received the DELETE (0030). V2 owner browser support tabs bind to their actual installation, and the legacy endpoint now issues the same revocable read-only session (0136, 0048). Previously issued unbound support tokens must be reissued.

Combined full suite: **2,209 passed, 69 skipped, 0 failed**. Cross-replica Live tests used two loopback servers with fake shared persistence.

## Batches 75-76

Announcement campaigns now store a durable per-recipient delivery outcome and never resend uncertain deliveries after a restart (0113). Batch worker redelivery now requires majority-backed execution claims and can recover a saved result without executing the provider again (0079). Older redeliveries without proof remain unconfirmed; durable terminal refund settlement remains a separate concern (0025).

Combined full suite: **2,222 passed, 69 skipped, 0 failed**. Broker and Mongo behavior used inert test fixtures, not production services.

## Batches 77-78

Composio session setup now uses a majority-backed per-account claim, including for replacing a stale session (0085). An uncertain create is reported without automatically creating another vendor session. Premium gifting debits the giver and credits the recipient in the same majority Mongo transaction (0033); when transactions are unavailable it does not attempt two independent writes.

Combined full suite: **2,231 passed, 69 skipped, 0 failed**. The first run exposed an older HTTP fixture that did not represent a Mongo session, which was corrected. Real replica-set and live Composio checks remain pending.

## Batch 79

Provider-key health updates now have a bounded request wait and visible per-replica counts for pending, unconfirmed, and settling writes (0020). Background reconciliation compares majority-backed health evidence; uncertainty itself does not restore a credential to rotation.

Full suite: **2,234 passed, 72 skipped, 0 failed**. A separate disposable MongoDB 7.0.50 replica-set run passed **8 tests**. It verified that a denied gift credit rolls back the debit, a completed batch result is recovered without another dispatch, and two Composio route replicas share one create. The provider and Composio SDK calls were simulated. The expanded optional run passed **65 tests**, with 7 skipped, after matching the fixtures' plain loopback URI requirement.

## Batch 80

Direct and bulk owner retry routes distinguish a batch that requires a new submission from jobs that can be retried normally. New batch debits have majority-backed charge receipts and require MongoDB replica-set transactions. A confirmed terminal failure generates a durable refund record; reconciliation credits the original account once in MongoDB and uses an atomic receipt for the original Redis quota windows. Legacy jobs without debit proof are marked for review instead of reducing a possibly unrelated balance. Uncertain enqueue/admission remains separate from authenticated terminal settlement.

A disposable MongoDB replica passed the charge and refund restart test; a separate Redis integration verified an interrupted acknowledgement, duplicate settlement, and rotation. All **7** opt-in gateway persistence checks also passed against a disposable MongoDB replica and two Redis instances. Mixed-version deployment and hosted dependencies remain unverified.

Full suite: **2,237 passed, 75 skipped, 0 failed**.

## Batch 81

Support lists now project a bounded latest preview and total count; new replies are written outside the ticket document (0040). Detail paging is opt-in for existing clients, with global screenshot positions preserved. Concurrent replica-set append and legacy-to-new paging passed using a real disposable MongoDB. Drain old ticket writers before a mixed-format rollout; see `docs/TICKET_MESSAGE_PAGES.md`.

Full Windows suite: **2,238 passed, 76 skipped, 0 failed**. The earlier B80 production Dockerfile build also passed on **Node 22.24.0**, with the packaged entrypoint user UID 1000. That build did not start the backend or use production services.

## Batches 82-86

- **82: support attachment ownership (0037).** New uploads have durable ownership before streaming; orphan chunks and attachments from deleted tickets are removed only after checking all references. Unproven legacy objects are retained. Real MongoDB checks passed, including interrupted uploads and preservation of unrelated shared-bucket objects.
- **83: developer-key archive (0039).** New rotations no longer grow the active record. Bounded migration and cursor paging preserve history and keep active keys visible. Focused HTTP and MongoDB tests passed.
- **84: account retirement (0050) and abandoned retry handoff (0150).** Former credentials cannot attach to a replacement account; expired handoffs become unresolved without dispatch. Focused tests and real MongoDB comparisons passed.
- **85: shared fast/normal admission (0066) and legacy durable usage (0016).** Both routes use a shared admission fence; legacy work is counted before admission and compensated with a persistent, identity-scoped receipt. Synthetic-provider and real datastore focused checks passed.
- **86: shared Redis authority (0002) and batch queue recovery (0004).** Independently configured replicas cannot each promote their own Redis. A two-Redis test recovered an accepted batch on the replacement queue without repeating a claimed execution. See `docs/BATCH_QUEUE_RECOVERY.md` for the integration limits.

## Local closeout and release boundary

The final local audit ledger reconciles all 153 original IDs and severity/title labels, with no duplicates or missing evidence: **141 patched and focused-tested, 12 already fixed**. The Node 22.24.0 local image built and reported non-root UID 1000. The first combined Windows run recorded 2,309 passing, 2 failing and 13 skipped, plus one fixture setup failure; it is not reported as a green full run. The two Redis fixture failures came from database selection/isolation, and the other failure was an assertion for the newer key-list ownership filter.

The live `origin/main` at release review is `8cd44f3`, which Render was serving. Local `main` at `160c412` has separate history. The three-way merge preview reported 64 conflicted paths. Audited code must not overwrite upstream behavior, including terminal Live receipts, gateway usage analytics, or provider response handling. No force push. The exact integrated tree must pass the suite before release.

## Continue

Recheck all pending findings against current main before patching. Keep this ledger current and distinguish passed mock tests from live dependency integration. Use isolated data and endpoints; no production push or deployment. Test the remaining Redis failover and MongoDB behavior with disposable dependencies, verify the production Node 22 runtime separately, then run the full unit/integration suites and a fresh source audit. Record any findings that still require a topology, provider, or client change instead of marking them fixed.
