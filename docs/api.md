# HTTP API

Development base URL is `http://localhost:3000`. Send JSON to routes that accept a body. Money is expressed as decimal strings in USD cents. Event IDs are also strings.

| Method and path | Success | Behavior |
| --- | --- | --- |
| `GET /products` | 200 | Seeded products with type, price, current or recently cached physical stock, subscription days, and optional digital metadata |
| `POST /orders` | 202 | Accept an order and return its ID and status |
| `GET /orders/:id` | 200 | Order, payment, and items with shipment or digital grant where applicable |
| `GET /orders` | 200 | Newest orders first, optional `customerId`, `status`, `limit`, and `after` |
| `GET /orders/:id/events` | 200 | Chronological event history, optional `limit` and `after` |
| `POST /orders/:id/retry` | 202 | Retry failed payment with a new reference or reschedule all failed fulfillment items |
| `POST /orders/:id/items/:itemId/retry` | 202 | Retry one failed item |
| `POST /orders/:id/cancel` | 200 | Cancel a pending-payment order |
| `GET /health/live` | 200 | API process responds |
| `GET /health/ready` | 200 or 503 | PostgreSQL connectivity and Redis connection status |
| `GET /metrics` | 200 | Prometheus text for the ready outbox backlog and its oldest job age |

## Create an order

Set `Idempotency-Key` on each logical submission. Reuse it for transport retries. The pair of customer ID and key identifies the request. Replaying a matching request returns the same order ID with its current status. Changing the items, quantities, or payment reference under that key returns HTTP 409. Line ordering has no effect on a replay.

```http
POST /orders
Content-Type: application/json
Idempotency-Key: customer-checkout-13
```

```json
{
  "customerId": "demo-customer",
  "paymentReference": "OK",
  "items": [
    {"productId": "00000000-0000-4000-8000-000000000003", "quantity": 2}
  ]
}
```

```json
{
  "id": "be913a95-3165-4922-80f3-2b89e8cd3460",
  "status": "PENDING_PAYMENT"
}
```

The body accepts 1–50 distinct product IDs with integer quantities of 1–100. Digital products require quantity 1. The server reads prices and product types from PostgreSQL and snapshots them on the order. Identifiers and payment references can be 1–128 characters, start with a letter or digit, and contain letters, digits, or `_.:@-`. The demo never needs card or bank data.

## Read orders and events

Order and event collections both return `{ "data": [...], "nextCursor": ... }`. Use the returned cursor as `after` on the next request, with the same filters. A null cursor marks the end. `limit` defaults to 20 and can range from 1 to 100. Order cursors are order UUIDs and event cursors are event IDs. Order status filters accept `PENDING_PAYMENT`, `PROCESSING`, `PAYMENT_FAILED`, `FULFILLMENT_FAILED`, `COMPLETED`, or `CANCELLED`.

Order items have a status, attempt number, and optional failure code. Each order detail response reads a single PostgreSQL snapshot. The history includes timestamps, affected item IDs, attempt numbers, and failure details where applicable.

## Retry and cancel

- To retry a `PAYMENT_FAILED` order, POST `{"paymentReference":"OK-RETRY"}` to `/orders/:id/retry`. Use a reference different from the last one.
- To retry every failed item in a `FULFILLMENT_FAILED` order, send an empty body or `{}` to the same route.
- To retry a specific failed item, POST to its retry route without a body. This works even if other items in the same order are still processing.
- To cancel while the order is `PENDING_PAYMENT`, POST to its cancel route without a body. Repeating a completed cancellation returns `CANCELLED`. Cancellation conflicts once payment has succeeded.

Payment references containing `FAIL` simulate a decline. `TIMEOUT_ONCE` times out on the first attempt for the current reference and succeeds on the next. Other references containing `TIMEOUT` time out on all three automatic attempts. Matching is case-insensitive, with `FAIL` taking precedence. A physical item with insufficient stock fails with `OUT_OF_STOCK` and can be retried after stock is replenished.

Invalid inputs return 400, unknown order or item IDs return 404, and invalid state transitions return 409. With Redis available, order writes share a limit of 120 valid requests per 60 seconds per connecting IP. Exceeding it returns 429. If a submission loses its response or encounters an unexpected server error, retry it with the original idempotency key.
