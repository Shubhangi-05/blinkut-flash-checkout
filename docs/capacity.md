# Fixed-rate spike testing

Run on a fresh instance of the Compose stack after following the README. Each command seeds a different store. The generator can create tens of thousands of real reservations and mock payments. The k6 container targets only the Compose gateway.

```sh
node load/run.mjs writes
node load/run.mjs hot
node load/run.mjs mixed
node load/run.mjs journey
```

The target is 3,000 completed HTTP responses/s. The generator schedules 3,100 calls/s for 15 seconds to leave space for in-flight responses at the end. A separate warm-up uses its own stock and is excluded from the measured counters. k6 uses a constant arrival rate. DURATION_SECONDS, RATE, STOCK, GOAL, VUS, MAX_VUS and USERS control the test. In CI the load generator preallocates 1,200 virtual users and permits 1,500. For longer write runs raise STOCK to cover every scheduled reservation. Stay below the reservation TTL for a single unreplenished sale.

| Profile | Measured traffic |
| --- | --- |
| writes | Authenticated, unique, one-unit reservation requests against one store and product with 50,000 units |
| hot | Same SKU contention with 500 units. Exactly 500 holds must succeed. Every other request must return a sold-out 409 |
| mixed | Nine catalog reads per reservation |
| journey | Nine catalog reads, one reservation and its checkout per eleven calls. Payment callbacks run concurrently. The driver waits up to 90 seconds for settlement and rejects missing orders, expirations and unaccounted failures |

The pass criteria include zero dropped iterations, zero 429s, zero unexpected errors, p95 below 500 ms, the throughput goal, and a passing PostgreSQL ledger audit. The generator records calls completed before the time window ends separately from final completions. The journey rate counts customer HTTP calls, not webhook callbacks. Each journey iteration is a read or a reserve/checkout pair. A generator drop counts missed iterations. Neither a catalog read nor a sold-out response counts as a successful reservation.

## Inventory reconciliation

The script runs test/audit.js with the measured number of accepted reservations. Within a repeatable-read snapshot it replays every inventory version in order, checks the peak of held plus sold units, reconciles individual reservations, validates terminal orders and compares final balances. A lost response can leave more holds than k6 observed even without overselling. The script flags that mismatch. For manual inspection use the store ID printed by the run.

```sh
docker compose exec -T gateway node test/audit.js STORE_ID STOCK
```

## Implementation

The gateway batches fixed-store requests for up to 3 ms or 64 entries. Authentication, correlation IDs, idempotency keys and HTTP outcomes are independent per buyer. Inventory groups up to 128 requests per SKU. A PostgreSQL function locks idempotency keys in sorted order, locks the stock row, and allocates units only while enough remain. Accepted holds and monotonically versioned events commit with one stock update. Expiry uses the same stock-first lock order for up to 256 holds per transaction. The inventory admission default permits 512 fixed-store requests in flight per SKU and 16 for nearest-store routing.

The gateway coalesces identical catalog reads for up to 150 ms. The downstream cache still uses projection-driven invalidation. RED metrics count all requests. ACCESS_LOG_SAMPLE controls success and conflict logging and defaults to 0.01. Unexpected errors retain correlation IDs. Checkout binds the buyer, key and reservation using a transaction, then creates an order and its payment event together. Payment settlement waits for the inventory response outside the order database transaction and uses a conditional update to elect one terminal result.

## Measured limits

In the [first warmed CI run](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51731376897), the dedicated write test accepted all 46,500 reservations. 46,484 finished within the window, or 3,098.93 RPS. The p95 was 51.86 ms, with no drops, 429s, errors or oversells. The audit reconciled all 46,501 stock versions including the seed. The other three profiles missed scheduled iterations with the original 480-user generator limit. Their database audits observed no oversell. Across the journey workload, 3,917 orders confirmed and 215 declined. None remained pending.

Local Docker Desktop shared resources with the load generator. The initial cold hot-SKU run completed 110 calls/s in the window. The database accepted 500 of 500 units while 499 successful responses reached the client. The cold mixed run completed 367.6 calls/s. It recorded 580 holds and 543 client acknowledgments. These local runs failed the capacity and response-count checks. Neither exceeded stock. The smaller original reservation profile improved from 31.65 to 118.63 RPS with 50 holds, 450 sellouts and no shedding. The local checkout rerun confirmed 12 orders from 12 units with one decline and zero oversell, but p95 of 2,239 ms exceeded the original 2,000 ms threshold.

A 15-second run measures a short spike on the tested host. It does not guarantee sustained capacity, disaster recovery or 3,000 distinct paid orders per second.
