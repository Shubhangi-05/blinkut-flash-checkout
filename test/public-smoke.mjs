// Run against the configured evaluation deployment. All writes use fresh stores.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
const base = new URL(process.argv[2] || "http://127.0.0.1:8000");
if (base.protocol !== "https:" && base.hostname !== "127.0.0.1")
  throw Error("Use HTTPS outside loopback");
const get = (path, options = {}) =>
  fetch(new URL(path, base), {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
async function json(path, options) {
  const r = await get(path, options);
  assert.equal(r.status, 200, path + " HTTP " + r.status);
  return r.json();
}
const post = (data, token, key) => ({
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    ...(token ? { Authorization: "Bearer " + token } : {}),
    ...(key ? { "Idempotency-Key": key } : {}),
  },
  body: JSON.stringify(data),
});
assert.equal((await json("/health")).status, "ok");
const home = await get("/");
assert.equal(home.status, 200);
assert.match(await home.text(), /shop\/shop.js/);
const spec = await json("/openapi.json");
for (const path of [
  "/api/eval/setup",
  "/api/cart/reserve",
  "/api/checkout",
  "/api/payments/webhook",
  "/api/orders/{id}",
])
  assert.ok(spec.paths[path], path);
for (const file of [
  "shop.js",
  "checkout.js",
  "shop.css",
  "festival.webp",
  "products.webp",
  "jakarta.woff2",
]) {
  const r = await get("/shop/" + file, { method: "HEAD" });
  assert.equal(r.status, 200, file);
  assert.doesNotMatch(
    r.headers.get("content-type") || "",
    /text\/plain|text\/html/,
  );
}
for (const n of [1, 250, 500]) {
  const items = (await json("/api/stores/festival-" + n + "/products"))
    .products;
  assert.equal(
    new Set(
      items
        .filter((x) => /^hot-([1-9]|1[0-9]|20)$/.test(x.product_id))
        .map((x) => x.product_id),
    ).size,
    20,
  );
  assert(items.every((x) => x.available >= 0));
}
console.log("PASS homepage, assets, OpenAPI and festival stores 1, 250, 500");
const store_id = "verify-" + randomUUID(),
  product_id = "flash";
const cart = { store_id, product_id, qty: 1 };
const { users } = await json(
  "/api/eval/setup",
  post({ store_id, product_id, stock: 12, users: 60 }),
);
const guest = await json("/api/storefront/session", post({}));
assert(guest.token && guest.ttl_seconds > 0);
const results = await Promise.all(
  users.map(async ({ token }, i) => {
    const r = await get("/api/cart/reserve", post(cart, token, "try-" + i));
    const data = await r.json();
    if (r.status === 200) assert(data.reservation_id);
    else if (r.status === 409) assert.equal(data.error, "Sold out");
    else
      assert(
        r.status === 429 && Number(r.headers.get("Retry-After")) > 0,
        "Unexpected reserve status " + r.status,
      );
    return { status: r.status, token, id: data.reservation_id, i };
  }),
);
const wins = results.filter((r) => r.status === 200);
assert.equal(wins.length, 12);
assert.equal(new Set(wins.map((r) => r.id)).size, 12);
const rejected = results.filter((r) => r.status === 429).length;
console.log(
  "PASS",
  store_id,
  "60 buyers, 12 unique holds,",
  48 - rejected,
  "sold out,",
  rejected,
  "shed, no excess holds",
);
const buyer = wins[0];
const again = await json(
  "/api/cart/reserve",
  post(cart, buyer.token, "try-" + buyer.i),
);
assert.equal(again.reservation_id, buyer.id);
const pay = () =>
  json(
    "/api/checkout",
    post({ reservation_id: buyer.id }, buyer.token, "one-payment"),
  );
const orders = await Promise.all([pay(), pay(), pay()]);
assert(orders.every((x) => x.id === buyer.id));
const path = "/api/orders/" + buyer.id;
const auth = (token) => ({ headers: { Authorization: "Bearer " + token } });
assert.equal((await get(path, auth(guest.token))).status, 404);
assert.equal(
  (
    await get(
      "/api/payments/webhook",
      post({ order_id: buyer.id, status: "succeeded" }),
    )
  ).status,
  401,
);
let state;
for (let i = 0; i < 45; i++) {
  state = (await json(path, auth(buyer.token))).status;
  if (state !== "PAYMENT_PENDING") break;
  await sleep(800);
}
assert(["CONFIRMED", "FAILED"].includes(state), "Did not settle");
const endpoint = "/api/stores/" + store_id + "/restock";
const expected = state === "CONFIRMED" ? 1 : 0;
let synced = false;
for (let i = 0; i < 25; i++) {
  const item = (await json(endpoint)).products.find(
    (x) => x.product_id === product_id,
  );
  if (
    item?.sold_last_hour === expected &&
    item.available === 1 - expected &&
    item.suggested_units === expected * 2
  ) {
    synced = true;
    break;
  }
  await sleep(400);
}
assert(synced, "Restock projection did not converge");
console.log(
  "PASS reservation retry, triplicate checkout, ownership, unsigned webhook rejection, settlement",
  state,
  "and sales projection",
);
