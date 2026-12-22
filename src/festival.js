import { pool, tx } from "./common.js";
import { randomUUID } from "node:crypto";
const batch = randomUUID();
pool.options.connectionTimeoutMillis = 60000;
pool.options.statement_timeout = 90000;
try {
  const result = await tx(async (c) => {
    await c.query(`INSERT INTO store_locations SELECT 'festival-'||s,
      28.45+((s-1)/25)*0.01, 76.95+((s-1)%25)*0.01 FROM generate_series(1,500) s
      ON CONFLICT DO NOTHING`);
    return c.query(
      `WITH seeded AS (
 INSERT INTO stock(store_id,product_id,on_hand)
 SELECT 'festival-'||s,'hot-'||p,5 FROM generate_series(1,500) s CROSS JOIN generate_series(1,20) p
 ON CONFLICT DO NOTHING RETURNING *)
 INSERT INTO outbox(body) SELECT jsonb_build_object('type','StockSeeded','event_id',gen_random_uuid(),
 'correlation_id',$1::text,'occurred_at',clock_timestamp(),'aggregate_key',json_build_array(store_id,product_id)::text,
 'data',jsonb_build_object('store_id',store_id,'product_id',product_id,'available',on_hand,'version',version)) FROM seeded`,
      [batch],
    );
  });
  console.log({ new_skus: result.rowCount, units: result.rowCount * 5 });
} finally {
  await pool.end();
}
