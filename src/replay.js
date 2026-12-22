import { pool, redis, tx } from "./common.js";
import { project, changes, invalidate } from "./catalog.js";
import { stream } from "./events.js";
const [mode, group, id] = process.argv.slice(2);
await redis.connect();
try {
  if (mode === "catalog") {
    const stores = new Set();
    await tx(async (c) => {
      await c.query("LOCK TABLE products,sales IN ACCESS EXCLUSIVE MODE");
      await c.query("DELETE FROM products");
      await c.query("DELETE FROM sales");
      let cursor = "0";
      while (true) {
        const { rows } = await c.query(
          "SELECT seq,body FROM outbox WHERE seq>$1 ORDER BY seq LIMIT 500",
          [cursor],
        );
        if (!rows.length) break;
        for (const { seq, body } of rows) {
          cursor = seq;
          if (changes.includes(body.type)) {
            await project(c, body);
            stores.add(body.data.store_id);
          }
        }
      }
    });
    for (const store of stores) await invalidate(store);
    console.log("Rebuilt stores", stores.size);
  } else if (mode === "dlq") {
    await tx(async (c) => {
      const {
        rows: [entry],
      } = await c.query(
        "DELETE FROM dead_letters WHERE consumer=$1 AND stream_id=$2 RETURNING payload",
        [group, id],
      );
      if (!entry) throw Error("Unknown dead letter");
      JSON.parse(entry.payload);
      await redis.xAdd(stream, "*", { payload: entry.payload });
    });
  } else if (mode === "republish") {
    await pool.query("UPDATE outbox SET published_at=NULL");
  } else throw Error("Use catalog, republish, or dlq GROUP STREAM_ID");
} finally {
  redis.destroy();
  await pool.end();
}
