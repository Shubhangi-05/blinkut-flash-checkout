import { redis, tx, pool, loop, log, observe } from "./common.js";
import { hostname } from "node:os";
export const stream = "flash:v2";
export function relay() {
  loop(
    "outbox",
    () =>
      tx(async (c) => {
        const {
          rows: [{ leader }],
        } = await c.query("SELECT pg_try_advisory_xact_lock(51760) AS leader");
        if (!leader) return false;
        const { rows } = await c.query(
          "SELECT seq, body::text AS payload, body->>'type' AS type FROM outbox WHERE published_at IS NULL ORDER BY seq LIMIT 512",
        );
        if (!rows.length) return false;
        const batch = redis.multi();
        for (const { payload, type } of rows)
          batch.xAdd(stream, "*", { payload, type });
        await batch.exec();
        await c.query(
          "UPDATE outbox SET published_at=now() WHERE seq=ANY($1::bigint[])",
          [rows.map((x) => x.seq)],
        );
        return rows.length === 512;
      }),
    35,
  );
}
export function consume(group, types, handle, after, bulk) {
  const name = hostname() + "-" + process.pid;
  let ready = false,
    lastClaim = 0,
    cursor = "0-0";
  async function read() {
    if (!ready) {
      try {
        await redis.xGroupCreate(stream, group, "0", { MKSTREAM: true });
      } catch (e) {
        if (!e.message.includes("BUSYGROUP")) throw e;
      }
      ready = true;
    }
    if (Date.now() - lastClaim > 1000) {
      const pending = await redis.xAutoClaim(
        stream,
        group,
        name,
        3000,
        cursor,
        { COUNT: 100 },
      );
      cursor = pending.nextId;
      lastClaim = cursor === "0-0" ? Date.now() : 0;
      if (pending.messages.length) return pending.messages.filter(Boolean);
    }
    const batch = await redis.xReadGroup(
      group,
      name,
      { key: stream, id: ">" },
      { COUNT: 256 },
    );
    return batch?.[0].messages || [];
  }
  loop(
    group,
    async () => {
      let messages;
      try {
        messages = await read();
      } catch (e) {
        ready = false;
        throw e;
      }
      if (!messages.length) return false;
      const received = messages.length;
      const ignored = [];
      messages = messages.filter(({ id, message }) => {
        if (!message.type || types.includes(message.type)) return true;
        ignored.push(id);
        return false;
      });
      if (ignored.length) await redis.xAck(stream, group, ignored);
      if (!messages.length) return received >= 256;
      if (bulk && messages.length > 1) {
        const start = performance.now();
        try {
          const events = messages
            .map(({ message }) => {
              const event = JSON.parse(message.payload);
              if (!event?.type || !event.event_id || !event.data)
                throw Error("Malformed event");
              return event;
            })
            .filter((e) => types.includes(e.type));
          if (events.length) await bulk(events);
          await redis.xAck(
            stream,
            group,
            messages.map((m) => m.id),
          );
          observe(group + "_batch", 200, (performance.now() - start) / 1000);
          return received >= 256;
        } catch (e) {
          // Isolate malformed entries through the normal per-message retry path.
          log("batch_fallback", { group, message: e.message });
        }
      }
      const ack = [];
      for (const { id, message } of messages) {
        const start = performance.now();
        try {
          const e = JSON.parse(message.payload);
          if (!e?.type || !e.event_id || !e.data)
            throw Error("Malformed event");
          if (types.includes(e.type)) {
            await tx(async (c) => {
              const inserted = await c.query(
                "INSERT INTO inbox VALUES($1,$2) ON CONFLICT DO NOTHING",
                [group, e.event_id],
              );
              if (inserted.rowCount) await handle(c, e);
            });
            if (after) await after(e);
            observe(group, 200, (performance.now() - start) / 1000);
            if (
              ["OrderConfirmed", "OrderFailed", "RefundRequested"].includes(
                e.type,
              )
            )
              log(e.type, {
                correlation_id: e.correlation_id,
                order_id: e.data.order_id,
                reason: e.data.reason,
              });
          }
          ack.push(id);
        } catch (e) {
          observe(group, 500, (performance.now() - start) / 1000);
          const key = "retry:" + group + ":" + id;
          const n = await redis.incr(key);
          await redis.expire(key, 3600);
          log("loop_error", { group, id, message: e.message, attempt: n });
          if (n >= 5) {
            await pool.query(
              "INSERT INTO dead_letters(consumer,stream_id,payload,error) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
              [group, id, message.payload || "", e.message],
            );
            log("dead_letter", { group, id });
            ack.push(id);
          }
        }
      }
      if (ack.length) await redis.xAck(stream, group, ack);
      return received >= 256;
    },
    45,
  );
}
// Keep the inbox and all effects in one commit. A failed batch rolls back
// before consume retries each entry separately for poison-message isolation.
export function consumeBatch(group, types, apply) {
  consume(
    group,
    types,
    (c, e) => apply(c, [e]),
    null,
    (events) =>
      tx(async (c) => {
        const { rows } = await c.query(
          `INSERT INTO inbox(consumer,event_id)
         SELECT $1, id FROM unnest($2::uuid[]) AS id ORDER BY id
         ON CONFLICT DO NOTHING RETURNING event_id`,
          [group, events.map((e) => e.event_id)],
        );
        const fresh = new Set(rows.map((row) => row.event_id));
        const pending = events.filter((e) =>
          fresh.delete(e.event_id.toLowerCase()),
        );
        if (pending.length) await apply(c, pending);
      }),
  );
}
export function notifications() {
  consumeBatch(
    "notifications",
    ["OrderConfirmed", "OrderFailed"],
    async (c, events) => {
      await c.query(
        `INSERT INTO notifications(order_id,buyer,status,cid)
       SELECT (e->'data'->>'order_id')::uuid, (e->'data'->>'buyer')::uuid,
              CASE WHEN e->>'type'='OrderConfirmed' THEN 'CONFIRMED' ELSE 'FAILED' END,
              e->>'correlation_id'
       FROM jsonb_array_elements($1) e ON CONFLICT DO NOTHING`,
        [JSON.stringify(events)],
      );
      if (events.length > 1)
        for (const e of events) {
          log(e.type, {
            correlation_id: e.correlation_id,
            order_id: e.data.order_id,
            reason: e.data.reason,
          });
        }
    },
  );
}
