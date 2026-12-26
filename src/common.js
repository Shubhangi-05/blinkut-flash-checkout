import pg from "pg";
import { createServer } from "node:http";
import { createClient } from "redis";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";
import { Counter, Histogram, register } from "prom-client";
export const env = process.env,
  role = env.ROLE || "gateway";
export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  options: "-c search_path=flash",
  max: Number(env.POOL_SIZE || 10),
  connectionTimeoutMillis: 4000,
  idleTimeoutMillis: 60000,
  statement_timeout: 5000,
});
export const redis = createClient({
  url: env.REDIS_URL,
  disableOfflineQueue: true,
  socket: { connectTimeout: 1500 },
});
export function log(event, details = {}) {
  const row = {
    at: new Date().toISOString(),
    service: role,
    event,
    ...details,
  };
  console.log(JSON.stringify(row));
  if (
    redis.isReady &&
    (row.status >= 400 ||
      ["OrderFailed", "loop_error", "dead_letter", "refund"].includes(event))
  ) {
    redis
      .xAdd(
        "ops:logs",
        "*",
        { row: JSON.stringify(row) },
        {
          TRIM: { strategy: "MAXLEN", strategyModifier: "~", threshold: 50000 },
        },
      )
      .catch(() => {});
  }
}
pool.on("error", (e) => log("db_error", { message: e.message }));
redis.on("error", (e) => log("broker_error", { message: e.message }));
export const error = (status, message) =>
  Object.assign(new Error(message), { status });
export async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const result = await fn(c);
    await c.query("COMMIT");
    return result;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
export async function emit(c, type, key, data, cid) {
  const event = {
    event_id: randomUUID(),
    type,
    aggregate_key: key,
    occurred_at: new Date().toISOString(),
    correlation_id: cid,
    data,
  };
  await c.query("INSERT INTO outbox(body) VALUES($1)", [event]);
}
export const hmac = (secret, bytes) =>
  createHmac("sha256", secret).update(bytes).digest("hex");
export const same = (a, b) =>
  typeof a === "string" &&
  Buffer.byteLength(a) === Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));
export function identity(req) {
  const [, id, exp, sig] =
    /^Bearer ([\da-f-]{36})\.(\d+)\.([\da-f]{64})$/.exec(
      req.get("Authorization"),
    ) || [];
  if (
    !id ||
    Number(exp) <= Date.now() / 1000 ||
    !same(sig, hmac(env.AUTH_SECRET, id + "." + exp))
  )
    throw error(401, "Invalid bearer token");
  return id;
}
export function identifier(s) {
  if (typeof s !== "string" || !s.trim() || s.length > 120 || s.includes("\0"))
    throw error(400, "Invalid identifier");
  return s;
}
export function uuid(s) {
  if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(s))
    throw error(400, "Invalid UUID");
  return s.toLowerCase();
}
export function key(req, required = true) {
  const k = req.get("Idempotency-Key");
  if (!required && k === undefined) return null;
  if (!k?.trim() || k.length > 200) throw error(400, "Invalid Idempotency-Key");
  return k;
}
export async function loop(name, fn, idle = 100) {
  while (true) {
    try {
      if (await fn()) continue;
    } catch (e) {
      log("loop_error", { name, message: e.message });
      await delay(500);
    }
    await delay(idle);
  }
}
const requests = new Counter({
  name: "blinkut_requests_total",
  help: "HTTP or worker operations",
  labelNames: ["service", "route", "status"],
});
const latency = new Histogram({
  name: "blinkut_duration_seconds",
  help: "Operation duration",
  labelNames: ["service", "route"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
});
export function observe(route, status, seconds) {
  requests.inc({ service: role, route, status: String(status) });
  latency.observe({ service: role, route }, seconds);
}
export const app = express();
app.disable("x-powered-by");
app.disable("etag");
const sample = Number(env.ACCESS_LOG_SAMPLE ?? 0.01);
let requestIndex = 0;
export function access(route, status, cid, ms, reason) {
  observe(route, status, ms / 1000);
  if (
    (status >= 400 && status !== 409) ||
    sample >= 1 ||
    (sample > 0 && ++requestIndex % Math.round(1 / sample) === 0)
  ) {
    log("http", {
      route,
      status,
      correlation_id: cid,
      ms: +ms.toFixed(2),
      reason,
    });
  }
}
app.get("/health", (_, res) => res.json({ service: role, status: "ok" }));
app.get("/metrics", async (_, res) =>
  res.type(register.contentType).send(await register.metrics()),
);
// Redis is a short-lived dashboard rollup. Prometheus still observes every
// request immediately. Assign the minute at completion, even across rollover.
const minutes = new Map();
function recordMinute(route, status, ms) {
  const k = "ops:minute:" + Math.floor(Date.now() / 60000);
  let counts = minutes.get(k);
  if (!counts) {
    if (!minutes.size) setTimeout(flushMinutes, 50).unref();
    counts = new Map([["duration_ms", 0]]);
    minutes.set(k, counts);
  }
  const field = route + " " + status;
  counts.set(field, (counts.get(field) || 0) + 1);
  counts.set("duration_ms", counts.get("duration_ms") + Math.round(ms));
}
function flushMinutes() {
  for (const [k, counts] of minutes) {
    const batch = redis.multi();
    for (const [field, count] of counts) batch.hIncrBy(k, field, count);
    batch
      .expire(k, 86400)
      .exec()
      .catch(() => {});
  }
  minutes.clear();
}

let active = 0;
const maxActive = Number(env.MAX_ACTIVE || 300);
export function beginRequest(req, res, knownRoute) {
  req.cid = req.headers["x-correlation-id"]?.slice(0, 100) || randomUUID();
  res.setHeader("X-Correlation-ID", req.cid);
  const start = performance.now();
  active++;
  res.once("close", () => {
    active--;
    const route = knownRoute || req.route?.path || "other",
      ms = performance.now() - start,
      status = res.statusCode;
    access(route, status, req.cid, ms, res.locals?.reason);
    if (role === "checkout" && redis.isReady) recordMinute(route, status, ms);
  });
  return active <= maxActive;
}
app.use((req, res, next) => {
  if (!beginRequest(req, res)) return next(error(429, "Service busy"));
  next();
});
if (role === "inventory")
  app.use(
    "/internal/reservations",
    express.json({ limit: "512kb", inflate: false }),
  );
if (role !== "gateway")
  app.use(
    express.json({
      limit: "64kb",
      inflate: false,
      verify: (req, res, buf) => {
        req.raw = buf;
      },
    }),
  );
export function sendError(e, req, res) {
  if (res.headersSent || res.destroyed) return;
  const status = e.status || (["55P03", "57014"].includes(e.code) ? 429 : 500);
  if (status === 429) res.setHeader("Retry-After", "1");
  res.locals ??= {};
  res.locals.reason = status >= 500 ? e.code || "upstream_error" : e.message;
  if (status >= 500)
    log("request_error", { correlation_id: req.cid, message: e.message });
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(
    JSON.stringify({
      error: status >= 500 ? "Service unavailable" : e.message,
      correlation_id: req.cid,
    }),
  );
}
export function start(handler = app) {
  app.use((e, req, res, next) => {
    if (res.headersSent) return next(e);
    sendError(e, req, res);
  });
  createServer(handler).listen(Number(env.PORT || 8000), "0.0.0.0", () =>
    log("ready"),
  );
}
