import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
const compose = (...args) =>
  execFileSync("docker", ["compose", ...args], { stdio: "inherit" });
const base = process.env.BASE_URL || "http://127.0.0.1:8000";
const store_id = "chaos-" + randomUUID(),
  product_id = "test";
const read = async () =>
  (await (await fetch(base + "/api/stores/" + store_id + "/products")).json())
    .products[0]?.available;
compose("kill", "projector");
try {
  const seed = await fetch(base + "/api/eval/setup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ store_id, product_id, users: 1, stock: 7 }),
  });
  assert.equal(seed.status, 200);
  assert.equal(await read(), undefined);
} finally {
  compose("start", "projector");
}
for (let i = 0; i < 60 && (await read()) !== 7; i++) await wait(500);
assert.equal(await read(), 7);
console.log("Recovered queued seed after projector kill", store_id);
