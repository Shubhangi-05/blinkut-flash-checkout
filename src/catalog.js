import { app, pool, redis, identifier, tx } from "./common.js";
import { consume } from "./events.js";
export const changes = [
  "StockSeeded",
  "InventoryReserved",
  "InventoryReleased",
  "InventoryConfirmed",
];
export async function project(c, e) {
  const { store_id, product_id, available, version, reservation_id, qty } =
    e.data;
  await c.query(
    `INSERT INTO products VALUES($1,$2,$3,$4) ON CONFLICT(store_id,product_id)
 DO UPDATE SET available=excluded.available,version=excluded.version WHERE products.version<excluded.version`,
    [store_id, product_id, available, version],
  );
  if (e.type === "InventoryConfirmed")
    await c.query(
      "INSERT INTO sales VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
      [reservation_id, store_id, product_id, qty, e.occurred_at],
    );
}
export async function invalidate(store) {
  await redis
    .multi()
    .incr("gen:" + store)
    .del("cache:" + store)
    .exec();
}
async function bulkProject(events) {
  // Keep every sale, but only write the newest snapshot for each product.
  await tx((c) =>
    c.query(
      `
    WITH incoming AS (
      SELECT DISTINCT ON (event_id) event_id, type, occurred_at, data
      FROM jsonb_to_recordset($1::jsonb)
        AS e(event_id uuid, type text, occurred_at timestamptz, data jsonb)
    ), fresh AS (
      INSERT INTO inbox(consumer,event_id)
      SELECT 'catalog', event_id FROM incoming ORDER BY event_id
      ON CONFLICT DO NOTHING RETURNING event_id
    ), updates AS (
      SELECT type, occurred_at, data->>'store_id' AS store_id,
        data->>'product_id' AS product_id, (data->>'version')::bigint AS version,
        (data->>'available')::integer AS available,
        (data->>'reservation_id')::uuid AS reservation_id, (data->>'qty')::integer AS qty
      FROM incoming JOIN fresh USING(event_id)
    ), recorded AS (
      INSERT INTO sales SELECT reservation_id,store_id,product_id,qty,occurred_at
      FROM updates WHERE type='InventoryConfirmed' ON CONFLICT DO NOTHING
    )
    INSERT INTO products
    SELECT DISTINCT ON(store_id,product_id) store_id,product_id,available,version
    FROM updates ORDER BY store_id,product_id,version DESC
    ON CONFLICT(store_id,product_id) DO UPDATE SET
      available=excluded.available, version=excluded.version
    WHERE products.version<excluded.version`,
      [JSON.stringify(events)],
    ),
  );
  const batch = redis.multi();
  for (const store of new Set(events.map((e) => e.data.store_id)))
    batch.incr("gen:" + store).del("cache:" + store);
  await batch.exec();
}
export function projector() {
  consume(
    "catalog",
    changes,
    project,
    (e) => invalidate(e.data.store_id),
    bulkProject,
  );
}
const bounded = (p) =>
  Promise.race([
    p.catch(() => null),
    new Promise((r) => setTimeout(() => r(null), 60)),
  ]);
export function catalog() {
  app.get("/api/stores/:storeId/products", async (req, res) => {
    const store_id = identifier(req.params.storeId),
      cache = "cache:" + store_id,
      gen = "gen:" + store_id;
    const pair = redis.isReady && (await bounded(redis.mGet([cache, gen])));
    if (pair?.[0]) return res.type("json").send(pair[0]);
    const { rows } = await pool.query(
      "SELECT product_id,available,version::float8 FROM products WHERE store_id=$1 ORDER BY product_id",
      [store_id],
    );
    const body = JSON.stringify({ store_id, products: rows });
    if (pair)
      await bounded(
        redis.eval(
          `if (redis.call('GET',KEYS[1]) or '0')==ARGV[1] then redis.call('SETEX',KEYS[2],2,ARGV[2]) end return 1`,
          { keys: [gen, cache], arguments: [pair[1] || "0", body] },
        ),
      );
    res.type("json").send(body);
  });
  app.get("/api/stores/:storeId/restock", async (req, res) => {
    const { rows } = await pool.query(
      `SELECT p.product_id,p.available,coalesce(sum(s.qty),0)::int sold_last_hour,
 greatest(0,coalesce(sum(s.qty),0)*2-p.available)::int suggested_units
 FROM products p LEFT JOIN sales s ON s.store_id=p.store_id AND s.product_id=p.product_id AND s.sold_at>=now()-interval '1 hour'
 WHERE p.store_id=$1 GROUP BY p.store_id,p.product_id ORDER BY suggested_units DESC`,
      [identifier(req.params.storeId)],
    );
    res.json({ horizon_hours: 2, products: rows });
  });
}
