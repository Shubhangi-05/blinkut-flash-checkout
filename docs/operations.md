# Consistency, operations and recovery

## What happens at the last unit

Two buyers can see the same cached availability. Both send a reserve request. For fixed-store requests, PostgreSQL locks the stock row once per batch. Each accepted request consumes part of the remaining balance and gets its own hold and versioned snapshot. A second batch must read the updated balance after the first commits. A guarded update and a CHECK constraint enforce 0 ≤ reserved ≤ on_hand. The stock, holds and outbox entries commit together. Catalog reads are eventually consistent. Admission to checkout uses the authoritative hold.

A harder race is an expiry worker arriving during payment success. Both paths lock the stock row and then the hold, recheck state and compare against the database clock. Only one leaves CHECKOUT. The transition_hold function performs the decision, mutation and event insertion in one database call, so a network round trip cannot delay the transaction between those steps. Confirmation decreases on_hand and reserved equally. Release decreases reserved only. The checkout deadline is the earlier of the original TTL and 60 seconds after claim. A late successful callback on a failed order emits a unique refund request. The simulated provider records one refund per order.

A reservation UUID is also its order UUID. The checkout key is scoped by buyer. If a claim succeeds but checkout crashes before inserting the order, a retry can claim the same hold, or the deadline releases it. Inventory emits a terminal snapshot even if the callback HTTP response is lost. Checkout consumes that snapshot and repairs a pending order. Terminal order, charge, notification and refund mutations are idempotent. The mock inbox and refund table are the final simulated effects.

## Event delivery

Redis Streams provides independent consumer groups, pending entry recovery and modest local operational cost. The same instance can host the cache and waiting room. Failure of that instance couples their availability. PostgreSQL retains every outbox payload for rebuild. A relay takes a transaction advisory lock, publishes a batch, then marks the rows published. Product writes serialize on the stock row before allocating an outbox sequence number. A crash can redeliver a batch. Each consumer commits its inbox marker with its change before XACK. XAUTOCLAIM recovers abandoned messages after three seconds. Versions reject out-of-order snapshots, and store cache generation checks prevent old reads from refilling an invalidated entry. A short cache TTL also limits stale entries if invalidation fails.

| Event | Data in addition to the shared envelope | Reader |
| --- | --- | --- |
| StockSeeded | store_id, product_id, version, available | catalog |
| InventoryReserved | stock snapshot plus reservation_id and qty | catalog |
| InventoryReleased, InventoryConfirmed | reservation snapshot plus reason | catalog, orders |
| HoldCancelled | order_id, reason for reset | orders |
| PaymentRequested | order_id, amount in mock minor units at 100 per unit | provider |
| RefundRequested | order_id | provider |
| OrderConfirmed, OrderFailed | order_id, buyer, reason | notifications |

All events include event_id, correlation_id, type, occurred_at, aggregate_key and data. Inventory keys encode the store and product pair. Other keys are order IDs. See [JSON Schema](events.schema.json).

## Replay and incident response

- Inspect failures with `docker compose exec db psql -U blinkut -c "SELECT consumer,stream_id,error FROM flash.dead_letters"`. Five failed deliveries route a message there. After correcting the cause use `docker compose exec relay node src/replay.js dlq GROUP STREAM_ID`. Other groups deduplicate the replay.
- Rebuild the catalog with `docker compose exec projector node src/replay.js catalog`. This maintenance operation locks the projection tables while rebuilding from event snapshots. Use a quiet period.
- After loss of the broker, use `docker compose exec relay node src/replay.js republish` to mark retained events for re-publication. Watch the unpublished count on the dashboard.
- A busy SKU admits up to 512 fixed-store or 16 nearest-store requests by default. Rejected buyers retry after one second with the same token and idempotency key. Redis retains a waiting ticket for five seconds and an abandoned lease for eight. Each user has a 20/s limit. If Redis is disconnected, reservation admission returns 429 while the catalog can still read PostgreSQL.
- At ten times demand, a single hot inventory row serializes writes. Queueing, database pool saturation and projection lag are likely first limits. Monitor rejected traffic separately from errors. Partition by store and product, use independent relay partitions with stable routing, and measure before raising admission. A single database, broker and relay leader remain capacity and availability limits. The demo retains event history without automatic pruning.

## Investigate 20:03

Select the date and local minute on the dashboard. Alternatively configure an MCP client with command `node` and the absolute path to `src/mcp.js` as its sole argument. The stdio server exposes `diagnose_checkout` with an ISO timestamp including offset, for example `{"at":"2026-12-22T20:03:00+05:30"}`. Ask the client why checkout errors spiked at that time. The tool reads the local ops service on port 8010. Set OPS_URL for another instance.

The dashboard and tool compare per-route checkout HTTP counters with the prior minute and include related log examples and correlation IDs. Minute counters expire after 24 hours and the log stream keeps roughly 50,000 recent error records. The diagnosis considers at most 5,000 log entries in a minute. A payment decline can produce a failed order while its callback receives HTTP 200. Look at the service and reason as well as HTTP status. A frequent signal is evidence to investigate, not proof of causation.

## Restock

The catalog sums confirmed units sold in the last hour, multiplies by two for a two-hour horizon, subtracts available stock and floors the suggestion at zero. It counts each reservation once. This simple policy assumes the last hour is representative and ignores supplier lead time.
