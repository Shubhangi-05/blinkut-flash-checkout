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
      res
        .status(status)
        .set(headers)
        .type("application/json")
        .end(JSON.stringify(data));
    }
  } catch {
    for (const { res, next } of batch)
      if (!res.headersSent) next(error(503, "Inventory unavailable"));
  }
}

export function edge() {
  app.post(
    path,
    express.json({ limit: "4kb", inflate: false }),
    (req, res, next) => {
      const authorization = req.get("authorization"),
        key = req.get("idempotency-key");
      if (!authorization || authorization.length > 256)
        throw error(401, "Invalid bearer token");
      if (key?.length > 200) throw error(400, "Invalid Idempotency-Key");
      const input = {
        body: req.body,
        cid: req.cid,
        headers: { authorization, "idempotency-key": key },
      };
      if (!queue.length) timer = setTimeout(flush, 6);
      queue.push({ input, res, next });
      if (queue.length === batchSize) void flush();
    },
  );

  // Bound gateway staleness and collapse concurrent misses without caching errors.
  const cache = new Map();
  app.get("/api/stores/:storeId/products", async (req, res) => {
    const id = req.params.storeId;
    if (id.length > 120) throw error(400, "Invalid store");
    let entry = cache.get(id);
    if (!entry || entry.until <= performance.now()) {
      const pending = fetch(
        env.CATALOG_URL + "/api/stores/" + encodeURIComponent(id) + "/products",
        { signal: AbortSignal.timeout(2000) },
      ).then(async (response) => {
        if (!response.ok) throw error(response.status, "Catalog unavailable");
        return Buffer.from(await response.arrayBuffer());
      });
      entry = { pending, until: performance.now() + 150 };
      if (cache.size >= 1024) cache.delete(cache.keys().next().value);
      cache.set(id, entry);
    }
    try {
      res.type("application/json").end(await entry.pending);
    } catch (e) {
      if (cache.get(id) === entry) cache.delete(id);
      throw error(e.status || 503, "Catalog unavailable");
    }
  });
}
