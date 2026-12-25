import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
const profile = process.argv[2] || "writes";
const env = process.env;
const store = "rate-" + randomUUID();
const stock = Number(env.STOCK || (profile === "hot" ? 500 : 50000));
const goal = Number(env.GOAL || 3000);
const value = (k, v) => ["-e", k + "=" + v];
function compose(args) {
  const child = spawnSync("docker", ["compose", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (child.error) throw child.error;
  console.log(child.stdout.trim());
  if (child.stderr) console.error(child.stderr.slice(-1200));
  return child;
}
const settings = Object.entries({
  STORE_ID: store,
  PROFILE: profile,
  STOCK: stock,
  RATE: env.RATE || 3100,
  SECONDS: env.DURATION_SECONDS || 15,
  VUS: env.VUS || 251,
  SCHEDULER: env.SCHEDULER || "paced",
  MAX_VUS: env.MAX_VUS || 480,
  USERS: env.USERS || 400,
}).flatMap(([k, v]) => value(k, v));
const run = compose([
  "run",
  "--rm",
  "-T",
  ...settings,
  "k6",
  "run",
  "--quiet",
  "/scripts/rate.js",
]);
const line = run.stdout.split("\n").find((x) => x.startsWith("RATE_RESULT "));
if (!line) throw Error("No k6 report for " + store);
const result = JSON.parse(line.slice(12));
let audit;
if (profile !== "catalog") {
  if (profile === "journey") {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      const settled = compose([
        "exec",
        "-T",
        "db",
        "psql",
        "-U",
        "blinkut",
        "-Atc",
        "SELECT count(*) FROM flash.orders o JOIN flash.holds h ON o.id=h.id WHERE h.store_id='" +
          store +
          "' AND o.status <> 'PAYMENT_PENDING'",
      ]);
      if (settled.status !== 0) throw Error("Could not verify settlement");
      if (Number(settled.stdout.trim()) >= result.checkouts) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  audit = compose([
    "exec",
    "-T",
    ...value("EXPECTED_ACCEPTED", result.reserved),
    "gateway",
    "node",
    "test/audit.js",
    store,
    String(stock),
  ]);
  if (audit.status !== 0) throw Error("PostgreSQL audit failed for " + store);
  if (profile === "journey") {
    const detail = JSON.parse(audit.stdout);
    if (
      !result.checkouts ||
      detail.orders !== result.reserved ||
      detail.orders !== result.checkouts ||
      detail.expired_orders > 0 ||
      detail.failed_orders !== detail.declined_orders ||
      !detail.confirmed_orders
    )
      throw Error("Incomplete checkout settlement");
  }
}
const pass =
  run.status === 0 &&
  result.completed_rps >= goal &&
  result.dropped === 0 &&
  result.shed === 0 &&
  result.unexpected_rate === 0 &&
  result.oversold === 0;
console.log(JSON.stringify({ goal, profile, pass, store }));
if (!pass) process.exitCode = 1;
