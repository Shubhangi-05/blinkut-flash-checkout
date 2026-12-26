import {
  app,
  env,
  error,
  tx,
  pool,
  identity,
  key,
  uuid,
  hmac,
  same,
} from "./common.js";
import { consumeBatch } from "./events.js";
import { postJson } from "./rpc.js";

async function hold(id, buyer, action, cid) {
  const response = await postJson(
    env.INVENTORY_URL + "/internal/hold",
    JSON.stringify({ id, buyer, action }),
    {
      "X-Correlation-ID": cid,
      "X-Internal-Token": env.INTERNAL_TOKEN,
    },
    3500,
  );
  const data = JSON.parse(response.text);
  if (response.status !== 200) throw error(response.status, data.error);
  return data;
}
// Bind the buyer's key first. The same transaction-scoped reservation lock
// protects the event consumer from seeing an uncommitted checkout as missing.
const bindCheckout = `
  WITH binding AS (
    INSERT INTO checkout_keys (buyer, key, order_id) VALUES ($1, $2, $3)
    ON CONFLICT (buyer, key) DO UPDATE SET order_id = excluded.order_id
      WHERE checkout_keys.order_id = excluded.order_id
    RETURNING order_id
  ), guarded AS MATERIALIZED (
    SELECT order_id, pg_advisory_xact_lock(hashtextextended(order_id::text, 3))
    FROM binding
  )
  SELECT o.buyer, o.status FROM guarded g LEFT JOIN orders o ON o.id = g.order_id`;

// The first statement's snapshot can predate a concurrent checkout that won
// the lock. Use a fresh snapshot here and emit only for a newly inserted order.
const createOrder = `
  WITH created AS (
    INSERT INTO orders (id, buyer, cid)
    SELECT $1::uuid, $2::uuid, $3::text WHERE $4::boolean
    ON CONFLICT (id) DO NOTHING
    RETURNING id, status, cid
  ), requested AS (
    INSERT INTO outbox (body)
    SELECT jsonb_build_object(
      'event_id', gen_random_uuid(), 'type', 'PaymentRequested',
      'aggregate_key', id::text, 'correlation_id', cid, 'occurred_at', clock_timestamp(),
      'data', jsonb_build_object('order_id', id, 'amount', $5::integer)
    ) FROM created
  )
  SELECT id, status FROM created
  UNION ALL
  SELECT id, status FROM orders
  WHERE NOT EXISTS (SELECT FROM created) AND id = $1 AND buyer = $2`;

// Inventory serializes confirm/release and always returns its terminal state.
// A webhook and the reconciliation consumer can race here. Only the winner
// updates PAYMENT_PENDING, and only a new refund request emits a refund event.
const settleOrder = `
  WITH locked AS MATERIALIZED (
    SELECT id, buyer, cid, status FROM orders WHERE id = $1 FOR UPDATE
  ), changed AS (
    UPDATE orders o SET status = $2, reason = $3
    FROM locked l WHERE o.id = l.id AND l.status = 'PAYMENT_PENDING'
    RETURNING o.id, o.buyer, o.cid, o.status, o.reason
  ), outcome AS (
    SELECT id, cid, status FROM changed
    UNION ALL
    SELECT id, cid, status FROM locked WHERE status <> 'PAYMENT_PENDING'
  ), refunds AS (
    INSERT INTO refund_requests (order_id)
    SELECT id FROM outcome WHERE $4::boolean AND status = 'FAILED'
    ON CONFLICT DO NOTHING RETURNING order_id
  ), events AS (
    SELECT 1 AS step, id, cid,
      CASE WHEN status = 'CONFIRMED' THEN 'OrderConfirmed' ELSE 'OrderFailed' END AS kind,
      jsonb_build_object('order_id', id, 'buyer', buyer, 'reason', reason) AS data
    FROM changed
    UNION ALL
    SELECT 2, id, cid, 'RefundRequested', jsonb_build_object('order_id', id)
    FROM outcome JOIN refunds ON order_id = id
  ), published AS (
    INSERT INTO outbox (body)
    SELECT jsonb_build_object(
      'event_id', gen_random_uuid(), 'type', kind,
      'aggregate_key', id::text, 'correlation_id', cid, 'occurred_at', clock_timestamp(),
      'data', data
    ) FROM events ORDER BY step
  )
  SELECT status FROM outcome`;

async function finish(db, id, confirmed, reason, paid = false) {
  const { rows } = await db.query({
    name: "settle-order-v1",
    text: settleOrder,
    values: [id, confirmed ? "CONFIRMED" : "FAILED", reason, paid],
  });
  return rows[0]?.status;
}

export function checkout() {
  app.post("/api/checkout", async (req, res) => {
    const buyer = identity(req),
      k = key(req),
      id = uuid(req.body?.reservation_id);
    res.json(
      await tx(async (c) => {
        const {
          rows: [binding],
        } = await c.query({
          name: "bind-checkout-v1",
          text: bindCheckout,
          values: [buyer, k, id],
        });
        if (!binding) throw error(409, "Key bound to another reservation");
        if (binding.status) {
          if (binding.buyer !== buyer)
            throw error(404, "Reservation not found");
          return { id, status: binding.status };
        }
        const r = await hold(id, buyer, "claim", req.cid);
        const { rows } = await c.query({
          name: "create-order-v1",
          text: createOrder,
          values: [
            id,
            buyer,
            req.cid,
            r.state === "CHECKOUT",
            (r.qty ?? 0) * 100,
          ],
        });
        if (!rows.length) throw error(409, "Reservation expired");
        return rows[0];
      }),
    );
  });
  app.get("/api/orders/:id", async (req, res) => {
    const {
      rows: [order],
    } = await pool.query({
      name: "get-buyer-order-v1",
      text: "SELECT id,status,created_at FROM orders WHERE id=$1 AND buyer=$2",
      values: [uuid(req.params.id), identity(req)],
    });
    if (!order) throw error(404, "Order not found");
    res.json(order);
  });
  app.post("/api/payments/webhook", async (req, res) => {
    const [, stamp, sig] =
      /^t=(\d+),v1=([a-f0-9]{64})$/i.exec(req.get("X-Signature")) || [];
    if (
      !stamp ||
      !req.raw ||
      Math.abs(Date.now() / 1000 - Number(stamp)) > 300 ||
      !same(
        sig.toLowerCase(),
        hmac(
          env.PAYMENT_SECRET,
          Buffer.concat([Buffer.from(stamp + "."), req.raw]),
        ),
      )
    )
      throw error(401, "Bad signature");
    const id = uuid(req.body.order_id),
      outcome = String(req.body.status).toLowerCase();
    if (!["succeeded", "success", "paid", "failed"].includes(outcome))
      throw error(400, "Unknown payment status");
    const paid = outcome !== "failed";
    const {
      rows: [o],
    } = await pool.query({
      name: "webhook-order-v1",
      text: "SELECT buyer, cid, status FROM orders WHERE id = $1",
      values: [id],
    });
    if (!o) throw error(404, "Unknown order");
    let status = o.status;
    if (status === "PAYMENT_PENDING") {
      // Release the database client before waiting on the inventory RPC.
      const r = await hold(id, o.buyer, paid ? "confirm" : "release", o.cid);
      const confirmed = r.state === "CONFIRMED";
      status = await finish(
        pool,
        id,
        confirmed,
        r.reason || (confirmed ? "paid" : "released"),
        paid,
      );
    } else if (paid && status === "FAILED") {
      status = await finish(pool, id, false, "released", true);
    }
    res.json({ received: true, status });
  });
  // A committed inventory decision survives losing the HTTP reply.
  consumeBatch(
    "orders",
    ["InventoryReleased", "InventoryConfirmed", "HoldCancelled"],
    async (c, events) => {
      const ids = events.map((e) => e.data.reservation_id || e.data.order_id);
      // Terminal orders never reopen. Skip their advisory locks and skip the
      // entire second query when the webhooks already settled this batch.
      // Missing orders may still be in an uncommitted checkout transaction.
      const locks = await c.query({
        name: "lock-unsettled-orders-v1",
        text: `SELECT pg_advisory_xact_lock(k) FROM (
          SELECT DISTINCT hashtextextended(i.id,3) AS k
          FROM unnest($1::text[]) AS i(id)
          LEFT JOIN orders o ON o.id = i.id::uuid
          WHERE o.id IS NULL OR o.status = 'PAYMENT_PENDING'
          ORDER BY k
        ) keys`,
        values: [ids],
      });
      if (!locks.rowCount) return;
      // Take a fresh snapshot after waiting for checkout creation.
      const { rows } = await c.query({
        name: "pending-orders-v1",
        text: "SELECT id FROM orders WHERE id=ANY($1::uuid[]) AND status='PAYMENT_PENDING'",
        values: [ids],
      });
      const pending = new Set(rows.map((r) => r.id));
      for (const [i, e] of events.entries()) {
        if (pending.delete(ids[i]))
          await finish(
            c,
            ids[i],
            e.type === "InventoryConfirmed",
            e.data.reason,
          );
      }
    },
  );
}
