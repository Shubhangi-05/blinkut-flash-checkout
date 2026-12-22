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
