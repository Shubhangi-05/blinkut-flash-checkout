# Deployment measurements

Recorded 22 December 2026. The local deployment ran on Docker Desktop for Windows with Linux containers, one instance of each Node.js role, PostgreSQL 16 and Redis 7. The load generator ran on the same machine. These closed-loop runs do not establish capacity at 3,000 requests per second. Frequent 429 responses and time spent synchronously waiting on the inventory row are reasons to keep tuning admission and throughput.

## Reproduce

```sh
docker compose run --rm k6
docker compose run --rm -e MODE=checkout -e STOCK=12 -e VUS=8 -e ATTEMPTS=24 k6
```

Each run seeds a distinct store and one SKU with unit quantities. A 429 causes the virtual user to sleep for one second. A checkout polls at half-second intervals. k6 counts all HTTP calls including setup and order polls in requests per second. The p95 is the 95th percentile of individual API calls excluding setup, not the time from reservation to delivery. The raw failure rate includes expected sellouts and throttling. Unexpected failures include unexpected response codes, malformed successful responses and missing retry headers. Oversell is excess successful holds over stock for the short reservation-only run, and excess confirmed units over stock for checkout, where failed holds can be reused.

| Environment and scenario | HTTP requests | Requests/s | p95 ms | Unexpected errors | Raw HTTP failures | Oversold units |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Local reserve | 501 | 31.65 | 1369.93 | 0% | 89.82% | 0 |
| Local checkout | 106 | 11.58 | 1128.43 | 0% | 10.38% | 0 |
| GitHub reserve | 501 | 60.90 | 67.82 | 0% | 89.82% | 0 |
| GitHub checkout | 103 | 20.08 | 34.10 | 0% | 10.68% | 0 |

- Local reserve used 40 virtual users with 500 attempts for 50 units. The API accepted 50, returned 409 for 114 and sent 336 to the waiting room or rate limiter.
- Local checkout used eight virtual users with 24 attempts for 12 units. The API accepted 13, declined one payment, confirmed 12 and returned 11 sellouts. None were throttled.
- [GitHub Actions run 51134562648](https://github.com/Shubhangi-05/blinkut-flash-checkout/actions/runs/51134562648) used the same two profiles. Reserve produced 50 accepted, 130 sold out and 320 shed. Checkout produced 13 accepted, one declined, 12 confirmed and 11 sold out. The provider's default decline probability is 5%, so exact counts can differ.
- The reservation run and the linked workflow used the default k6 shared iterations executor. After k6 reported an ignored top-level duration option, the script explicitly sets the same executor with a 120-second scenario limit.

## Other checks

After the local runs, PostgreSQL showed 12 confirmed units, one decline, zero outstanding holds, zero pending orders and zero remaining units for the checkout store. All 50 reservation-only holds subsequently expired and the full 50 units were available again. The k6 counter named declined counts all FAILED responses. The local database confirmed the failure reason for this run.

The separate festival seed inserted 10,000 stock rows and 50,000 units. The original consumer processed just 2,557 rows by the first inspection. This prompted a change to apply batches of up to 128 events per transaction. The deployment workflow now checks both projection totals on a clean database. The small k6 profiles above predate this batching change.

The local Node suite passed five tests including 80 concurrent customers for 10 units, access control, duplicate checkout and payment callbacks, compensation, automatic payment and notification delivery, expiry and nearest-store fallback. The dashboard saw all nine other roles. The MCP probe issued a single invalid checkout, retrieved an increment from zero to one HTTP error for the selected minute and matched the logged correlation ID. The linked CI run also killed the projector, wrote a new seed during the outage, restarted the projector and observed the queued stock in the catalog. The drill exercises a consumer outage. It does not force a crash between a database commit and a stream acknowledgment.
