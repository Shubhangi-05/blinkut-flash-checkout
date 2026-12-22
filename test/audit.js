// Run after checkout settles. Use a fresh store/product pair for each load run.
// docker compose exec -T gateway node test/audit.js STORE_ID STOCK [PRODUCT_ID]
import pg from "pg";

const [store, rawStock, product = "flash"] = process.argv.slice(2);
const initial = Number(rawStock);
if (
  !store ||
  !product ||
  !/^\d+$/.test(rawStock) ||
  !Number.isSafeInteger(initial)
) {
  throw Error("Usage: node test/audit.js STORE_ID STOCK [PRODUCT_ID]");
}

const db = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 60000,
  statement_timeout: 120000,
});

async function audit() {
  const query = async (sql) => (await db.query(sql, [store, product])).rows;
  const [stock] = await query(`
    SELECT on_hand, reserved, version FROM flash.stock
    WHERE store_id=$1 AND product_id=$2`);
  if (!stock) throw Error("Unknown store/product pair");

  // Orders and reservations share one UUID. Both IDs are primary keys, so
  // retries and repeated webhook deliveries cannot inflate the counts here.
  const holds = await query(`
    SELECT h.id, h.qty, h.state, o.status, o.reason, o.buyer=h.buyer AS same_buyer
    FROM flash.holds h LEFT JOIN flash.orders o ON o.id=h.id
    WHERE h.store_id=$1 AND h.product_id=$2`);
  const snapshots = await query(`
    SELECT body->>'type' AS type, body->'data' AS data
    FROM flash.outbox
    WHERE body->'data'->>'store_id'=$1 AND body->'data'->>'product_id'=$2
      AND body->>'type' IN ('StockSeeded','InventoryReserved',
                            'InventoryConfirmed','InventoryReleased')
    ORDER BY (body->'data'->>'version')::bigint, seq`);

  if (
    snapshots[0]?.type !== "StockSeeded" ||
    snapshots.filter((e) => e.type === "StockSeeded").length !== 1
  ) {
    throw Error(
      "Require exactly one stock seed. Choose a fresh SKU for every run.",
    );
  }
  const issues = new Set();
  const check = (ok, message) => {
    if (!ok) issues.add(message);
  };
  const report = {
    store_id: store,
    product_id: product,
    seeded_units: initial,
    on_hand: stock.on_hand,
    reserved: stock.reserved,
    available: stock.on_hand - stock.reserved,
    unique_reservations: holds.length,
    accepted_units: 0,
    outstanding_holds: 0,
    outstanding_units: 0,
    released_units: 0,
    sold_units: 0,
    orders: 0,
    confirmed_orders: 0,
    confirmed_units: 0,
    failed_orders: 0,
    declined_orders: 0,
    expired_orders: 0,
    pending_orders: 0,
    snapshots: snapshots.length,
    peak_committed_units: 0,
  };

  // Reconstruct obligations independently of available. A confirmation moves
  // a unit from held to sold without freeing it. Only a release frees units.
  const ledger = new Map();
  let committed = 0;
  for (const [i, { type, data }] of snapshots.entries()) {
    const { reservation_id: id, qty } = data;
    check(data.version === i + 1, "Missing or duplicate inventory version");
    if (type !== "StockSeeded") {
      if (!id || !Number.isSafeInteger(qty) || qty < 1)
        throw Error("Invalid reservation snapshot");
      if (type === "InventoryReserved") {
        check(!ledger.has(id), "Duplicate reservation event");
        ledger.set(id, { qty, state: "HELD" });
        committed += qty;
      } else {
        const previous = ledger.get(id);
        check(
          previous?.state === "HELD" && previous.qty === qty,
          "Missing or mismatched reservation, or repeated terminal event",
        );
        const released = type === "InventoryReleased";
        ledger.set(id, { qty, state: released ? "RELEASED" : "CONFIRMED" });
        if (released) committed -= qty;
      }
    }
    check(
      committed >= 0 && data.available === initial - committed,
      "Availability differs from reconstructed stock history",
    );
    report.peak_committed_units = Math.max(
      report.peak_committed_units,
      committed,
      initial - data.available,
    );
  }
  check(snapshots.length === Number(stock.version), "Stock version mismatch");
  check(ledger.size === holds.length, "Reservation count mismatch");
  for (const h of holds) {
    const live = h.state === "ACTIVE" || h.state === "CHECKOUT";
    const entry = ledger.get(h.id);
    check(
      entry?.qty === h.qty && entry.state === (live ? "HELD" : h.state),
      "Hold disagrees with event ledger",
    );
    report.accepted_units += h.qty;
    if (live) {
      report.outstanding_holds++;
      report.outstanding_units += h.qty;
    } else if (h.state === "CONFIRMED") report.sold_units += h.qty;
    else report.released_units += h.qty;

    if (h.status) {
      check(h.same_buyer, "Order and hold have different owners");
      report.orders++;
      if (h.status === "CONFIRMED") {
        report.confirmed_orders++;
        report.confirmed_units += h.qty;
      } else if (h.status === "FAILED") {
        report.failed_orders++;
        if (h.reason === "declined") report.declined_orders++;
        if (h.reason === "expired") report.expired_orders++;
      } else if (h.status === "PAYMENT_PENDING") report.pending_orders++;
    }
    check(
      (h.state === "ACTIVE" && h.status === null) ||
        (h.state === "CONFIRMED" && h.status === "CONFIRMED") ||
        (h.state === "RELEASED" && [null, "FAILED"].includes(h.status)),
      "Unsettled checkout or order/hold state mismatch",
    );
  }
  check(
    initial === stock.on_hand + report.sold_units,
    "On-hand stock mismatch",
  );
  check(report.outstanding_units === stock.reserved, "Reserved stock mismatch");
  check(
    report.available === initial - committed,
    "Final available stock mismatch",
  );
  check(
    report.sold_units === report.confirmed_units,
    "Confirmed units mismatch",
  );
  check(
    initial === 0 || holds.length > 0,
    "No successful reservations to verify",
  );
  for (const [key, value] of [
    ["EXPECTED_ACCEPTED", report.unique_reservations],
    ["EXPECTED_CONFIRMED", report.confirmed_orders],
  ]) {
    if (process.env[key] !== undefined)
      check(Number(process.env[key]) === value, key + " count mismatch");
  }
  report.oversell_count = Math.max(
    0,
    report.peak_committed_units - initial,
    -report.available,
    report.sold_units + report.outstanding_units - initial,
    report.confirmed_units - initial,
  );
  check(report.oversell_count === 0, "Oversell detected");
  return { ...report, passed: issues.size === 0, issues: [...issues] };
}

try {
  await db.connect();
  await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const result = await audit();
  await db.query("COMMIT");
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) process.exitCode = 1;
} catch (e) {
  console.error(JSON.stringify({ passed: false, error: e.message }));
  process.exitCode = 1;
} finally {
  await db.end();
}
