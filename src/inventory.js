import { randomUUID } from "node:crypto";
import {
  app,
  env,
  redis,
  identity,
  tx,
  error,
  emit,
  identifier,
  uuid,
  key,
  hmac,
  same,
  pool,
  loop,
} from "./common.js";
const ttl = Number(env.TTL_SECONDS || 300),
  timeout = Number(env.PAYMENT_TIMEOUT || 60);
const product = (s, p) => JSON.stringify([s, p]);
async function snapshot(c, type, stock, cid, extra = {}) {
  const { store_id, product_id, on_hand, reserved, version } = stock;
  await emit(
    c,
    type,
    product(store_id, product_id),
    {
      store_id,
      product_id,
      available: on_hand - reserved,
      version: Number(version),
      ...extra,
    },
    cid,
  );
}
function validQty(q, min = 1, max = 50) {
  return Number.isInteger(q) && q >= min && q <= max;
}
function pair(req) {
  return [identifier(req.body?.store_id), identifier(req.body?.product_id)];
}

// Tickets keep their position across 429 retries. Abandoned tickets and leases expire independently.
const gate = `
local t=redis.call('TIME')
local now=t[1]*1000+math.floor(t[2]/1000)
local n=redis.call('INCR',KEYS[1])
if n==1 then redis.call('PEXPIRE',KEYS[1],1000) end
if n>20 then return -1 end
redis.call('ZREMRANGEBYSCORE',KEYS[2],'-inf',now-5000)
redis.call('ZREMRANGEBYSCORE',KEYS[3],'-inf',now-8000)
if redis.call('ZCARD',KEYS[2])>=1000 and not redis.call('ZSCORE',KEYS[2],ARGV[1]) then return -2 end
redis.call('ZADD',KEYS[2],'NX',now,ARGV[1])
redis.call('EXPIRE',KEYS[2],6)
local rank=redis.call('ZRANK',KEYS[2],ARGV[1])
if rank+redis.call('ZCARD',KEYS[3]) >= tonumber(ARGV[3]) then return rank+1 end
redis.call('ZREM',KEYS[2],ARGV[1])
redis.call('ZADD',KEYS[3],now,ARGV[2])
redis.call('EXPIRE',KEYS[3],9)
return 0`;

export function inventory() {
  app.post("/api/eval/setup", async (req, res) => {
    if (env.EVAL_ENABLED !== "true") throw error(404, "Disabled");
    const [s, p] = pair(req),
      { users, stock } = req.body;
    if (!validQty(stock, 0, 100000000) || !validQty(users, 1, 50000))
      throw error(400, "Invalid seed");
    await tx(async (c) => {
      const {
        rows: [row],
      } = await c.query(
        `INSERT INTO stock(store_id,product_id,on_hand) VALUES($1,$2,$3)
 ON CONFLICT(store_id,product_id) DO UPDATE SET on_hand=$3,reserved=0,version=stock.version+1 RETURNING *`,
        [s, p, stock],
      );
      const old = await c.query(
        "UPDATE holds SET state='RELEASED' WHERE store_id=$1 AND product_id=$2 AND state IN ('CHECKOUT','ACTIVE') RETURNING id,cid",
        [s, p],
      );
      for (const r of old.rows)
        await emit(
          c,
          "HoldCancelled",
          r.id,
          { order_id: r.id, reason: "reseed" },
          r.cid,
        );
      await snapshot(c, "StockSeeded", row, req.cid);
    });
    // A reset starts a fresh sale. Discard waiting tickets from the old one.
    await redis.del("queue:" + product(s, p)).catch(() => {});
    const exp = Math.floor(Date.now() / 1000) + 86400;
    res.json({
      users: Array.from({ length: users }, () => {
        const id = randomUUID(),
          base = id + "." + exp;
        return { id, token: base + "." + hmac(env.AUTH_SECRET, base) };
      }),
    });
  });
  app.post("/api/cart/reserve", async (req, res) => {
    const buyer = identity(req),
      [s, p] = pair(req),
      qty = req.body.qty,
      requestKey = key(req, false);
    if (!validQty(qty)) throw error(400, "Invalid quantity");
    const id = randomUUID(),
      suffix = product(s, p),
      leases = "active:" + suffix;
    const position = await redis
      .eval(gate, {
        keys: ["rate:" + buyer, "queue:" + suffix, leases],
        arguments: [buyer, id, env.SLOTS || "16"],
      })
      .catch(() => -3);
    if (position !== 0) {
      if (position > 0) res.set("X-Queue-Position", String(position));
      throw error(429, position === -1 ? "Rate limited" : "Waiting room");
    }
    try {
      const reservation_id = await tx(async (c) => {
        if (requestKey) {
          await c.query(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,2))",
            [buyer + requestKey],
          );
          const {
            rows: [prior],
          } = await c.query(
            "SELECT * FROM holds WHERE buyer=$1 AND request_key=$2",
            [buyer, requestKey],
          );
          if (prior) {
            if (
              prior.store_id !== s ||
              prior.product_id !== p ||
              prior.qty !== qty
            )
              throw error(409, "Key reused with different cart");
            return prior.id;
          }
        }
        const {
          rows: [stock],
        } = await c.query(
          `UPDATE stock SET reserved=reserved+$3,version=version+1
 WHERE store_id=$1 AND product_id=$2 AND on_hand-reserved >= $3 RETURNING *`,
          [s, p, qty],
        );
        if (!stock) throw error(409, "Sold out");
        await c.query(
          `INSERT INTO holds(id,buyer,store_id,product_id,qty,state,expires,cid,request_key)
 VALUES($1,$2,$3,$4,$5,'ACTIVE',clock_timestamp()+$6*interval '1 second',$7,$8)`,
          [id, buyer, s, p, qty, ttl, req.cid, requestKey],
        );
        await snapshot(c, "InventoryReserved", stock, req.cid, {
          reservation_id: id,
          qty,
        });
        return id;
      });
      res.json({ reservation_id });
    } finally {
      redis.zRem(leases, id).catch(() => {});
    }
  });
  app.post("/internal/hold", async (req, res) => {
    if (!same(req.get("X-Internal-Token"), env.INTERNAL_TOKEN))
      throw error(401, "Unauthorized");
    const { id, action, buyer } = req.body;
    if (!["claim", "confirm", "release"].includes(action))
      throw error(400, "Invalid action");
    res.json(await transition(uuid(id), action, req.cid, uuid(buyer)));
  });
}

// Lock stock before holds in every writer, including the setup hook.
async function transition(id, action, cid, buyer) {
  return tx(async (c) => {
    const {
      rows: [ref],
    } = await c.query(
      "SELECT store_id,product_id,buyer FROM holds WHERE id=$1",
      [id],
    );
    if (!ref || (buyer && ref.buyer !== buyer))
      throw error(404, "Reservation not found");
    const params = [ref.store_id, ref.product_id];
    await c.query(
      "SELECT version FROM stock WHERE store_id=$1 AND product_id=$2 FOR UPDATE",
      params,
    );
    const {
      rows: [r],
    } = await c.query(
      "SELECT *,expires<=clock_timestamp() AS expired FROM holds WHERE id=$1 FOR UPDATE",
      [id],
    );
    if (["CONFIRMED", "RELEASED"].includes(r.state))
      return { state: r.state, qty: r.qty };
    if (!r.expired) {
      if (action === "expire") return;
      if (action === "claim") {
        if (r.state === "ACTIVE")
          await c.query(
            `UPDATE holds SET state='CHECKOUT',cid=$2,expires=least(expires,clock_timestamp()+$3*interval '1 second') WHERE id=$1`,
            [id, cid, timeout],
          );
        return { state: "CHECKOUT", qty: r.qty };
      }
      if (r.state !== "CHECKOUT") throw error(409, "Hold not claimed");
    }
    const sold = !r.expired && action === "confirm",
      state = sold ? "CONFIRMED" : "RELEASED";
    const {
      rows: [stock],
    } = await c.query(
      `UPDATE stock SET reserved=reserved-$3,on_hand=on_hand-$4,version=version+1
 WHERE store_id=$1 AND product_id=$2 RETURNING *`,
      [...params, r.qty, sold ? r.qty : 0],
    );
    await c.query("UPDATE holds SET state=$2 WHERE id=$1", [id, state]);
    const reason = sold ? "paid" : r.expired ? "expired" : "declined";
    await snapshot(
      c,
      sold ? "InventoryConfirmed" : "InventoryReleased",
      stock,
      r.cid,
      { reservation_id: id, qty: r.qty, reason },
    );
    return { state, reason };
  });
}
export function expiry() {
  return loop(
    "expire",
    async () => {
      const { rows } = await pool.query(
        "SELECT id FROM holds WHERE state IN ('ACTIVE','CHECKOUT') AND expires<=now() ORDER BY expires LIMIT 100",
      );
      for (let i = 0; i < rows.length; i += 8)
        await Promise.all(
          rows.slice(i, i + 8).map((r) => transition(r.id, "expire")),
        );
      return rows.length === 100;
    },
    200,
  );
}
