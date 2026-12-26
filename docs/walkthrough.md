# Blinkut competition walkthrough

Use this as a rehearsal outline. The organizer has not specified a recording format. Keep the storefront, the private operations page and the [load report](capacity.md) open. Hide tokens, request headers, terminal history, billing details and environment files when sharing a screen.

## A four-minute live demo

| Time | Show | Explain |
| --- | --- | --- |
| 0:00–0:30 | Home, store selector, search | “Five units per product across 20 products and 500 stores give us 50,000 units. The page reads projected availability. The inventory service decides whether a buyer gets the last unit.” |
| 0:30–1:10 | Select a store with five ladoos, reserve two, refresh, reopen My orders, pay | “The reservation has a deadline. Reloading keeps this tab’s reservation. Checkout creates a pending order. The payment provider sends a signed webhook later. The order confirms only after inventory consumes the hold.” If declined, show released stock. |
| 1:10–1:45 | Select the same store on the private dashboard | “Two confirmed units sold during the last hour predict four units over two hours. With three available, the suggestion is one.” Read the actual figures if the store already has sales. |
| 1:45–2:10 | In a fresh store reserve the full quantity of one item. After the projection catches up, click Find nearby on the sold-out item | “We use the selected store as a point on a synthetic map. Inventory locks the closest eligible stock row and records the actual fulfillment store. The original unpaid hold will expire.” |
| 2:10–2:50 | Show the full Google Cloud suite before gateway optimization | “On the VM, 46,500 attempts competed for 500 units. Exactly 500 holds succeeded and 46,000 got sold-out responses. In the separate checkout run, 4,040 orders confirmed and all 187 simulated declines released stock. All four audits found zero overselling. We measured 1,889 requests per second on the hot product and 1,409 across the checkout journey. We missed our 3,000 target. Scheduled latency shows requests falling behind.” |
| 2:50–3:30 | Operations dashboard, Inspect minute, correlated logs | “The MCP server and dashboard use the same evidence. I compare HTTP errors with the prior minute, look for recurring reasons and use a correlation ID to inspect related records.” Explain missing data explicitly. |
| 3:30–4:00 | Show the recovery test and architecture | “The outbox is committed with each mutation. Redis Streams can redeliver messages. Inbox keys and stock versions prevent duplicates from changing the result twice. The projector recovers from a restart.” |

## Four questions from the brief

### What is your consistency model?

PostgreSQL serializes conflicting writes per store and product. A batch locks the stock row, checks quantities, and commits the updated balance, holds and versioned outbox records together. The database enforces `0 <= reserved <= on_hand`. A catalog read can lag. The authoritative reservation check prevents a stale page from selling unavailable stock. Order settlement across services is eventually consistent. There is no distributed transaction spanning payment and inventory.

### What was the hardest race?

“Payment success can arrive while expiry is reclaiming the last unit. Both paths lock stock before the hold and check the state and database time again. A confirmed unit reduces both on-hand and reserved. A release reduces reserved alone. A late successful charge on a released hold triggers an idempotent mock refund. If inventory committed but the HTTP response was lost, its terminal event lets checkout reconcile the order.”

Show `transition_hold` and `expire_batch` in [schema.sql](../src/schema.sql), the conditional settlement in [checkout.js](../src/checkout.js), and the expiry/refund test in [e2e.js](../test/e2e.js).

### Why Redis Streams?

“Separate groups let the catalog, checkout, payment provider and notifications progress independently. Pending entries and XAUTOCLAIM support crash recovery. Redis already supports caching and admission control, which keeps the demo small. The tradeoff is a shared failure domain. A broker outage also affects admission and cache access. PostgreSQL retains the event history for replay.”

Delivery is at least once. A relay crash between XADD and publication bookkeeping can duplicate a message. Explain where the consumer commits its inbox record before acknowledging Redis. See [events.js](../src/events.js).

### What breaks first at 10×?

“A hot product still has one serialized stock balance. Waiting time and admission pressure are likely to grow first. I’d measure gateway CPU, database lock waits, pool queues, Redis latency, unpublished events and projection lag. I’d run the generator separately to isolate scheduling delays. I’d then scale stateless processes and partition stock and relay work by store and product. One hot key still needs an explicit allocation strategy. I’d preserve a hard stock bound before splitting it.”

The 10× scenario is a forecast. There is no 30,000 RPS test result. A catalog request, a sold-out response and a paid order are different outcomes.

## Show the AI operations tool

The MCP client supplies the recorded timestamp with an explicit offset to `diagnose_checkout`. The Node.js MCP server is a tool for an AI client. The dashboard calls the underlying diagnosis service directly. Both use measured counters and recent logs. Neither infers a cause from an empty minute.

1. On the same host as the Compose stack, run `node test/ops.js`. It deliberately makes one unauthenticated request, verifies the 401, and checks that MCP finds its correlation ID. This is a controlled probe.
2. For the sample question “why did checkout errors spike at 20:03?”, use the actual date and timezone of the incident. A local time of 20:03 in India is 14:33 UTC. On the dashboard choose the minute in the browser’s timezone. If there are no retained metrics, say so and show the minute of the probe instead.
3. Compare the route and status counts with the preceding minute. Check the trace examples. Multiple 401s suggest an authentication problem. A 429 indicates admission pressure. A 5xx warrants checking dependencies. A mock decline can produce a failed order even when the callback received HTTP 200. A frequent signal is a lead, not proof.

Example client configuration, with the absolute path adjusted for your machine.

```json
{
  "mcpServers": {
    "blinkut": {
      "command": "node",
      "args": ["/absolute/path/to/blinkut-flash-checkout/src/mcp.js"]
    }
  }
}
```

The default ops URL is loopback on port 8010. Use the local stack at [the dashboard](http://127.0.0.1:8010/) or an authenticated SSH port forward to the VM. Keep the dashboard private. For terminal-only access on the VM, run `curl -fsS http://127.0.0.1:8010/snapshot`.

## Evidence to have ready

For the optimized gateway, show the [GitHub Actions measurements](capacity.md) separately from the earlier Google Cloud VM test. The journey achieved 3,088 and 3,010.6 HTTP requests/s on two CI runs. Neither passed the full latency checks. Each run created 4,227 orders and had zero overselling. Use the measured VM results when discussing deployment capacity.

- [OpenAPI](openapi.json), [event schema](events.schema.json) and [recovery commands](operations.md).
- `docker compose exec -T checkout npm test` for concurrency, guest isolation, duplicate callbacks, expiry, refunds, notifications and nearest-store fallback.
- `node test/chaos.js` on an isolated demo stack. It temporarily stops the projector. Avoid interrupting judging traffic.
- [Load report](capacity.md) for results and limitations. The latest local architecture includes one database, one Redis instance, synchronous inventory admission and asynchronous projections. Cloud and CI results are separate measurements.
- [Helm chart](../deploy/README.md) for Kubernetes. The competition VM uses Compose. Do not claim a Kubernetes deployment from a chart alone.
