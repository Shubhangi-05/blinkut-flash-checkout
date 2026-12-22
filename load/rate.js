import http from "k6/http";
import exec from "k6/execution";
import { Counter, Trend, Rate } from "k6/metrics";
import { sleep } from "k6";
const profile = __ENV.PROFILE || "writes";
const base = __ENV.BASE_URL || "http://gateway:8000";
const rate = Number(__ENV.RATE || 3100),
  seconds = Number(__ENV.SECONDS || 15);
const stock = Number(__ENV.STOCK || (profile === "hot" ? 500 : 50000));
const store = __ENV.STORE_ID;
const reads = profile === "catalog" ? 100 : profile === "mixed" ? 90 : 0;
const users = Number(__ENV.USERS || 400);
const total = rate * seconds;
const completed = new Counter("completed_calls"),
  ok = new Counter("successful_calls");
const reservations = new Counter("reserved_units"),
  limited = new Counter("throttled"),
  sold = new Counter("conflicts");
const failures = new Rate("unexpected"),
  durations = new Trend("api_latency", true);
const late = new Counter("completed_after_window");
const headers = { "Content-Type": "application/json" };
export const options = {
  scenarios: {
    spike: {
      executor: "constant-arrival-rate",
      timeUnit: "1s",
      rate,
      duration: seconds + "s",
      preAllocatedVUs: Number(__ENV.VUS || 160),
      maxVUs: Number(__ENV.MAX_VUS || 320),
      gracefulStop: "12s",
    },
  },
  thresholds: {
    unexpected: ["rate==0"],
    throttled: ["count==0"],
    completed_calls: ["count>=" + Math.floor(total * 0.999)],
    dropped_iterations: ["count==0"],
    api_latency: ["p(95)<500"],
    reserved_units:
      profile === "hot" ? ["count==" + stock] : ["count<=" + stock],
  },
};
export function setup() {
  if (!store || !["catalog", "mixed", "writes", "hot"].includes(profile))
    throw Error("Provide fresh STORE_ID and valid PROFILE");
  const sku = { store_id: store, product_id: "flash" };
  const r = http.post(
    base + "/api/eval/setup",
    JSON.stringify({ ...sku, stock, users }),
    { headers, timeout: "30s" },
  );
  if (r.status !== 200) throw Error("Setup failed " + r.status);
  if (reads)
    for (let i = 0; i < 40; i++) {
      const result = http.get(base + "/api/stores/" + store + "/products");
      if (result.body?.includes('"product_id":"flash"')) break;
      sleep(0.25);
    }
  return {
    tokens: r.json("users").map((user) => user.token),
    body: JSON.stringify({ ...sku, qty: 1 }),
  };
}
let init, body;
export default function (data) {
  if (!init) {
    init = data.tokens;
    body = data.body;
  }
  const i = exec.scenario.iterationInTest;
  const read = i % 100 < reads;
  const r = read
    ? http.get(base + "/api/stores/" + store + "/products", { timeout: "8s" })
    : http.post(base + "/api/cart/reserve", body, {
        headers: {
          ...headers,
          Authorization: "Bearer " + init[i % users],
          "Idempotency-Key": store + "-" + i,
        },
        timeout: "8s",
      });
  const good =
    r.status === 200 &&
    (read
      ? r.body.includes('"product_id":"flash"')
      : r.body.includes('"reservation_id"'));
  const empty = !read && r.status === 409 && r.body.includes("Sold out");
  completed.add(1);
  late.add(Date.now() - exec.scenario.startTime >= seconds * 1000 ? 1 : 0);
  durations.add(r.timings.duration);
  ok.add(good ? 1 : 0);
  reservations.add(!read && good ? 1 : 0);
  limited.add(r.status === 429 ? 1 : 0);
  sold.add(empty ? 1 : 0);
  failures.add(!good && !(empty && profile === "hot"));
}
export function handleSummary({ metrics }) {
  const count = (k) => metrics[k]?.values.count || 0;
  const within = count("completed_calls") - count("completed_after_window");
  const result = {
    profile,
    store,
    stock,
    rate,
    seconds,
    scheduled: total,
    completed: count("completed_calls"),
    within_window: within,
    completed_rps: within / seconds,
    dropped: count("dropped_iterations"),
    success: count("successful_calls"),
    reserved: count("reserved_units"),
    sold_out: count("conflicts"),
    shed: count("throttled"),
    unexpected_rate: metrics.unexpected?.values.rate,
    p95_ms: metrics.api_latency?.values["p(95)"],
    oversold: Math.max(0, count("reserved_units") - stock),
  };
  return { stdout: "RATE_RESULT " + JSON.stringify(result) + "\n" };
}
