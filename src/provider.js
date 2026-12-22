import { pool, env, loop, hmac, log, observe } from "./common.js";
import { consume } from "./events.js";

async function deliver(row) {
  const body = JSON.stringify({ order_id: row.order_id, status: row.outcome });
  const t = Math.floor(Date.now() / 1000);
  const start = performance.now();
  try {
    const response = await fetch(env.CHECKOUT_URL + "/api/payments/webhook", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(5000),
      headers: {
        "Content-Type": "application/json",
        "X-Correlation-ID": row.cid,
        "X-Signature":
          "t=" + t + ",v1=" + hmac(env.PAYMENT_SECRET, t + "." + body),
      },
    });
    await response.text();
    if (!response.ok) throw Error("Callback HTTP " + response.status);
    await pool.query("UPDATE charges SET delivered=true WHERE order_id=$1", [
      row.order_id,
    ]);
    observe("callback", 200, (performance.now() - start) / 1000);
    log("payment_delivered", {
      order_id: row.order_id,
      correlation_id: row.cid,
      outcome: row.outcome,
    });
  } catch (e) {
    observe("callback", 503, (performance.now() - start) / 1000);
    log("loop_error", {
      message: e.message,
      order_id: row.order_id,
      correlation_id: row.cid,
    });
  }
}
export function provider() {
  consume("provider", ["PaymentRequested", "RefundRequested"], async (c, e) => {
    if (e.type === "RefundRequested") {
      await c.query(
        "INSERT INTO refunds(order_id) VALUES($1) ON CONFLICT DO NOTHING",
        [e.data.order_id],
      );
      return;
    }
    const outcome =
      Math.random() < Number(env.PAYMENT_FAILURE_RATE || 0.05)
        ? "failed"
        : "succeeded";
    await c.query(
      `INSERT INTO charges(order_id,outcome,cid,due) VALUES($1,$2,$3,now()+$4*interval '1 millisecond') ON CONFLICT DO NOTHING`,
      [
        e.data.order_id,
        outcome,
        e.correlation_id,
        Number(env.DELAY_MS || 2000),
      ],
    );
  });
  loop(
    "callbacks",
    async () => {
      const { rows } =
        await pool.query(`WITH batch AS (SELECT order_id FROM charges WHERE NOT delivered AND due<=now()
 ORDER BY due LIMIT 16 FOR UPDATE SKIP LOCKED)
 UPDATE charges SET due=now()+least(60,8+attempts*2)*interval '1 second',attempts=attempts+1
 FROM batch WHERE charges.order_id=batch.order_id RETURNING charges.*`);
      await Promise.all(rows.map(deliver));
      return rows.length === 16;
    },
    80,
  );
}
