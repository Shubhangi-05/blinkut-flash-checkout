import http from "node:http";
import express from "express";
import { app, access, env, error, same } from "./common.js";
import { reserve } from "./inventory.js";

export const agent = new http.Agent({
  keepAlive: true,
  maxSockets: 256,
  maxFreeSockets: 96,
});
const path = "/api/cart/reserve";
const batchSize = 64;
const transport = "/internal/reservations";
const jsonType = "application/json; charset=utf-8";

// One RPC per short time window. Each row has its own buyer, key, trace and result.
export function receiveBatches() {
  app.post(transport, async (req, res) => {
    if (!same(req.get("X-Internal-Token"), env.INTERNAL_TOKEN))
      throw error(401, "Unauthorized");
    if (!Array.isArray(req.body) || req.body.length > batchSize)
      throw error(400, "Invalid batch");
    const results = await Promise.all(
      req.body.map(async ({ body, cid, headers }) => {
        const start = performance.now(),
          out = { status: 200, headers: {} };
        const request = {
          body,
          cid,
          path,
          get: (name) => headers[name.toLowerCase()],
        };
        const response = {
          set: (k, v) => {
            out.headers[k] = v;
          },
          json: (data) => {
            out.data = data;
          },
        };
        try {
          await reserve(request, response);
        } catch (e) {
          out.status =
            e.status || (["55P03", "57014"].includes(e.code) ? 429 : 500);
          if (out.status === 429) out.headers["Retry-After"] = "1";
          out.data = {
            error: out.status >= 500 ? "Service unavailable" : e.message,
            correlation_id: cid,
          };
          if (out.status >= 500)
            console.error(
              JSON.stringify({
                event: "reserve_error",
                correlation_id: cid,
                message: e.message,
              }),
            );
        }
        access(
          path,
          out.status,
          cid,
          performance.now() - start,
          out.data?.error,
        );
        return out;
      }),
    );
    res.json(results);
  });
}

function postBatch(payload) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      env.INVENTORY_URL + transport,
      {
        method: "POST",
        agent,
        timeout: 7500,
        headers: {
          "content-type": "application/json",
          "x-internal-token": env.INTERNAL_TOKEN,
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (part) => (text += part));
        res.on("error", reject);
        res.on("end", () => {
          try {
            const rows = JSON.parse(text);
            if (!Array.isArray(rows) || rows.length !== payload.length)
              throw Error("Unexpected inventory response");
            resolve(rows);
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    request.once("timeout", () => request.destroy(Error("Inventory timeout")));
    request.once("error", reject);
    request.end(JSON.stringify(payload));
  });
}

let queue = [],
  timer;
async function flush() {
  clearTimeout(timer);
  const batch = queue;
  queue = [];
  try {
    const rows = await postBatch(batch.map((entry) => entry.input));
    for (const [i, { res }] of batch.entries()) {
      const { status, headers, data } = rows[i];
      if (res.destroyed) continue;
      res.statusCode = status;
      for (const name in headers) res.setHeader(name, headers[name]);
      res.setHeader("Content-Type", jsonType);
      res.end(JSON.stringify(data));
    }
  } catch {
    for (const { res, next } of batch)
      if (!res.headersSent) next(error(503, "Inventory unavailable"));
  }
}

// Most reservations arrive as one small, length-delimited UTF-8 buffer.
// Leave chunked uploads, charset negotiation, encodings and size errors to
// Express. Node enforces Content-Length before the end event.
export function acceptsCart(req) {
  const size = Number(req.headers["content-length"]);
  return (
    size > 0 &&
    size <= 4096 &&
    req.headers["content-type"] === "application/json" &&
    !req.headers["content-encoding"] &&
    !req.headers["transfer-encoding"]
  );
}

export function fastEdge(req, res, next) {
  if (req.method === "GET") return serveCatalog(req, res, next);
  const size = Number(req.headers["content-length"]);
  let body, parts;
  req.once("error", () => next(error(400, "Invalid request body")));
  req.on("data", (chunk) => {
    if (!body) body = chunk;
    else (parts ??= [body]).push(chunk);
  });
  req.once("end", () => {
    if (parts) body = Buffer.concat(parts);
    if (body?.length !== size) return next(error(400, "Invalid body length"));
    try {
      const text = body.toString("utf8");
      req.body = JSON.parse(
        text.charCodeAt(0) === 0xfeff ? text.slice(1) : text,
      );
    } catch {
      return next(error(400, "Invalid JSON"));
    }
    if (!req.body || typeof req.body !== "object")
      return next(error(400, "Invalid JSON"));
    submitCart(req, res, next);
  });
}

function submitCart(req, res, next) {
  const authorization = req.headers.authorization,
    key = req.headers["idempotency-key"];
  if (!authorization || authorization.length > 256)
    return next(error(401, "Invalid bearer token"));
  if (key?.length > 200) return next(error(400, "Invalid Idempotency-Key"));
  const input = {
    body: req.body,
    cid: req.cid,
    headers: { authorization, "idempotency-key": key },
  };
  if (!queue.length) timer = setTimeout(flush, 6);
  queue.push({ input, res, next });
  if (queue.length === batchSize) void flush();
}

// Bound gateway staleness and collapse concurrent misses without caching errors.
const cache = new Map();
function serveCatalog(req, res, next) {
  const id = req.params.storeId;
  if (id.length > 120) return next(error(400, "Invalid store"));
  res.setHeader("Content-Type", jsonType);
  let entry = cache.get(id);
  const now = performance.now();
  if (!entry || entry.until <= now) {
    const pending = fetch(
      env.CATALOG_URL + "/api/stores/" + encodeURIComponent(id) + "/products",
      { signal: AbortSignal.timeout(2000) },
    ).then(async (response) => {
      if (!response.ok) throw error(response.status, "Catalog unavailable");
      entry.body = Buffer.from(await response.arrayBuffer());
      return entry.body;
    });
    entry = { pending, body: null, until: now + 150 };
    if (cache.size >= 1024) cache.delete(cache.keys().next().value);
    cache.set(id, entry);
  }
  // A cache hit can write the prepared bytes synchronously.
  if (entry.body) return res.end(entry.body);
  entry.pending
    .then((body) => res.end(body))
    .catch((e) => {
      if (cache.get(id) === entry) cache.delete(id);
      next(error(e.status || 503, "Catalog unavailable"));
    });
}

export function edge() {
  app.post(path, express.json({ limit: "4kb", inflate: false }), submitCart);
  app.get("/api/stores/:storeId/products", serveCatalog);
}
