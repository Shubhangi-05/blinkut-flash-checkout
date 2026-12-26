# Blinkut festival checkout

A Node.js checkout for a flash sale across 500 stores. A customer can reserve stock for five minutes. Checkout starts a payment and returns immediately. The order becomes **CONFIRMED** only after inventory has consumed the hold. Late payment success is compensated with a mock refund.

[API contract](docs/openapi.json) · [Event schema](docs/events.schema.json) · [3,000 RPS testing](docs/capacity.md) · [Initial baseline](docs/results.md) · [Recovery and walkthrough](docs/operations.md)

## Run locally

The [competition walkthrough](docs/walkthrough.md) includes a demo, evidence and likely interview questions. The [load report](docs/capacity.md) separates the Google Cloud measurement from GitHub Actions and local runs.

Use Node.js 22 or newer and Docker Desktop with Linux containers and Compose v2. Run the initialization command once in a fresh clone. Set PAYMENT_SECRET in your local environment before initialization when using the competition's evaluator. Keep the generated .env private.

```sh
node scripts/init-env.mjs
docker compose build migrate
docker compose up -d
docker compose ps
docker compose exec -T inventory node src/festival.js
```

The migration builds the shared Node 22 image. Each service runs its own process and connection pool. A successful migration exits with code 0. Open the [API health check](http://127.0.0.1:8000/health), [OpenAPI JSON](http://127.0.0.1:8000/openapi.json) and [operations dashboard](http://127.0.0.1:8010). The dashboard polls every three seconds. For the festival dataset run `docker compose exec -T inventory node src/festival.js`. The command inserts five units per store and product and skips existing pairs. Query `/api/stores/festival-1/products` as the projection catches up.

### Storefront and deployment

Open [the storefront](http://127.0.0.1:8000/) after seeding. Select a store, search products, choose a quantity and reserve. The ₹1 price represents 100 mock minor units. No real payment is made. The optional nearest-store action uses the selected store as the origin on the synthetic festival grid. A reservation covers one product and quantity. Each browser tab keeps its guest token, saved products and order history in session storage. The guest endpoint is available only with evaluation mode enabled. It issues a demo buyer token without touching inventory. Never use this deployment for real commerce.

For the existing Debian VM running the project with the original single-site Caddy configuration, run `git pull --ff-only` and `bash scripts/publish-storefront.sh YOUR_HOSTNAME` in the project directory. The update briefly restarts gateway, inventory and ops and preserves database volumes. It checks the storefront and seeds only absent festival inventory. It validates and backs up Caddy before adding the homepage and /shop/* paths to the public matcher. Custom proxies should forward only /, /shop/*, /api/*, /health and /openapi.json to the gateway. Keep port 8010 private. Verify the public URL from another network.

### Make a purchase in PowerShell

```powershell
$base = 'http://127.0.0.1:8000/api'
$body = '{"store_id":"s1","product_id":"p1","stock":10,"users":2}'
$seed = Invoke-RestMethod "$base/eval/setup" -Method Post -ContentType application/json -Body $body
$headers = @{Authorization="Bearer $($seed.users[0].token)"}
$cart = '{"store_id":"s1","product_id":"p1","qty":1}'
$hold = Invoke-RestMethod "$base/cart/reserve" -Method Post -Headers $headers -ContentType application/json -Body $cart
$headers['Idempotency-Key'] = [guid]::NewGuid().ToString()
$order = Invoke-RestMethod "$base/checkout" -Method Post -Headers $headers -ContentType application/json -Body ($hold | ConvertTo-Json)
Start-Sleep -Seconds 4
Invoke-RestMethod "$base/orders/$($order.id)" -Headers $headers
Invoke-RestMethod "$base/stores/s1/products"
Invoke-RestMethod "$base/stores/s1/restock"
```

The mock provider waits about two seconds and declines 5% by default. Poll again if the status is PAYMENT_PENDING. To reproduce a decline or success set PAYMENT_FAILURE_RATE to 1 or 0 in .env and run `docker compose up -d provider`. A retry uses the same key and request body. Reusing a key with a different reservation returns 409. A reservation also supports an optional Idempotency-Key.

### Choose the closest store

The festival seed uses a synthetic grid of coordinates. For custom stores include numeric `lat` and `lon` together when seeding. Send a bearer token and `{"lat":28.501,"lon":77,"product_id":"hot-1","qty":1}` to `POST /api/cart/reserve-nearest`. Inventory selects the closest located store with sufficient stock using great-circle distance. The response includes store_id and reservation_id. Checkout uses the same contract as a fixed-store order. This model uses straight-line distance and does not predict road travel time.

For Kubernetes deployment see the [Helm chart](deploy/README.md).

### Evaluation settings

Compose binds the API and dashboard to loopback. EVAL_ENABLED=true permits unauthenticated test resets for one SKU and issues bearer tokens valid for 24 hours. A reset cancels outstanding holds on that pair. Each load run generates a new store. Supply the evaluator-provided PAYMENT_SECRET in the local .env or the hosting secret manager. Send JSON `{"order_id":"…","status":"succeeded"}` or `failed` with `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, t + "." + raw body)>`. The timestamp tolerance is five minutes. The template contains empty credential fields. The initialization command generates random credentials once and refuses to overwrite an existing .env. For a persistent database, keep its existing credentials or rotate the database role at the same time. For a separate non-evaluation environment disable setup and replace the shared secrets and database credentials before exposing services.

## Service boundaries

```mermaid
flowchart LR
  Buyer --> Gateway
  Gateway --> Catalog
  Gateway --> Inventory
  Gateway --> Checkout
  Checkout -->|claim and settle| Inventory
  Inventory -->|stock and outbox| PG[(PostgreSQL)]
  Checkout -->|orders and outbox| PG
  Expiry --> PG
  PG --> Relay --> Streams[(Redis Streams)]
  Streams --> Projector --> Products[(Catalog projection)]
  Products --> Catalog
  Streams --> Provider -->|signed callback| Checkout
  Streams --> Checkout
  Streams --> Notifications
```

| Process | Owns and does |
| --- | --- |
| gateway | Forwards the public API and preserves raw webhook bytes and correlation IDs |
| inventory, expiry | Own stock and holds, queue admission, reset, confirm, release and sweep |
| checkout | Own orders and user-scoped keys, coordinate payment, compensate and reconcile |
| provider | Persist one mock payment outcome, retry signed callbacks and record refunds |
| relay | Publish committed events in order to Redis Streams |
| projector, catalog | Maintain and serve the read model and hourly sales with a two-second cache |
| notifications | Deliver terminal order messages to a durable mock inbox, one per order |
| ops | Scrape RED metrics, display service health and investigate a selected minute |

PostgreSQL is shared infrastructure. Table ownership is enforced by application boundaries, with one local database role. Inventory and checkout communicate via authenticated HTTP and events. The read service never calls inventory. Redis also hosts the admission queue, cache and recent operational evidence.

## Verify

Before committing, run `node scripts/check-credentials.mjs` after staging. It checks the Git index for private environment files, filled template fields and common credential literals. CI runs the same check. Review the staged diff for other sensitive content.

```sh
docker compose exec -T checkout npm test
node test/ops.js
node test/chaos.js
docker compose run --rm k6
docker compose run --rm -e MODE=checkout -e STOCK=12 -e VUS=8 -e ATTEMPTS=24 k6
```

The suite uses temporary store IDs. Its expiry case moves only its own test holds into the past. The chaos drill requires Node 22 or newer on the host. It stops the projector, seeds while it is down and waits for the projection after restart. Stop services with `docker compose down`. Named volumes retain the data.
