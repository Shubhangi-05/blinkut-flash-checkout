import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

test("nearest available store, idempotent retry, then fallback", async () => {
  const base = process.env.BASE_URL || "http://gateway:8000";
  const product_id = randomUUID();
  async function post(path, body, headers = {}) {
    const r = await fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const data = await r.json();
    assert.equal(r.status, 200, JSON.stringify(data));
    return data;
  }
  const near = "a-" + product_id,
    far = "b-" + product_id;
  const seed = (store_id, lat) =>
    post("/api/eval/setup", {
      store_id,
      product_id,
      stock: 1,
      users: 1,
      lat,
      lon: 77,
    });
  const { users } = await seed(near, 28.5);
  await seed(far, 28.6);
  const buy = (k) =>
    post(
      "/api/cart/reserve-nearest",
      { product_id, qty: 1, lat: 28.501, lon: 77 },
      { Authorization: "Bearer " + users[0].token, "Idempotency-Key": k },
    );
  const first = await buy("one");
  assert.equal(first.store_id, near);
  assert.deepEqual(await buy("one"), first);
  assert.equal((await buy("two")).store_id, far);
});
