# Architecture and correctness

## Runtime architecture

The HTTP API and worker are separate processes built from one repository. A worker replica runs the outbox relay and one RabbitMQ consumer for each queue. Every consumer dispatches to a local payment or fulfillment function and commits the result to PostgreSQL.

```mermaid
flowchart LR
    Client["API client"] --> API["NestJS HTTP API"]
    API -->|validate, read, and commit| DB[("PostgreSQL")]
    API <-->|catalog cache and write limits| Redis[("Redis")]
    Relay["Outbox relay"] <-->|claim leases and mark confirmed| DB
    Relay <-->|short claim lock| Redis
    Relay -->|persistent publish and broker confirm| Rabbit["RabbitMQ"]
    Rabbit --> Payment["Payment"]
    Rabbit --> Digital["Digital access"]
    Rabbit --> Subscription["Subscription"]
    Rabbit --> Physical["Inventory and shipment"]
    Rabbit --> Invalid["Invalid message queue"]
    Payment -->|charge and enqueue paid items| DB
    Digital -->|grant access| DB
    Subscription -->|extend entitlement| DB
    Physical -->|reserve stock and create shipment| DB
```

## Entity relationships and ownership

```mermaid
erDiagram
    PRODUCT ||--o{ ORDER_ITEM : "priced from"
    PRODUCT ||--o{ SUBSCRIPTION : "defines"
    ORDER ||--|{ ORDER_ITEM : "contains"
    ORDER ||--|| PAYMENT : "creates"
    ORDER ||--o{ ORDER_EVENT : "records"
    ORDER ||--o{ OUTBOX : "enqueues"
    ORDER_ITEM |o--o{ ORDER_EVENT : "can be the subject of"
    ORDER_ITEM ||--o| SHIPMENT : "can create"
    ORDER_ITEM ||--o| DIGITAL_GRANT : "can create"
```

- **Order and items.** The API creates an order, its lines, and the initial payment together. The unique `(customerId, idempotencyKey)` constraint protects creation and one line per product is enforced by `(orderId, productId)`. Price, type, and subscription duration are snapshotted. Values are PostgreSQL `BIGINT` in USD cents and TypeScript `bigint` until serialization. Products are seeded and have type-dependent stock or subscription duration constraints.
- **Payment and fulfillment.** The payment primary key is its order ID. Under the order lock, the only path to a successful charge transitions the pending payment once and sets `chargedAt`. Unique item IDs protect digital grants and shipments. Subscription ownership uses `(customerId, productId)` and the duration is added with a single upsert. Physical reservation is recorded by the stock decrement and its item-linked shipment, committed together.
- **History and outbox.** The append-only event history has an `(orderId, id)` index and optional item reference. Each outbox message carries its order ID, job kind, optional item ID, and attempt. The partial outbox index scans available unpublished rows. The order list has indexes for chronological reads with either customer or status filtering.
- **State.** Items start `PENDING` and become `COMPLETED`, `FAILED`, or `CANCELLED`. The start event and the result commit together because the simulated handler runs inside one short transaction. Pending items in a payment-failed order have no fulfillment jobs until a payment succeeds.

## Order lifecycle

```mermaid
stateDiagram-v2
    [*] --> PENDING_PAYMENT
    PENDING_PAYMENT --> PENDING_PAYMENT : timeout with retries available
    PENDING_PAYMENT --> PAYMENT_FAILED : decline or repeated timeout
    PENDING_PAYMENT --> CANCELLED : cancel wins the order lock
    PAYMENT_FAILED --> PENDING_PAYMENT : retry with a new reference
    PENDING_PAYMENT --> PROCESSING : payment committed
    PROCESSING --> FULFILLMENT_FAILED : all items settled, at least one failed
    PROCESSING --> COMPLETED : all items completed
    FULFILLMENT_FAILED --> PROCESSING : retry failed items
    COMPLETED --> [*]
    CANCELLED --> [*]
```

## Submission and processing sequence

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant P as PostgreSQL
    participant R as Outbox relay
    participant Q as RabbitMQ
    participant W as Worker

    C->>A: POST /orders with Idempotency-Key
    A->>P: Commit order, items, payment, event, and payment job
    P-->>A: Commit
    A-->>C: 202 with ID and status
    R->>P: Claim due payment job with a lease
    R->>Q: Publish persistent payment job
    Q-->>R: Publisher confirm
    R->>P: Mark the job published if lease token still matches
    Q->>W: Deliver payment job
    W->>P: Lock order, record charge, and enqueue item jobs in one transaction
    P-->>W: Commit
    W-->>Q: Acknowledge payment job
    loop Each paid item
        R->>P: Claim due item job
        R->>Q: Publish to the queue for its type
        Q-->>R: Publisher confirm
        R->>P: Mark the job published
        Q->>W: Deliver item job
        W->>P: Lock order, fulfill item, and derive order status
        P-->>W: Commit
        W-->>Q: Acknowledge item job
    end
    C->>A: GET /orders/:id
    A->>P: Read one committed snapshot
    A-->>C: Order, payment, and item results
```

## SQL and locking

The workers and retry and cancellation commands lock the parent order row first. This serializes transitions for one order, including two items from different queues. Other orders run concurrently. Physical fulfillment touches one product row per transaction, and subscription fulfillment touches one customer-product row per transaction. Those locks cover database work only. Read Committed gives each statement a fresh view and rechecks the stock predicate after a competing update. [PostgreSQL transaction isolation](https://www.postgresql.org/docs/17/transaction-iso.html)

### Create an order idempotently

```sql
BEGIN;
-- Look up a committed replay, otherwise validate products and calculate total.
INSERT INTO "Order" (...)
VALUES (...)
ON CONFLICT ("customerId", "idempotencyKey") DO NOTHING
RETURNING id, status;
-- Empty result: read the winning row in a new statement and compare requestHash.
-- Successful insert: write items, pending payment, ORDER_CREATED, and payment outbox job.
COMMIT;
```

The hash covers the payment reference and sorted product ID and quantity pairs. The unique index arbitrates concurrent inserts. An identical request returns the winner and a changed request receives 409.

### Reserve physical inventory

```sql
UPDATE "Product"
SET stock = stock - :quantity
WHERE id = :product_id AND type = 'PHYSICAL' AND stock >= :quantity;
```

One updated row permits the shipment insert. Zero rows fail the item with `OUT_OF_STOCK`. The stock guard and database check constraint prevent negative inventory, and the shipment and stock change either commit or roll back together.

### Claim and complete an item

```text
BEGIN
SELECT order WHERE id = job.orderId FOR UPDATE
If order is not PROCESSING, finish with no changes
Read item by (job.itemId, job.orderId)
If item is not PENDING or its attempt or type differs from the job, finish with no changes
Write ITEM_STARTED
Apply its fulfillment effect and record the result
Derive order status while still holding the same order lock
COMMIT
ACK delivery
```

The order lock is the claim. Payment uses the same lock with the pending state and payment attempt. Every retry advances the attempt number, so older deliveries cannot act on newer work. The subscription upsert adds purchased days to the later of current expiry and PostgreSQL's statement timestamp, preserving concurrent extensions from different orders.

### Derive the final order status

```text
Read the statuses of all items for the locked order
If any item is PENDING, keep PROCESSING
Otherwise, if any item is FAILED, write FULFILLMENT_FAILED and ORDER_FAILED
Otherwise write COMPLETED and ORDER_COMPLETED
Commit with the item mutation and audit events
```

Cancellation uses the same lock and is allowed while payment is pending, including between automatic timeout attempts. If payment commits first, cancellation returns 409. If cancellation commits first, pending payment and items become cancelled and delayed jobs have no effect.

## Delivery and failure recovery

```mermaid
sequenceDiagram
    participant P as PostgreSQL
    participant Q as RabbitMQ
    participant W as Worker
    Q->>W: Deliver job for attempt n
    W->>P: Commit effect and state for attempt n
    P-->>W: Commit
    Note over W,Q: Worker exits before acknowledgement
    Q->>W: Redeliver job to an available replica
    W->>P: Lock order and check state and attempt
    P-->>W: Job already committed, no new effect
    W-->>Q: Acknowledge duplicate
```

| Scenario | Result |
| --- | --- |
| Worker exits before its transaction commits | PostgreSQL rolls back the effect. RabbitMQ redelivers the unacknowledged message. |
| Worker exits after commit and before ACK | Redelivery checks the state and attempt under the order lock and acknowledges the job without a second effect. |
| Relay exits before recording publication | The lease expires after 20 seconds. Another relay can publish the job again. This also covers a lost publisher confirm. |
| RabbitMQ is temporarily unavailable | The API still commits the order and outbox job. The relay reconnects and resumes. Messages are marked published after a confirm and only if RabbitMQ routed them. |
| PostgreSQL is temporarily unavailable | API readiness fails. Callers retry submissions with the same idempotency key after recovery. Workers requeue failed transactions after a short pause. |
| Redis is temporarily unavailable | Writes skip throttling, catalog reads use PostgreSQL, and relay claims use PostgreSQL row leases. |
| Payment times out or is declined | Timeouts schedule two retries after 1 and 3 seconds. A third timeout or immediate decline leaves the order `PAYMENT_FAILED`. The simulator times out before a charge. |
| One item fails after another succeeds | Other items continue. Successful effects and the single charge remain. Manual retry reschedules failed items only. There is no automatic refund, entitlement revocation, or stock release. |
| Malformed message | The consumer rejects it to the invalid-message queue. A syntactically valid stale delivery is acknowledged after a state check. |

The relay claims up to 24 due rows with `FOR UPDATE SKIP LOCKED`, commits their lease, publishes outside the transaction, and marks confirmed rows using the lease token. Redis uses a one-second tokenized claim lock to cut down competing scans. SQL leases and token checks are authoritative if Redis is unavailable or the lock expires. RabbitMQ uses durable quorum queues, persistent messages, publisher confirms, and manual consumer acknowledgements. Valid jobs have no broker delivery limit during an infrastructure outage. [RabbitMQ publisher confirms and acknowledgements](https://www.rabbitmq.com/docs/confirms)

## Operations and trade-offs

- Use `/health/live` for liveness and `/health/ready` for PostgreSQL readiness. Redis status is informational. A RabbitMQ outage affects processing latency while the API continues accepting orders.
- Scrape `/metrics` for ready outbox depth and age. Check broker queue depth, consumer count, and `orders.invalid.v1` in RabbitMQ. Worker JSON logs include connection failures and the order, job kind, and attempt for transaction failures. The message carries the order ID as its correlation ID. Follow individual transitions via the order event endpoint.
- API and worker instances can scale independently. Per-consumer prefetch and the database pool bound in-flight work. The order lock trades per-order parallelism for short, easy-to-audit transactions. Hot inventory rows serialize across orders by design. The Compose broker is a single node for development. Load limits and production quorum sizing depend on deployment measurements.
- Published outbox rows and event history remain available for diagnosis. A production deployment needs a retention policy and alerts for outbox age, broker backlog, and repeated transaction failures. The demo has no automated archive, production authentication, or distributed trace collector.
- Real payment or shipping calls would need provider idempotency keys and reconciliation of ambiguous outcomes. The local processors make effects atomic by keeping them inside PostgreSQL.
