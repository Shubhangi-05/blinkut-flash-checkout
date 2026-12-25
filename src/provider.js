import { pool, env, loop, hmac, log, observe } from "./common.js";
import { consumeBatch } from "./events.js";
import { postJson } from "./rpc.js";

async function deliver(row) {
  const body = JSON.stringify({ order_id: row.order_id, status: row.outcome });
  const t = Math.floor(Date.now() / 1000);
  const start = performance.now();
  try {
    const response = await postJson(
      env.CHECKOUT_URL + "/api/payments/webhook",
      body,
      {
        "X-Correlation-ID": row.cid,
        "X-Signature":
          "t=" + t + ",v1=" + hmac(env.PAYMENT_SECRET, t + "." + body),
      },
      5000,
    );
    if (response.status !== 200)
      throw Error("Callback HTTP " + response.status);
    observe("callback", 200, (performance.now() - start) / 1000);
    log("payment_delivered", {
      order_id: row.order_id,
      correlation_id: row.cid,
      outcome: row.outcome,
    });
    return row.order_id;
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
  consumeBatch(
    "provider",
    ["PaymentRequested", "RefundRequested"],
    async (c, events) => {
      await c.query(
        `WITH items AS (
         SELECT (e->'data'->>'order_id')::uuid AS id, e->>'correlation_id' AS cid,
                e->>'type' AS kind FROM jsonb_array_elements($1) e
       ), returned AS (
         INSERT INTO refunds(order_id) SELECT id FROM items WHERE kind='RefundRequested'
         ON CONFLICT DO NOTHING
       )
       INSERT INTO charges(order_id,outcome,cid,due)
       SELECT id, CASE WHEN random() < $2 THEN 'failed' ELSE 'succeeded' END,
         cid, now()+$3*interval '1 millisecond'
       FROM items WHERE kind='PaymentRequested' ON CONFLICT DO NOTHING`,
        [
          JSON.stringify(events),
          Number(env.PAYMENT_FAILURE_RATE || 0.05),
          Number(env.DELAY_MS || 2000),
        ],
      );
    },
  );
  loop(
    "callbacks",
    async () => {
      const { rows } =
        await pool.query(`WITH batch AS (SELECT order_id FROM charges WHERE NOT delivered AND due<=now()
 ORDER BY due LIMIT 16 FOR UPDATE SKIP LOCKED)
 UPDATE charges SET due=now()+least(60,8+attempts*2)*interval '1 second',attempts=attempts+1
 FROM batch WHERE charges.order_id=batch.order_id RETURNING charges.*`);
      const sent = (await Promise.all(rows.map(deliver))).filter(Boolean);
      if (sent.length)
        await pool.query(
          "UPDATE charges SET delivered=true WHERE order_id=ANY($1::uuid[])",
          [sent],
        );
      return rows.length === 16;
    },
    80,
  );
}
