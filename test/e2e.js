import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHmac } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
const base = process.env.BASE_URL || "http://gateway:8000";
const store_id = "e2e-" + randomUUID(),
  product_id = "flash";
async function api(path, body, token, headers = {}) {
  const r = await fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  return {
    code: r.status,
    data: await r.json(),
    retry: r.headers.get("retry-after"),
  };
}
async function seed(stock, users = 2) {
  const r = await api("/api/eval/setup", {
    store_id,
    product_id,
    stock,
    users,
  });
  assert.equal(r.code, 200, JSON.stringify(r.data));
  return r.data.users.map((u) => u.token);
}
const reserve = (t, k = randomUUID()) =>
  api("/api/cart/reserve", { store_id, product_id, qty: 1 }, t, {
    "Idempotency-Key": k,
  });
const buy = (t, id, k = "checkout") =>
  api("/api/checkout", { reservation_id: id }, t, { "Idempotency-Key": k });
const order = (t, id) => api("/api/orders/" + id, null, t);
const products = () => api("/api/stores/" + store_id + "/products");
function hook(order_id, status, age = 0) {
  const data = { order_id, status },
    t = Math.floor(Date.now() / 1000) - age;
  const sig = createHmac("sha256", process.env.PAYMENT_SECRET)
    .update(t + "." + JSON.stringify(data))
    .digest("hex");
  return api("/api/payments/webhook", data, null, {
    "X-Signature": "t=" + t + ",v1=" + sig,
  });
}
async function eventually(fn) {
  for (let n = 0; n < 100; n++) {
    if (await fn()) return;
    await wait(200);
  }
  assert.fail("Timed out waiting for " + fn);
}
test("native and Express gateway routes share auth, tracing and reservation keys", async () => {
  const [t] = await seed(1);
  const cid = randomUUID(),
    k = randomUUID();
  const cart = JSON.stringify({ store_id, product_id, qty: 1 });
  async function send(body, code, type = "application/json", token = t) {
    const r = await fetch(base + "/api/cart/reserve", {
      method: "POST",
      headers: {
        "Content-Type": type,
        "X-Correlation-ID": cid,
        "Idempotency-Key": k,
        ...(token ? { Authorization: "Bearer " + token } : {}),
      },
      body,
    });
    assert.equal(r.status, code);
    assert.equal(r.headers.get("x-correlation-id"), cid);
    return r.json();
  }
  await send("{", 400);
  await send("null", 400);
  await send(" ".repeat(4097), 413);
  await send(cart, 401, "application/json", null);
  await send(cart, 401, "application/json", "invalid");
  const first = await send(cart, 200);
  assert.ok(first.reservation_id);
  const replay = await send(cart, 200, "application/json; charset=utf-8");
  assert.equal(first.reservation_id, replay.reservation_id);
  for (const query of ["", "?fresh=1"]) {
    const url = base + "/api/stores/" + store_id + "/products" + query;
    const r = await fetch(url, { headers: { "X-Correlation-ID": cid } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-correlation-id"), cid);
    await r.json();
  }
});
test("storefront serves only public assets and guest sessions preserve inventory", async () => {
  const root = await fetch(base + "/");
  assert.equal(root.status, 200);
  assert.match(
    root.headers.get("content-security-policy"),
    /default-src 'self'/,
  );
  assert.match(await root.text(), /shop\/shop.js/);
  for (const path of [
    "/shop/shop.css",
    "/shop/shop.js",
    "/shop/checkout.js",
    "/shop/products.webp",
    "/shop/festival.webp",
  ]) {
    const r = await fetch(base + path, { method: "HEAD" });
    assert.equal(r.status, 200, path);
  }
  for (const path of [
    "/.env",
    "/shop/.env",
    "/server.js",
    "/snapshot",
    "/diagnose",
  ]) {
    assert.equal((await fetch(base + path)).status, 404, path);
  }
  await seed(1);
  async function visitor() {
    const r = await api("/api/storefront/session", {});
    assert.equal(r.code, 200);
    assert.ok(r.data.ttl_seconds > 0);
    return r.data.token;
  }
  const a = await visitor();
  const item = await reserve(a, "guest");
  assert.equal(item.code, 200);
  const b = await visitor();
  assert.notEqual(a, b);
  assert.equal((await reserve(b)).code, 409);
  assert.equal((await buy(b, item.data.reservation_id)).code, 404);
  assert.equal(
    (await reserve(a, "guest")).data.reservation_id,
    item.data.reservation_id,
  );
});
test("hot SKU oversubscription and ownership", async () => {
  const tokens = await seed(10, 80);
  const results = await Promise.all(tokens.map((t) => reserve(t)));
  assert.equal(
    results.filter((x) => x.code === 200).length,
    10,
    JSON.stringify(results.map((x) => x.code)),
  );
  assert.ok(
    results.every(
      (x) => [200, 409].includes(x.code) || (x.code === 429 && x.retry),
    ),
  );
  await eventually(
    async () => (await products()).data.products[0]?.available === 0,
  );
});
test("concurrent retries, signed callbacks, decline compensation and projection", async () => {
  const [a, b] = await seed(2);
  const first = await reserve(a, "one"),
    id = first.data.reservation_id;
  assert.ok(id);
  assert.equal((await reserve(a, "one")).data.reservation_id, id);
  assert.equal((await buy(b, id)).code, 404);
  const results = await Promise.all(
    Array.from({ length: 8 }, () => buy(a, id)),
  );
  assert.ok(results.every((r) => r.code === 200 && r.data.id === id));
  assert.equal((await order(b, id)).code, 404);
  assert.equal((await hook(id, "succeeded", 600)).code, 401);
  assert.equal((await hook(id, "unknown")).code, 400);
  const paid = await Promise.all([
    hook(id, "succeeded"),
    hook(id, "succeeded"),
  ]);
  assert.ok(paid.every((x) => x.data.status === "CONFIRMED"));
  assert.equal((await hook(id, "failed")).data.status, "CONFIRMED");
  const other = (await reserve(a)).data.reservation_id;
  assert.equal((await buy(a, other)).code, 409);
  assert.equal((await buy(a, other, "new")).code, 200);
  assert.equal((await hook(other, "failed")).data.status, "FAILED");
  assert.equal((await hook(other, "succeeded")).data.status, "FAILED");
  await eventually(
    async () => (await products()).data.products[0]?.available === 1,
  );
  await eventually(
    async () =>
      (await api("/api/stores/" + store_id + "/restock")).data.products[0]
        ?.sold_last_hour === 1,
  );
});
test("automatic payment settles and a mock notification arrives", async () => {
  const [a] = await seed(1);
  const id = (await reserve(a)).data.reservation_id;
  assert.equal((await buy(a, id)).code, 200);
  await eventually(async () =>
    ["CONFIRMED", "FAILED"].includes((await order(a, id)).data.status),
  );
  assert.equal((await reserve(null)).code, 401);
  if (process.env.DATABASE_URL) {
    const { pool } = await import("../src/common.js");
    try {
      await eventually(
        async () =>
          (
            await pool.query("SELECT 1 FROM notifications WHERE order_id=$1", [
              id,
            ])
          ).rowCount === 1,
      );
    } finally {
      await pool.end();
    }
  }
});
test(
  "expired holds cannot consume fresh stock",
  { skip: !process.env.DATABASE_URL },
  async () => {
    const { default: pg } = await import("pg");
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    try {
      const [a] = await seed(2);
      const ids = await Promise.all([reserve(a), reserve(a)]);
      const [id, abandoned] = ids.map((x) => x.data.reservation_id);
      await buy(a, id);
      await db.query(
        "UPDATE flash.holds SET expires=now()-interval '1 second' WHERE id=ANY($1::uuid[])",
        [[id, abandoned]],
      );
      await eventually(
        async () => (await order(a, id)).data.status === "FAILED",
      );
      assert.equal((await hook(id, "succeeded")).data.status, "FAILED");
      await eventually(
        async () => (await products()).data.products[0]?.available === 2,
      );
      await eventually(
        async () =>
          (
            await db.query("SELECT 1 FROM flash.refunds WHERE order_id=$1", [
              id,
            ])
          ).rowCount === 1,
      );
    } finally {
      await db.end();
    }
  },
);
