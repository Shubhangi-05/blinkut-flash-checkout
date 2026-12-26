# Fixed-rate spike testing

## Gateway optimization · c422386 · GitHub Actions

The [integration workflow](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51942953795) passed. On the [first capacity attempt](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51942953566/attempts/1), **all four profiles exceeded 3,000 HTTP requests/s with zero overselling. The checkout journey failed the scheduled p95 limit.** Each profile ran on a separate GitHub-hosted Ubuntu runner with a local Compose stack and k6. These figures apply only to those runners.

| Profile | In 15 s | Requests/s | HTTP p95 ms | Scheduled p95 ms | Unexpected errors | Oversold | Overall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| hot | 46,484 | 3,098.93 | 9.34 | 10.29 | 0% | 0 | Pass |
| mixed | 46,494 | 3,099.60 | 9.52 | 10.19 | 0% | 0 | Pass |
| writes | 46,470 | 3,098.00 | 45.82 | 55.58 | 0% | 0 | Pass |
| journey | 46,320 | 3,088.00 | 316.95 | 773.13 | 0% | 0 | Fail |

Each run scheduled 46,500 requests at 3,100/s and completed all calls including drain. No calls were shed or dropped. All four PostgreSQL audits passed. Hot accepted exactly 500 holds and returned 46,000 sold-out responses. The journey mixes nine catalog reads with a reservation and a checkout. Of 4,227 orders, 4,023 confirmed and 204 were declined, with none pending or expired. The scheduled p95 includes time spent behind the planned send time. Its threshold remains 500 ms.

The [unchanged journey repeat](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51942953566/attempts/2) completed 45,159 responses in the window (3,010.60 requests/s). HTTP p95 was 537.52 ms and scheduled p95 was 1,084.42 ms. Both exceeded 500 ms. All 46,500 calls completed including drain, with zero unexpected errors, drops, shedding or overselling. There were 4,019 confirmations, 208 declines with releases and no expired or pending orders. Both attempts reached the throughput target for 15 seconds. Neither passed every latency check.

## Competition VM · Google Cloud

### Full suite on 26 December 2026, before gateway optimization

The operator ran `scripts/test-vm.sh --full` on the four-vCPU Debian VM. The nine health, integration, MCP, smoke, inventory, recovery, reservation and checkout checks passed, including the post-load health check. **All four timing checks failed. All four stock audits passed with zero overselling.** [View the measurements, PostgreSQL audits and Docker CPU samples](evidence/vm-2026-12-26-full.json).

Each profile offered 3,100 HTTP requests/s for 15 seconds to the internal gateway. k6 shared the VM. Each completed all 46,500 requests including drain, with zero unexpected errors, 429s or dropped calls. The target requires at least 3,000 in-window requests/s and both p95 measurements below 500 ms.

| Profile | Completed in 15 s | Requests/s | HTTP p95 ms | Scheduled p95 ms | Oversold |
| --- | ---: | ---: | ---: | ---: | ---: |
| hot | 28,329 | 1,888.60 | 171.80 | 8,328.75 | 0 |
| mixed | 38,066 | 2,537.73 | 173.60 | 3,126.10 | 0 |
| writes | 26,713 | 1,780.87 | 184.36 | 10,407.85 | 0 |
| journey | 21,132 | 1,408.80 | 312.97 | 17,111.42 | 0 |

The hot store accepted 500 holds and returned 46,000 expected sold-out conflicts. The journey created 4,227 orders. All 4,040 successful payments confirmed and all 187 simulated declines released stock. The initial 50,000 units reconciled to 45,960 available and 4,040 sold, with no pending or expired orders.

Docker reported gateway CPU peaks of 106%, 120% and 115% on hot, mixed and writes. During the journey PostgreSQL peaked at 144%, checkout at 90% and the gateway at 88%. A value of 100% corresponds to one logical CPU. Samples include warmup and drain. The peaks occurred at potentially different times and cannot establish a specific cause such as database lock contention.

### Changes to measure on the next run

The gateway uses Node HTTP directly for common catalog reads and small JSON reservations. Both the optimized and Express routes share request admission, tracing, metrics, cache and reservation logic. Checkout skips redundant lookups and avoids locking already settled orders during reconciliation. Its Redis dashboard aggregates completion counts by minute in 50 ms batches. A process crash can lose an unflushed dashboard sample. Prometheus observations are immediate. No stock, payment, outbox or benchmark threshold changed. The figures above predate these changes.

### Earlier individual runs

**26 December 2026 · All four PostgreSQL audits passed with zero oversold units. All four workloads missed the 3,000 requests/s goal and the scheduled p95 limit of 500 ms.** [Download the k6 summaries and stock audits](evidence/vm-2026-12-26.json).

The operator ran `sudo node load/run.mjs PROFILE` for each profile below on a Debian 13 VM with four vCPUs. Docker Compose hosted both k6 and the application. Requests went to the internal gateway, bypassing public HTTPS. Each run scheduled 3,100 requests/s for 15 seconds against a separate test store. The supplied terminal output did not include a commit ID or CPU samples.

| Profile | In 15 s | Late | Requests/s in 15 s | HTTP p95 ms | Scheduled p95 ms | Unexpected errors | Oversold |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| hot | 32,904 | 13,596 | 2,193.60 | 157.34 | 5,416.91 | 0% | 0 |
| mixed | 37,777 | 8,723 | 2,518.47 | 176.74 | 3,244.49 | 0% | 0 |
| writes | 26,762 | 19,738 | 1,784.13 | 180.91 | 10,230.11 | 0% | 0 |
| journey | 21,255 | 25,245 | 1,417.00 | 298.83 | 16,036.20 | 0% | 0 |

All 186,000 calls eventually completed. Of these, 118,698 finished inside the four measurement windows and 67,302 finished late. No calls were dropped or shed. HTTP p95 measures the request after dispatch. Scheduled p95 runs from the assigned time slot to completion. Virtual users can fall behind as they wait for earlier responses. The timing gap alone cannot identify the bottleneck.

- **Hot product.** Exactly 500 holds succeeded against 500 units. The other 46,000 attempts returned expected sold-out conflicts. Across 501 stock versions, the peak commitment was 500.
- **Mixed traffic.** 41,850 catalog reads and 4,650 successful holds left 45,350 units available at audit time.
- **Writes.** All 46,500 holds were unique and 3,500 units remained available at audit time.
- **Checkout journey.** A cycle contains nine reads, one reservation and one checkout. Throughput counts HTTP requests. The 4,227 orders settled as 4,018 confirmations and 209 simulated declines (4.94%). All 209 declined holds were released. No orders expired or remained pending. No holds remained, and 45,982 available units plus 4,018 sold units matched the 50,000 seeded.

### Diagnose one workload

Run `bash scripts/profile-vm.sh journey` in a quiet window. The probe retains the original rate, timing checks and exit status. It writes private samples under `~/blinkut-results` and prints a compact summary even if the benchmark fails. Compare host idle time and I/O wait with per-container CPU and sampled PostgreSQL waits. One busy CPU counts as 100% in Docker. Short waits may fall between samples. Sampling itself adds overhead. A separate load generator would help isolate contention with k6.

### Earlier hot run before the storefront release

The operator supplied this k6 and PostgreSQL audit output from the 4 vCPU Debian 13 VM before the storefront release. The load generator ran on the same host as Docker Compose and used the internal gateway. The run did not traverse the public HTTPS endpoint. Reproduce with `sudo node load/run.mjs hot` on a configured checkout. Each invocation seeds a new store.

| Measurement | Observed |
| --- | ---: |
| Offered rate for 15 seconds | 3,100 requests/s |
| Responses inside 15 seconds | 34,076 |
| In-window throughput | 2,271.73 requests/s |
| Completed including drain | 46,500 |
| Late completions | 12,424 |
| HTTP p95 | 142.18 ms |
| Scheduled p95 | 4,898.43 ms |
| Successful holds / expected sold-out 409s | 500 / 46,000 |
| Unexpected error rate / shed / missing | 0% / 0 / 0 |
| Seeded units / peak committed / oversold | 500 / 500 / 0 |
| Stock history versions | 501 |

The ledger passed. The performance test failed the 3,000 RPS and scheduled latency thresholds. There were no payments in this profile. The timing gap shows work backing up against the schedule. It does not isolate which component limited throughput. Inspect the saved store with `sudo docker compose exec -T gateway node test/audit.js rate-045d8a8d-ed5c-4ba3-840a-8312e2c457c3 500`. After expiry, current balances can differ and there can be more versions. The historical peak still counts the original holds.

## Storefront release · 1825cc0

The [integration run](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51938462020) passed. The [first capacity attempt](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51938461979/attempts/1) used four separate GitHub-hosted Ubuntu runners. Each ran the full stack alongside k6. Each profile scheduled 46,500 calls over 15 seconds. Completed RPS includes only responses within the window.

| Profile | Completed in 15 s | RPS | HTTP p95 ms | Scheduled p95 ms | Reservations | Unexpected error rate | Oversold | Timing |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| writes | 46,397 | 3,093.13 | 103.02 | 347.29 | 46,500 | 0% | 0 | Pass |
| hot | 46,483 | 3,098.87 | 65.75 | 90.00 | 500 | 0% | 0 | Pass |
| mixed | 46,495 | 3,099.67 | 8.76 | 9.26 | 4,650 | 0% | 0 | Pass |
| journey | 29,177 | 1,945.13 | 222.25 | 8,308.55 | 4,227 | 0% | 0 | Fail |

Each profile eventually completed all calls with no 429s, missing calls or unexpected HTTP errors. All four PostgreSQL audits passed. Hot produced exactly 46,000 expected sold-out 409s. The journey confirmed 4,009 orders and recorded 218 simulated declines. There were no expired or pending orders. The journey failed scheduled latency and in-window throughput. These API benchmarks exclude browser asset downloads.

The [unchanged journey rerun](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51938461979/attempts/2) completed 36,369 responses in 15 seconds, or 2,424.60 RPS. HTTP p95 was 223.61 ms and scheduled p95 was 3,694.20 ms. All calls finished including drain, with no unexpected errors, missing calls or 429s. The 4,227 orders reconciled to 4,020 confirmations and 207 simulated declines with no pending orders, expired orders or oversold units. The timing gates still failed.

## Earlier admission batching results (e715f5f)

**All measured inventory audits found zero oversell. This earlier capacity run failed.** The sellout and mixed profiles passed on the first attempt. The checkout journey passed on a repeat. The write-only profile exceeded 3,000 RPS once on this revision but missed its scheduled p95 gate, and a repeat fell below 3,000 RPS. A 15-second spike on a shared host is insufficient evidence of reliable sustained throughput.

Each load profile ran against an isolated Docker Compose deployment on a GitHub-hosted Ubuntu runner. k6 shared that runner. The test offered 3,100 customer HTTP requests/s over a 15-second window and counted late responses separately. This target measures API throughput. It includes reads in the mixed and journey workloads and expected stock conflicts in the sellout workload.

### [First attempt](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51735662860/attempts/1)

| Profile | Completed in 15 s | RPS | HTTP p95 ms | Scheduled p95 ms | Reservations | Unexpected error rate | Oversold | Timing |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| writes | 45,518 | 3,034.53 | 146.78 | 501.97 | 46,500 | 0% | 0 | Fail |
| hot | 46,470 | 3,098.00 | 68.04 | 94.68 | 500 | 0% | 0 | Pass |
| mixed | 46,491 | 3,099.40 | 28.33 | 33.65 | 4,650 | 0% | 0 | Pass |
| journey | 28,135 | 1,875.67 | 234.97 | 8,611.26 | 4,227 | 0% | 0 | Fail |

Each job completed 46,500 calls including late responses. No calls were shed. The hot test returned exactly 500 reservations and 46,000 sold-out responses. The journey settled 4,018 confirmations and 209 mock declines with no pending or expired orders. All four database audits passed. The writes profile missed the scheduled p95 limit by 1.97 ms. The journey missed both scheduled latency and in-window throughput.

### [Repeat on the same commit](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51735662860/attempts/2)

The failed jobs were rerun on fresh hosts with the same settings. Journey completed 46,450 calls inside the window at **3,096.67 RPS**, 95.98 ms HTTP p95 and 183.65 ms scheduled p95. There were no missing calls, 429s or unexpected errors. All 4,227 checkout requests settled, with 4,009 confirmed orders, 218 mock declines, zero expirations and zero pending. The audit checked 8,455 snapshots and found zero oversell. The writes job stopped during deployment when Docker Hub returned HTTP 502 for the PostgreSQL image. It produced no measurement on attempt 2.

The [write retry after registry recovery](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51735662860/attempts/3) completed 36,461 calls within the window (2,430.73 RPS, 140.57 ms HTTP p95, 3,714.02 ms scheduled p95). All 46,500 reservations eventually succeeded with zero 429s, unexpected errors or missing calls. The audit reconciled all 46,501 stock snapshots with zero oversell. This run missed both timing targets. A follow-up capacity study should separate the load generator from the service host and record host CPU, write latency and projection lag alongside each test to distinguish server saturation from scheduling delays.

### Local Docker verification

All five end-to-end tests passed on Windows Docker Desktop. A separate burst from two buyers produced 20 holds and five rate-limited attempts with Retry-After for one buyer, while five requests with the same idempotency key for another buyer returned one reservation. The [Linux integration run](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51735662929) passed the credential check, end-to-end suite, MCP diagnostics, projector restart drill, k6 smoke tests and the 500-store projection check.

| Local k6 profile | Attempts | RPS | HTTP p95 ms | Accepted | Sold out | Confirmed | Unexpected errors | Oversold |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 40-user reserve | 500 | 243.22 | 233.20 | 50 | 450 | n/a | 0 | 0 |
| 8-user checkout | 24 | 16.54 | 294.69 | 12 | 12 | 12 | 0 | 0 |

These local smoke-test rates include setup and any status polling. Expected 409s count as raw non-2xx responses. The checkout profile also waits for asynchronous payment.

The local full-rate hot test **failed its throughput target**. It completed 7,678 calls within the window (511.87 RPS) and 22,827 including drain time (881.16 ms HTTP p95). Another 23,673 calls never completed before k6 stopped. Of the completed calls, 500 succeeded, 22,327 returned sold out, and none were shed or unexpected errors. The independent audit for store `rate-936e7cdb-3d79-4752-ad1a-dc7fc2cbe65e` reconciled all 501 versions with 500 units seeded, peak commitments of 500 and **zero oversell**.

## Before admission batching (b5cbf92)

The [GitHub Actions capacity run, attempt 1](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51734360179/attempts/1) used a separate Ubuntu runner per profile. Each ran Docker Compose and k6 on the same host. Each scheduled 46,500 calls with 400 test identities. All four completed every call including late completions. All four PostgreSQL audits passed with **0 oversold units**, no unexpected HTTP errors, no 429s and no missing calls. Three profiles passed the timing targets on this attempt.

| Profile | Completed in 15 s | RPS | HTTP p95 ms | Scheduled p95 ms | Reservations | Unexpected error rate | Oversold | Timing |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| writes | 43,188 | 2,879.20 | 118.42 | 1,140.75 | 46,500 | 0% | 0 | Fail |
| hot | 46,485 | 3,099.00 | 52.02 | 58.81 | 500 | 0% | 0 | Pass |
| mixed | 46,496 | 3,099.73 | 5.91 | 6.74 | 4,650 | 0% | 0 | Pass |
| journey | 46,455 | 3,097.00 | 106.12 | 210.78 | 4,227 | 0% | 0 | Pass |

The sellout run returned 500 reservations and 46,000 expected 409 responses. The journey started 4,227 orders. After asynchronous settlement, 4,005 were confirmed and 222 declined by the mock provider. None expired or remained pending. The audit reconciled 8,455 inventory versions including seed, holds and terminal decisions. The 3,097 RPS figure includes reads, reservations and checkout requests. It does not measure payment throughput.

The [repeat of the write test](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51734360179/attempts/2) also missed the target. It recorded 2,442.80 RPS, 140.88 ms HTTP p95 and 4,016.07 ms scheduled p95. All 46,500 calls eventually succeeded. The database audit found zero oversell. This variation motivated batching Redis admission checks and increasing the maximum gateway batch delay from 3 to 6 ms.

The [verification workflow](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51734360072) also passed the integration suite, incident tool, consumer restart, smaller k6 tests and 500-store projection check. On the local Windows Docker deployment the five integration tests passed. A local 8-user checkout rerun with 24 attempts produced 97 HTTP requests, 17.06 RPS, 149.42 ms p95, 12 confirmed orders, 12 expected sellouts, zero unexpected errors and zero oversold units. See the local saturation results below.

## Reproduction

Run on a fresh instance of the Compose stack after following the README. Each command seeds a different store. The generator can create tens of thousands of real reservations and mock payments. The k6 container targets only the Compose gateway.

```sh
node load/run.mjs writes
node load/run.mjs hot
node load/run.mjs mixed
node load/run.mjs journey
```

The target is 3,000 completed HTTP responses/s. The generator schedules 3,100 calls/s for 15 seconds to leave space for in-flight responses at the end. A separate warm-up uses its own stock and is excluded from the measured counters. For longer write runs raise STOCK to cover every scheduled reservation. Stay below the reservation TTL for a single unreplenished sale.

By default, 251 k6 virtual users share a fixed timeline of 46,500 HTTP calls starting eight seconds into the scenario. Each worker sleeps until its next slot and catches up if delayed. A checkout depends on its reservation and occupies the next slot. HTTP p95 measures request duration. Scheduled p95 also includes any wait behind earlier requests, dependency on reservation and generator delays. A late call counts toward latency and final totals but contributes nothing to in-window RPS. Missing calls fail the run. The driver accepts DURATION_SECONDS, RATE, STOCK, GOAL, VUS and USERS. Set SCHEDULER=arrival for k6's built-in constant arrival rate executor with optional MAX_VUS. That mode reports dropped iterations instead of scheduled latency.

| Profile | Measured traffic |
| --- | --- |
| writes | Authenticated, unique, one-unit reservation requests against one store and product with 50,000 units |
| hot | Same SKU contention with 500 units. Exactly 500 holds must succeed. Every other request must return a sold-out 409 |
| mixed | Nine catalog reads per reservation |
| journey | Nine catalog reads, one reservation and its checkout per eleven calls. Payment callbacks run concurrently. The driver waits up to 90 seconds for settlement and rejects missing orders, expirations and unaccounted failures |

The pass criteria include zero drops, zero 429s, zero unexpected errors, each reported p95 below 500 ms, the throughput goal, and a passing PostgreSQL ledger audit. The journey rate counts customer HTTP calls and excludes payment callbacks. A 409 counts as expected only for a sold-out response in the hot test. Only a successful reserve response counts as a reservation.

## Inventory reconciliation

The script runs test/audit.js with the measured number of accepted reservations. Within a repeatable-read snapshot it replays every inventory version in order, checks the peak of held plus sold units, reconciles individual reservations, validates terminal orders and compares final balances. A lost response can leave more holds than k6 observed even without overselling. The script flags that mismatch. For manual inspection use the store ID printed by the run.

```sh
docker compose exec -T gateway node test/audit.js STORE_ID STOCK
```

## Implementation

The gateway batches fixed-store requests for up to 6 ms or 64 entries. Authentication, correlation IDs, idempotency keys and HTTP outcomes are independent per buyer. Inventory runs up to 64 admission checks per Redis call, then groups up to 128 reservations per SKU. A PostgreSQL function locks idempotency keys in sorted order, locks the stock row, and allocates units only while enough remain. Accepted holds and monotonically versioned events commit with one stock update. Expiry uses the same stock-first lock order for up to 256 holds per transaction. The inventory admission default permits 512 fixed-store requests in flight per SKU and 16 for nearest-store routing.

The gateway coalesces identical catalog reads for up to 150 ms. The downstream cache still uses projection-driven invalidation. RED metrics count all requests. ACCESS_LOG_SAMPLE controls success and conflict logging and defaults to 0.01. Unexpected errors retain correlation IDs. Checkout binds the buyer, key and reservation using a transaction, then creates an order and its payment event together. Payment settlement waits for the inventory response outside the order database transaction and uses a conditional update to elect one terminal result.

Each inventory claim or settlement runs in a single PostgreSQL statement with stock-before-hold locking. Provider, notification and order consumers group inbox writes with their effects and acknowledge Redis only after commit. If a batch fails, the consumer retries individual events. Provider callbacks reuse connections and record successful deliveries in groups. A crash before recording delivery can repeat a signed callback, so the inventory and checkout transitions remain idempotent.

## Earlier measurements and local limits

In the [first warmed CI run](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51731376897), the dedicated write test accepted all 46,500 reservations. 46,484 finished within the window, or 3,098.93 RPS. The p95 was 51.86 ms, with no drops, 429s, errors or oversells. The audit reconciled all 46,501 stock versions including the seed. The other three profiles missed scheduled iterations with the original 480-user generator limit. Their database audits observed no oversell. Across the journey workload, 3,917 orders confirmed and 215 declined. None remained pending.

The [1,200-user run](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51732468444) passed only the mixed profile. More generator concurrency did not consistently improve throughput. After switching to evenly paced deadlines, [the first journey](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51733235520) delivered 2,574.27 RPS. [The next run](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51733780882) delivered 2,219.33 RPS after moving inventory state transitions into one database call. Both missed the journey goal, passed the other three profiles and reconciled all orders without overselling.

### Windows Docker Desktop

The local services share resources with the load generator. The cold hot-SKU run completed 110 calls/s in the window. The database accepted 500 of 500 units while 499 successful responses reached the client. The cold mixed run completed 367.6 calls/s. It recorded 580 holds and 543 client acknowledgments. Both failed the capacity and response-count checks. Neither exceeded stock.

The paced local sellout test on commit e000ba1 delivered 3,531 calls in 15 seconds (235.4 RPS, HTTP p95 1,237.79 ms). It completed 14,733 calls including the drain period with a 1.26% unexpected error rate and 31,767 missing calls. The audit for store `rate-c12a56a2-abc2-43ee-8f60-16a17aa55ce0` matched all 500 successful holds and 501 stock versions with **zero oversell**. This host failed the 3,000 RPS target.

The smaller original reservation profile improved from 31.65 to 118.63 RPS with 50 holds, 450 sellouts and no shedding. A local checkout run with a decline exceeded its 2,000 ms threshold at 2,239 ms. A subsequent run on c4200bd confirmed 12 orders from 12 units with 12 expected sellouts, 15.05 RPS, 340.21 ms p95 and zero unexpected errors or oversells.

A 15-second run measures a short spike on the tested host. It does not guarantee sustained capacity, disaster recovery or 3,000 distinct paid orders per second.
