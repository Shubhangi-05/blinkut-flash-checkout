import { app, redis, pool, error, loop } from "./common.js";
import { fileURLToPath } from "node:url";
const services = [
  "gateway",
  "catalog",
  "inventory",
  "checkout",
  "relay",
  "provider",
  "projector",
  "notifications",
  "expiry",
];
const history = [];
let previous = {};
async function sample(service) {
  try {
    const response = await fetch("http://" + service + ":8000/metrics", {
      signal: AbortSignal.timeout(1400),
    });
    const text = await response.text();
    let count = 0,
      errors = 0,
      seconds = 0,
      rejected = 0;
    for (const line of text.split("\n")) {
      const value = Number(line.split(" ").at(-1));
      if (line.startsWith("blinkut_requests_total{")) {
        count += value;
        if (line.includes('status="5')) errors += value;
        if (line.includes('status="429"')) rejected += value;
      }
      if (line.startsWith("blinkut_duration_seconds_sum{")) seconds += value;
    }
    const now = Date.now(),
      last = previous[service];
    previous[service] = { count, errors, seconds, rejected, now };
    if (!last || count < last.count) return { service, state: "warming" };
    const delta = count - last.count;
    return {
      service,
      state: "up",
      rate: (delta * 1000) / (now - last.now),
      errors: errors - last.errors,
      rejected: rejected - last.rejected,
      ms: delta ? (1000 * (seconds - last.seconds)) / delta : 0,
    };
  } catch {
    return { service, state: "down" };
  }
}
async function diagnosis(req, res) {
  const at = new Date(req.query.at || Date.now());
  if (!Number.isFinite(+at)) throw error(400, "Expected ISO time");
  const minute = Math.floor(+at / 60000);
  const [metrics, previousMinute, events] = await Promise.all([
    redis.hGetAll("ops:minute:" + minute),
    redis.hGetAll("ops:minute:" + (minute - 1)),
    redis.xRevRange(
      "ops:logs",
      String((minute + 1) * 60000 - 1),
      String(minute * 60000),
      { COUNT: 5000 },
    ),
  ]);
  const logs = events
    .map((x) => JSON.parse(x.message.row))
    .filter((x) =>
      ["checkout", "provider", "notifications", "inventory"].includes(
        x.service,
      ),
    );
  const reasons = {};
  for (const l of logs) {
    const cause = l.service + " / " + (l.reason || l.message || l.event);
    reasons[cause] = (reasons[cause] || 0) + 1;
  }
  const ranked = Object.entries(reasons).sort((a, b) => b[1] - a[1]);
  const errors = (m) =>
    Object.entries(m).reduce(
      (n, [k, v]) => n + (/ [45]\d\d$/.test(k) ? Number(v) : 0),
      0,
    );
  const summary = Object.keys(metrics).length
    ? "Checkout recorded " +
      errors(metrics) +
      " HTTP errors versus " +
      errors(previousMinute) +
      " in the preceding minute. " +
      (ranked.length
        ? "Most frequent related signal was " +
          ranked[0][0] +
          " (" +
          ranked[0][1] +
          " log entries)."
        : "No matching failure logs were retained.")
    : "No checkout metrics retained for this minute.";
  res.json({
    minute: new Date(minute * 60000).toISOString(),
    summary,
    metrics,
    previousMinute,
    reasons,
    examples: logs.slice(0, 8),
  });
}
export function ops() {
  loop(
    "scrape",
    async () => {
      const rows = await Promise.all(services.map(sample));
      history.push({ at: Date.now(), rows });
      if (history.length > 120) history.shift();
    },
    3000,
  );
  app.get("/", (_, res) =>
    res.sendFile(fileURLToPath(new URL("./dashboard.html", import.meta.url))),
  );
  app.get("/snapshot", async (_, res) => {
    const {
      rows: [queue],
    } = await pool.query(
      "SELECT (SELECT count(*) FROM outbox WHERE published_at IS NULL) outstanding,(SELECT count(*) FROM dead_letters) dead",
    );
    res.json({ history, queue });
  });
  app.get("/diagnose", diagnosis);
}
