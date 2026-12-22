import http from "node:http";
import { fileURLToPath } from "node:url";
import { app, start, role, env, redis, error } from "./common.js";
import { catalog, projector } from "./catalog.js";
import { inventory, expiry } from "./inventory.js";
import { checkout } from "./checkout.js";
import { relay, notifications } from "./events.js";
import { provider } from "./provider.js";
import { ops } from "./ops.js";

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
        { method: req.method, headers, timeout: 7500 },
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
  app.get("/api/stores/:storeId/products", forward(env.CATALOG_URL));
  app.get("/api/stores/:storeId/restock", forward(env.CATALOG_URL));
  app.post("/api/eval/setup", forward(env.INVENTORY_URL));
  app.post("/api/cart/reserve", forward(env.INVENTORY_URL));
  app.post("/api/cart/reserve-nearest", forward(env.INVENTORY_URL));
  app.post("/api/checkout", forward(env.CHECKOUT_URL));
  app.post("/api/payments/webhook", forward(env.CHECKOUT_URL));
  app.get("/api/orders/:id", forward(env.CHECKOUT_URL));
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
start();
