import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";

// Deliberately use a fresh, private Compose project. No published ports or
// production secrets. Only this throwaway project's volumes are removed.
const name = "blinkut-drill-" + randomUUID();
const env = {
  ...process.env,
  EVAL_ENABLED: "true",
  POSTGRES_PASSWORD: randomUUID(),
  AUTH_SECRET: randomUUID(),
  PAYMENT_SECRET: randomUUID(),
  INTERNAL_TOKEN: randomUUID(),
};
const compose = (args, input) =>
  execFileSync(
    "docker",
    ["compose", "-p", name, "-f", "compose.yaml", ...args],
    {
      env,
      input,
      encoding: "utf8",
      timeout: 120000,
      stdio: ["pipe", "pipe", "inherit"],
    },
  ).trim();
const sql = (q) =>
  compose([
    "exec",
    "-T",
    "db",
    "psql",
    "-U",
    "blinkut",
    "-Atq",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    q,
  ]);
const inventory = (source) =>
  compose(
    ["exec", "-T", "inventory", "node", "--input-type=module", "-"],
    source,
  );
async function until(fn, desc) {
  for (let i = 0; i < 60; i++) {
    if (fn()) return;
    await pause(600);
  }
  throw Error("Timed out waiting for " + desc);
}
const model =
  "SELECT available FROM flash.products WHERE store_id='drill' AND product_id='test'";
const plan = JSON.parse(compose(["config", "--format", "json"]));
assert.equal(plan.name, name);
for (const key of ["pg", "streams"]) {
  assert.equal(plan.volumes[key].name, name + "_" + key);
  assert(!plan.volumes[key].external);
}
console.log("Isolated recovery project", name);
try {
  compose([
    "up",
    "-d",
    "--no-build",
    "inventory",
    "projector",
    "relay",
    "catalog",
  ]);
  await until(
    () =>
      inventory(
        'try{console.log((await fetch("http://inventory:8000/health")).status)}catch{}',
      ) === "200",
    "inventory",
  );
  compose(["kill", "projector"]);
  inventory(
    `const r=await fetch("http://inventory:8000/api/eval/setup",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({store_id:"drill",product_id:"test",users:1,stock:7})});if(r.status!==200)throw Error("Seed failed")`,
  );
  assert.equal(sql(model), "");
  assert.equal(
    sql("SELECT count(*) FROM flash.outbox WHERE body->>'type'='StockSeeded'"),
    "1",
  );
  compose(["start", "projector"]);
  await until(() => sql(model) === "7", "projection after restart");
  console.log(
    "PASS seed committed while projector stopped, recovered after restart",
  );
  const eventId = randomUUID();
  const id = inventory(`
 import {redis} from "./src/common.js";
 import {stream} from "./src/events.js";
 await redis.connect();
 const payload=JSON.stringify({type:"StockSeeded",event_id:"${eventId}",data:{store_id:"drill",product_id:"test",available:7,version:"invalid"}});
 console.log(await redis.xAdd(stream,"*",{payload,type:"StockSeeded"}));
 redis.destroy();`);
  assert.match(id, /^[0-9]+-[0-9]+$/);
  const target = "consumer='catalog' AND stream_id='" + id + "'";
  await until(
    () =>
      sql("SELECT count(*) FROM flash.dead_letters WHERE " + target) === "1",
    "dead-letter routing",
  );
  assert.equal(sql(model), "7");
  // Use an exact copy of the good event with a new ID. Its existing stock
  // version must not overwrite a newer balance or create a duplicate product.
  sql(
    "UPDATE flash.dead_letters SET payload=(SELECT (body || jsonb_build_object('event_id','" +
      eventId +
      "'))::text FROM flash.outbox LIMIT 1) WHERE " +
      target,
  );
  compose([
    "exec",
    "-T",
    "relay",
    "node",
    "src/replay.js",
    "dlq",
    "catalog",
    id,
  ]);
  await until(
    () =>
      sql(
        "SELECT count(*) FROM flash.inbox WHERE consumer='catalog' AND event_id='" +
          eventId +
          "'",
      ) === "1",
    "DLQ replay",
  );
  assert.equal(
    sql("SELECT count(*) FROM flash.dead_letters WHERE " + target),
    "0",
  );
  assert.equal(sql(model), "7");
  console.log("PASS malformed event quarantined, repaired and replayed");
  compose(["exec", "-T", "projector", "node", "src/replay.js", "catalog"]);
  assert.equal(sql(model), "7");
  console.log("PASS catalog rebuilt from retained events");
} finally {
  compose(["down", "-v", "--timeout", "5"]);
}
