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
const journey = profile === "journey";
const reads =
  profile === "catalog" ? 100 : profile === "mixed" || journey ? 90 : 0;
const orders = new Counter("started_orders");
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
const vus = Number(__ENV.VUS || 251);
const arrival = __ENV.SCHEDULER === "arrival";
const scheduleLatency = new Trend("schedule_latency", true);
const warmMillis = 8000;
export const options = {
  scenarios: arrival
    ? {
        warm: {
          executor: "per-vu-iterations",
          exec: "warm",
          vus,
          iterations: 1,
          maxDuration: "9s",
          gracefulStop: "0s",
        },
        spike: {
          startTime: "10s",
          executor: "constant-arrival-rate",
          // In journey, nine reads and one reserve + checkout make eleven HTTP calls.
          timeUnit: journey ? "11s" : "1s",
          rate: journey ? rate * 10 : rate,
          duration: seconds + "s",
          preAllocatedVUs: vus,
          maxVUs: Number(__ENV.MAX_VUS || 480),
          gracefulStop: "20s",
        },
      }
    : {
        scheduled: {
          executor: "per-vu-iterations",
          vus,
          iterations: 1,
          maxDuration: seconds + 30 + "s",
          gracefulStop: "5s",
        },
      },
  thresholds: {
    unexpected: ["rate==0"],
    throttled: ["count==0"],
    completed_calls: ["count>=" + Math.floor(total * 0.999)],
    ...(arrival
      ? { dropped_iterations: ["count==0"] }
      : { schedule_latency: ["p(95)<500"] }),
    api_latency: ["p(95)<500"],
    reserved_units:
      profile === "hot" ? ["count==" + stock] : ["count<=" + stock],
  },
};
export function setup() {
  if (
    !store ||
    !["catalog", "mixed", "writes", "hot", "journey"].includes(profile)
  )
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
  const warmSku = { store_id: store + "-warm", product_id: "flash" };
  const seeded = http.post(
    base + "/api/eval/setup",
    JSON.stringify({ ...warmSku, stock: vus * 3, users: 1 }),
    { headers },
  );
  if (seeded.status !== 200) throw Error("Warm-up seed failed");
  return {
    warm: JSON.stringify({ ...warmSku, qty: 1 }),
    tokens: r.json("users").map((user) => user.token),
    body: JSON.stringify({ ...sku, qty: 1 }),
  };
}
let init, body;
export function warm(data) {
  init = data.tokens;
  body = data.body;
  sleep(arrival ? (__VU % 400) / 100 : 4 + (__VU % 251) / 100);
  for (let n = 0; n < 2; n++) {
    const r = http.post(base + "/api/cart/reserve", data.warm, {
      headers: {
        ...headers,
        Authorization: "Bearer " + init[__VU % users],
        "Idempotency-Key": "warm-" + __VU + "-" + n,
      },
      timeout: "3s",
    });
    if (r.status !== 200) break;
  }
}
export default function (data) {
  if (!arrival) {
    warm(data);
    const start = exec.scenario.startTime + warmMillis;
    // Each VU takes every Nth job on one absolute timeline. Never reset the
    // clock when a request is slow. Report all missed slots and late responses.
    for (let i = __VU - 1; ; i += vus) {
      const slot = journey ? i + Math.floor(i / 10) : i;
      if (slot >= total) break;
      const due = start + (slot * 1000) / rate;
      const wait = due - Date.now();
      if (wait > 0) sleep(wait / 1000);
      request(data, i, start, due);
    }
    return;
  }
  request(data, exec.scenario.iterationInTest, exec.scenario.startTime);
}
function request(data, i, start, due) {
  if (!init) {
    init = data.tokens;
    body = data.body;
  }
  const read = (i % 10) * 10 < reads;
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
  late.add(Date.now() - start >= seconds * 1000 ? 1 : 0);
  if (due) scheduleLatency.add(Math.max(0, Date.now() - due));
  durations.add(r.timings.duration);
  ok.add(good ? 1 : 0);
  reservations.add(!read && good ? 1 : 0);
  limited.add(r.status === 429 ? 1 : 0);
  sold.add(empty ? 1 : 0);
  failures.add(!good && !(empty && profile === "hot"));
  if (journey && !read && good) {
    const id = r.json("reservation_id");
    const checkout = http.post(
      base + "/api/checkout",
      JSON.stringify({ reservation_id: id }),
      {
        headers: {
          ...headers,
          Authorization: "Bearer " + init[i % users],
          "Idempotency-Key": store + "-order-" + i,
        },
        timeout: "8s",
      },
    );
    const valid = checkout.status === 200 && checkout.json("id") === id;
    completed.add(1);
    late.add(Date.now() - start >= seconds * 1000 ? 1 : 0);
    if (due) scheduleLatency.add(Math.max(0, Date.now() - due - 1000 / rate));
    ok.add(valid ? 1 : 0);
    durations.add(checkout.timings.duration);
    limited.add(checkout.status === 429 ? 1 : 0);
    failures.add(!valid);
    orders.add(valid ? 1 : 0);
  }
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
    scheduler: arrival ? "arrival" : "paced",
    dropped: arrival
      ? count("dropped_iterations")
      : Math.max(0, total - count("completed_calls")),
    scheduled_p95_ms: metrics.schedule_latency?.values?.["p(95)"],
    success: count("successful_calls"),
    reserved: count("reserved_units"),
    checkouts: count("started_orders"),
    sold_out: count("conflicts"),
    shed: count("throttled"),
    unexpected_rate: metrics.unexpected?.values.rate,
    p95_ms: metrics.api_latency?.values["p(95)"],
    oversold: Math.max(0, count("reserved_units") - stock),
  };
  return { stdout: "RATE_RESULT " + JSON.stringify(result) + "\n" };
}
