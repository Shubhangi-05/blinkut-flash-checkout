import http from "node:http";
import express from "express";
import { fileURLToPath } from "node:url";
import {
  app,
  start,
  role,
  env,
  redis,
  error,
  beginRequest,
  sendError,
} from "./common.js";
import { catalog, projector } from "./catalog.js";
import { inventory, expiry } from "./inventory.js";
import { checkout } from "./checkout.js";
import { relay, notifications } from "./events.js";
import { provider } from "./provider.js";
import { ops } from "./ops.js";
import { agent, edge, receiveBatches, acceptsCart, fastEdge } from "./edge.js";

// Skip Express routing for the two common request shapes. Encoded paths,
// query strings and other body formats use the standard handlers.
const catalogPath = /^\/api\/stores\/([a-zA-Z0-9._~-]+)\/products$/;
function dispatch(req, res) {
  let route;
  if (req.method === "GET") {
    const match = catalogPath.exec(req.url);
    if (!match) return app(req, res);
    req.params = { storeId: match[1] };
    route = "/api/stores/:storeId/products";
  } else if (
    req.method === "POST" &&
    req.url === "/api/cart/reserve" &&
    acceptsCart(req)
  ) {
    route = "/api/cart/reserve";
  } else return app(req, res);
  const fail = (e) => {
    req.resume();
    sendError(e, req, res);
  };
  if (!beginRequest(req, res, route)) return fail(error(429, "Service busy"));
  try {
    fastEdge(req, res, fail);
  } catch (e) {
    fail(e);
  }
}

function gateway() {
  app.get("/openapi.json", (_, res) =>
    res.sendFile(
      fileURLToPath(new URL("../docs/openapi.json", import.meta.url)),
    ),
  );
  function forward(target) {
    return (req, res, next) => {
      const headers = { "x-correlation-id": req.cid };
      for (const h of [
        "content-type",
        "content-length",
        "authorization",
        "idempotency-key",
        "x-signature",
      ])
        if (req.headers[h]) headers[h] = req.headers[h];
      const upstream = http.request(
        target + req.originalUrl,
        { method: req.method, headers, timeout: 7500, agent },
        (response) => {
          res.writeHead(response.statusCode, response.headers);
          response.pipe(res);
        },
      );
      upstream.on("timeout", () => upstream.destroy());
      upstream.on("error", () => next(error(503, "Upstream unavailable")));
      req.pipe(upstream);
    };
  }
  edge();
  app.get("/api/stores/:storeId/restock", forward(env.CATALOG_URL));
  app.post("/api/eval/setup", forward(env.INVENTORY_URL));
  app.post("/api/storefront/session", forward(env.INVENTORY_URL));
  app.post("/api/cart/reserve-nearest", forward(env.INVENTORY_URL));
  app.post("/api/checkout", forward(env.CHECKOUT_URL));
  app.post("/api/payments/webhook", forward(env.CHECKOUT_URL));
  app.get("/api/orders/:id", forward(env.CHECKOUT_URL));
  // Only the public web directory is served. Never expose source or config.
  const web = fileURLToPath(new URL("./storefront/", import.meta.url));
  const protect = (res) => {
    res.set({
      "Content-Security-Policy":
        "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-cache",
    });
  };
  app.get("/", (_, res) => {
    protect(res);
    res.sendFile("index.html", { root: web });
  });
  app.use("/shop", express.static(web, { index: false, setHeaders: protect }));
}
if (role !== "gateway") redis.connect().catch((e) => console.error(e.message));
const services = {
  gateway,
  catalog,
  inventory,
  checkout,
  relay,
  projector,
  provider,
  notifications,
  expiry,
  ops,
};
services[role]();
if (role === "inventory") receiveBatches();
start(role === "gateway" ? dispatch : app);
