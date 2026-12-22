CREATE SCHEMA IF NOT EXISTS flash;
SET search_path TO flash;
CREATE TABLE IF NOT EXISTS store_locations (
 store_id text PRIMARY KEY, lat double precision NOT NULL CHECK(lat BETWEEN -90 AND 90),
 lon double precision NOT NULL CHECK(lon BETWEEN -180 AND 180)
);
CREATE TABLE IF NOT EXISTS stock (
 store_id text, product_id text, on_hand integer NOT NULL, reserved integer NOT NULL DEFAULT 0,
 version bigint NOT NULL DEFAULT 1, PRIMARY KEY(store_id,product_id),
 CHECK(reserved BETWEEN 0 AND on_hand)
);
CREATE TABLE IF NOT EXISTS holds (
 id uuid PRIMARY KEY, buyer uuid NOT NULL, store_id text NOT NULL, product_id text NOT NULL,
 qty integer NOT NULL CHECK(qty>0), state text NOT NULL CHECK(state IN ('ACTIVE','CHECKOUT','CONFIRMED','RELEASED')),
 expires timestamptz NOT NULL, cid text NOT NULL, request_key text,
 UNIQUE(buyer,request_key), FOREIGN KEY(store_id,product_id) REFERENCES stock
);
CREATE INDEX IF NOT EXISTS due_holds ON holds(expires) WHERE state IN ('ACTIVE','CHECKOUT');
ALTER TABLE holds ADD COLUMN IF NOT EXISTS destination text;
CREATE INDEX IF NOT EXISTS live_holds ON holds(store_id,product_id) WHERE state IN ('ACTIVE','CHECKOUT');
CREATE TABLE IF NOT EXISTS orders (
 id uuid PRIMARY KEY, buyer uuid NOT NULL, status text NOT NULL DEFAULT 'PAYMENT_PENDING',
 cid text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), reason text
);
CREATE TABLE IF NOT EXISTS checkout_keys (buyer uuid, key text, order_id uuid NOT NULL, PRIMARY KEY(buyer,key));
CREATE TABLE IF NOT EXISTS charges (
 order_id uuid PRIMARY KEY, outcome text NOT NULL, cid text NOT NULL, due timestamptz NOT NULL,
 attempts int NOT NULL DEFAULT 0, delivered boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS due_charges ON charges(due) WHERE NOT delivered;
CREATE TABLE IF NOT EXISTS refunds(order_id uuid PRIMARY KEY, created_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS refund_requests(order_id uuid PRIMARY KEY);
CREATE TABLE IF NOT EXISTS products (
 store_id text, product_id text, available integer NOT NULL, version bigint NOT NULL, PRIMARY KEY(store_id,product_id)
);
CREATE TABLE IF NOT EXISTS sales (
 reservation_id uuid PRIMARY KEY, store_id text, product_id text, qty int, sold_at timestamptz
);
CREATE INDEX IF NOT EXISTS recent_sales ON sales(store_id,product_id,sold_at);
CREATE TABLE IF NOT EXISTS notifications(order_id uuid PRIMARY KEY, buyer uuid, status text, cid text, sent_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS outbox (
 seq bigserial PRIMARY KEY, body jsonb NOT NULL, published_at timestamptz
);
CREATE INDEX IF NOT EXISTS unpublished ON outbox(seq) WHERE published_at IS NULL;
CREATE TABLE IF NOT EXISTS inbox(consumer text, event_id uuid, PRIMARY KEY(consumer,event_id));
CREATE TABLE IF NOT EXISTS dead_letters(consumer text, stream_id text, payload text, error text, failed_at timestamptz DEFAULT now(), PRIMARY KEY(consumer,stream_id));

-- One autocommit transaction per SKU batch. Share a stock lock and one stock
-- update while retaining a hold and a versioned outbox event per acceptance.
CREATE OR REPLACE FUNCTION reserve_batch(
  p_store text, p_product text, p_aggregate text, p_ttl integer, p_requests jsonb
) RETURNS TABLE(attempt uuid, reservation_id uuid, outcome integer)
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  lock_id bigint;
  item record;
  prior holds%ROWTYPE;
  remaining integer;
  used integer := 0;
  revision bigint;
BEGIN
  -- Same lock namespace as nearest-store reservations. Sorting prevents
  -- cycles between overlapping batches. Locks expire at transaction end.
  FOR lock_id IN
    SELECT DISTINCT hashtextextended(k.buyer || k.request_key, 2)
    FROM jsonb_to_recordset(p_requests) AS k(buyer text, request_key text)
    WHERE k.request_key IS NOT NULL ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(lock_id);
  END LOOP;

  -- No stock lock or write for a sold-out row.
  SELECT s.on_hand-s.reserved, s.version INTO remaining, revision
  FROM stock s WHERE s.store_id=p_store AND s.product_id=p_product
    AND s.on_hand > s.reserved FOR UPDATE;
  IF NOT FOUND THEN remaining := 0; END IF;

  FOR item IN
    SELECT * FROM jsonb_to_recordset(p_requests)
      AS r(id uuid, buyer uuid, qty integer, request_key text, cid text)
  LOOP
    attempt := item.id;
    reservation_id := NULL;
    IF item.request_key IS NOT NULL THEN
      SELECT h.* INTO prior FROM holds h
      WHERE h.buyer=item.buyer AND h.request_key=item.request_key;
      IF FOUND THEN
        IF prior.destination IS NULL AND prior.store_id=p_store
          AND prior.product_id=p_product AND prior.qty=item.qty THEN
          reservation_id := prior.id;
          outcome := 200;
        ELSE
          outcome := 409;
        END IF;
        RETURN NEXT;
        CONTINUE;
      END IF;
    END IF;

    IF remaining < item.qty THEN
      outcome := 0;
      RETURN NEXT;
      CONTINUE;
    END IF;
    remaining := remaining - item.qty;
    used := used + item.qty;
    revision := revision + 1;
    INSERT INTO holds(id,buyer,store_id,product_id,qty,state,expires,cid,request_key)
    VALUES(item.id,item.buyer,p_store,p_product,item.qty,'ACTIVE',
      clock_timestamp()+p_ttl*interval '1 second',item.cid,item.request_key);
    INSERT INTO outbox(body) VALUES (jsonb_build_object(
      'event_id',gen_random_uuid(), 'type','InventoryReserved',
      'aggregate_key',p_aggregate, 'occurred_at',clock_timestamp(),
      'correlation_id',item.cid, 'data',jsonb_build_object(
        'store_id',p_store, 'product_id',p_product, 'available',remaining,
        'version',revision, 'reservation_id',item.id, 'qty',item.qty
      )
    ));
    reservation_id := item.id;
    outcome := 200;
    RETURN NEXT;
  END LOOP;
  IF used > 0 THEN
    UPDATE stock SET reserved=reserved+used, version=revision
    WHERE store_id=p_store AND product_id=p_product AND on_hand-reserved>=used;
    IF NOT FOUND THEN RAISE EXCEPTION 'Stock changed while locked'; END IF;
  END IF;
END;
$$;

-- Follow the same stock-before-hold lock order as callbacks and reseeds. A
-- second sweeper skips busy stock rows and retries them on its next pass.
CREATE OR REPLACE FUNCTION expire_batch() RETURNS bigint
LANGUAGE sql VOLATILE AS $$
  WITH due AS MATERIALIZED (
    SELECT id,store_id,product_id FROM holds
    WHERE state IN ('ACTIVE','CHECKOUT') AND expires<=now()
    ORDER BY expires,id LIMIT 256
  ), locked AS MATERIALIZED (
    SELECT s.store_id,s.product_id
    FROM stock s JOIN (SELECT DISTINCT store_id,product_id FROM due) d
      USING (store_id,product_id)
    ORDER BY s.store_id,s.product_id FOR UPDATE OF s SKIP LOCKED
  ), released AS (
    UPDATE holds h SET state='RELEASED'
    FROM due d JOIN locked l USING (store_id,product_id)
    WHERE h.id=d.id AND h.state IN ('ACTIVE','CHECKOUT') AND h.expires<=now()
    RETURNING h.id,h.store_id,h.product_id,h.qty,h.cid,h.expires
  ), totals AS (
    SELECT store_id,product_id,sum(qty)::int AS units,count(*) AS events
    FROM released GROUP BY store_id,product_id
  ), updated AS (
    UPDATE stock s SET reserved=s.reserved-t.units, version=s.version+t.events
    FROM totals t WHERE s.store_id=t.store_id AND s.product_id=t.product_id
    RETURNING s.store_id,s.product_id,s.on_hand-s.reserved-t.units AS before_available,
              s.version-t.events AS before_version
  ), snapshots AS (
    SELECT r.*, u.before_available + sum(r.qty) OVER sale AS available,
           u.before_version + row_number() OVER sale AS version
    FROM released r JOIN updated u USING (store_id,product_id)
    WINDOW sale AS (PARTITION BY r.store_id,r.product_id ORDER BY r.expires,r.id)
  ), emitted AS (
    INSERT INTO outbox(body)
    SELECT jsonb_build_object(
      'event_id',gen_random_uuid(), 'type','InventoryReleased',
      'aggregate_key',concat('[',to_json(store_id)::text,',',to_json(product_id)::text,']'),
      'occurred_at',clock_timestamp(), 'correlation_id',cid,
      'data',jsonb_build_object('store_id',store_id,'product_id',product_id,
        'reservation_id',id,'qty',qty,'reason','expired',
        'available',available,'version',version)
    ) FROM snapshots ORDER BY store_id,product_id,version
    RETURNING seq
  )
  SELECT count(*) FROM emitted
$$;
