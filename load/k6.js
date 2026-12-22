import http from "k6/http";
import { Counter, Rate, Trend } from "k6/metrics";
import { sleep } from "k6";
const base = __ENV.BASE_URL || "http://localhost:8000",
  stock = Number(__ENV.STOCK || 50),
  vus = Number(__ENV.VUS || 40);
const attempts = Number(__ENV.ATTEMPTS || 500),
  flow = __ENV.MODE === "checkout";
const accepted = new Counter("accepted"),
  shed = new Counter("shed"),
  sold = new Counter("sold_out"),
  confirmed = new Counter("confirmed"),
  declined = new Counter("declined"),
  errors = new Rate("unexpected"),
  latency = new Trend("api_ms", true);
const auth = { "Content-Type": "application/json" };
export const options = {
  scenarios: {
    flash: { executor: "shared-iterations", vus, iterations: attempts, maxDuration: "120s" },
  },
  thresholds: {
    unexpected: ["rate==0"],
    accepted: flow ? ["count>0"] : ["count==" + stock],
    api_ms: ["p(95)<2000"],
    ...(flow ? { confirmed: ["count>0", "count<=" + stock] } : {}),
  },
};
export function setup() {
  const sku = { store_id: "k6-" + Date.now(), product_id: "flash" };
  const r = http.post(
    base + "/api/eval/setup",
    JSON.stringify({ ...sku, stock, users: vus }),
    { headers: auth },
  );
  if (r.status !== 200) throw Error("Seed failed " + r.status);
  return { sku, users: r.json("users") };
}
export default function ({ sku, users }) {
  const headers = {
    ...auth,
    Authorization: "Bearer " + users[__VU - 1].token,
    "Idempotency-Key": __VU + "-" + __ITER,
  };
  const r = http.post(
    base + "/api/cart/reserve",
    JSON.stringify({ ...sku, qty: 1 }),
    { headers },
  );
  latency.add(r.timings.duration);
  accepted.add(0);
  confirmed.add(0);
  sold.add(0);
  shed.add(0);
  declined.add(0);
  if (r.status === 429) {
    shed.add(1);
    errors.add(!r.headers["Retry-After"]);
    sleep(1);
    return;
  }
  if (r.status === 409) {
    sold.add(1);
    errors.add(false);
    return;
  }
  if (r.status !== 200 || !r.json("reservation_id")) {
    errors.add(true);
    return;
  }
  accepted.add(1);
  errors.add(false);
  if (!flow) return;
  const checkout = http.post(
    base + "/api/checkout",
    JSON.stringify({ reservation_id: r.json("reservation_id") }),
    { headers },
  );
  latency.add(checkout.timings.duration);
  if (checkout.status !== 200 || !checkout.json("id")) {
    errors.add(true);
    return;
  }
  errors.add(false);
  for (let n = 0; n < 30; n++) {
    sleep(0.5);
    const order = http.get(base + "/api/orders/" + checkout.json("id"), {
      headers,
      tags: { name: "GET order" },
    });
    latency.add(order.timings.duration);
    errors.add(order.status !== 200);
    if (order.status !== 200) return;
    if (order.json("status") === "CONFIRMED") {
      confirmed.add(1);
      return;
    }
    if (order.json("status") === "FAILED") {
      declined.add(1);
      return;
    }
  }
  errors.add(true);
}
export function handleSummary({ metrics }) {
  const count = (k) => metrics[k]?.values.count || 0;
  const result = {
    mode: flow ? "checkout" : "reserve",
    vus,
    attempts,
    stock,
    requests: count("http_reqs"),
    rps: metrics.http_reqs?.values.rate,
    p95_ms: metrics.api_ms?.values["p(95)"],
    unexpected_error_rate: metrics.unexpected?.values.rate,
    raw_http_failure_rate: metrics.http_req_failed?.values.rate,
    accepted: count("accepted"),
    sold_out: count("sold_out"),
    shed: count("shed"),
    confirmed: count("confirmed"),
    declined: count("declined"),
    oversell_count: Math.max(0, count(flow ? "confirmed" : "accepted") - stock),
  };
  return { stdout: JSON.stringify(result, null, 2) + "\n" };
}
