import {
  app,
  env,
  error,
  emit,
  tx,
  pool,
  identity,
  key,
  uuid,
  hmac,
  same,
  log,
} from "./common.js";
import { consume } from "./events.js";

async function hold(id, buyer, action, cid) {
  const response = await fetch(env.INVENTORY_URL + "/internal/hold", {
    method: "POST",
    signal: AbortSignal.timeout(3500),
    headers: {
      "Content-Type": "application/json",
      "X-Correlation-ID": cid,
      "X-Internal-Token": env.INTERNAL_TOKEN,
    },
    body: JSON.stringify({ id, buyer, action }),
  });
  const data = await response.json();
  if (!response.ok) throw error(response.status, data.error);
  return data;
}
async function finish(c, o, confirmed, reason) {
  if (o.status !== "PAYMENT_PENDING") return o.status;
  const status = confirmed ? "CONFIRMED" : "FAILED";
  await c.query("UPDATE orders SET status=$2,reason=$3 WHERE id=$1", [
    o.id,
    status,
    reason,
  ]);
  await emit(
    c,
    confirmed ? "OrderConfirmed" : "OrderFailed",
    o.id,
    { order_id: o.id, buyer: o.buyer, reason },
    o.cid,
  );
  return status;
}
async function get(c, id) {
  return (await c.query("SELECT * FROM orders WHERE id=$1 FOR UPDATE", [id]))
    .rows[0];
}

export function checkout() {
  app.post("/api/checkout", async (req, res) => {
    const buyer = identity(req),
      k = key(req),
      id = uuid(req.body?.reservation_id);
    res.json(
      await tx(async (c) => {
        // One checkout per reservation. Key binding and order creation commit together.
        await c.query(
          "INSERT INTO checkout_keys VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
          [buyer, k, id],
        );
        const {
          rows: [binding],
        } = await c.query(
          "SELECT order_id FROM checkout_keys WHERE buyer=$1 AND key=$2",
          [buyer, k],
        );
        if (binding.order_id !== id)
          throw error(409, "Key bound to another reservation");
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,3))", [
          id,
        ]);
        const prior = await get(c, id);
        if (prior) {
          if (prior.buyer !== buyer) throw error(404, "Reservation not found");
          return { id, status: prior.status };
        }
        const r = await hold(id, buyer, "claim", req.cid);
        if (r.state !== "CHECKOUT") throw error(409, "Reservation expired");
        await c.query("INSERT INTO orders(id,buyer,cid) VALUES($1,$2,$3)", [
          id,
          buyer,
          req.cid,
        ]);
        await emit(
          c,
          "PaymentRequested",
          id,
          { order_id: id, amount: r.qty * 100 },
          req.cid,
        );
        return { id, status: "PAYMENT_PENDING" };
      }),
    );
  });
  app.get("/api/orders/:id", async (req, res) => {
    const {
      rows: [order],
    } = await pool.query(
      "SELECT id,status,created_at FROM orders WHERE id=$1 AND buyer=$2",
      [uuid(req.params.id), identity(req)],
    );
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
    const status = await tx(async (c) => {
      const o = await get(c, id);
      if (!o) throw error(404, "Unknown order");
      let result = o.status;
      if (result === "PAYMENT_PENDING") {
        const r = await hold(id, o.buyer, paid ? "confirm" : "release", o.cid);
        result = await finish(
          c,
          o,
          r.state === "CONFIRMED",
          r.reason || (r.state === "CONFIRMED" ? "paid" : "released"),
        );
      }
      if (paid && result === "FAILED") {
        const inserted = await c.query(
          "INSERT INTO refund_requests VALUES($1) ON CONFLICT DO NOTHING",
          [id],
        );
        if (inserted.rowCount)
          await emit(c, "RefundRequested", id, { order_id: id }, o.cid);
      }
      return result;
    });
    res.json({ received: true, status });
  });
  // A committed inventory decision survives losing the HTTP reply.
  consume(
    "orders",
    ["InventoryReleased", "InventoryConfirmed", "HoldCancelled"],
    async (c, e) => {
      const id = e.data.reservation_id || e.data.order_id;
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,3))", [
        id,
      ]);
      const o = await get(c, id);
      if (o) await finish(c, o, e.type === "InventoryConfirmed", e.data.reason);
    },
  );
}
