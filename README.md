# Distributed order processing

A NestJS API accepts orders for digital products, subscriptions, and physical goods. A separate NestJS worker simulates payment and routes paid items through RabbitMQ. PostgreSQL owns orders, inventory, fulfillment, event history, and pending messages. Redis provides a short catalog cache, write throttling, and a short-lived lock that reduces relay contention.

- [Architecture, data model, locking, and failure recovery](docs/design.md)
- [HTTP API and request examples](docs/api.md)

## Local development

Use Node.js 24 and Docker with the Compose plugin.

```sh
nvm use
cp .env.example .env
npm ci
docker compose up -d --wait
npm run db:deploy
npm run build
npm run db:seed
npm run dev
```

The API runs at `http://localhost:3000`. The watcher recompiles TypeScript and restarts the API and worker together. The build generates the Prisma client under `src/generated`, which Git ignores. The seed can run again without changing existing prices or restoring consumed stock. RabbitMQ's local dashboard is at `http://localhost:15678` with username and password `orders`.

Submit a mixed order using the seeded product IDs.

```sh
curl -sS http://localhost:3000/orders \
  -H 'Content-Type: application/json' \
  -H "Idempotency-Key: demo-$(date +%s)" \
  -d '{
    "customerId": "demo-customer",
    "paymentReference": "OK",
    "items": [
      {"productId": "00000000-0000-4000-8000-000000000001", "quantity": 1},
      {"productId": "00000000-0000-4000-8000-000000000002", "quantity": 1},
      {"productId": "00000000-0000-4000-8000-000000000003", "quantity": 1}
    ]
  }'
```

Copy the returned ID. The first request returns HTTP 202. The status and event history show payment and item fulfillment as the worker commits them.

```sh
ORDER_ID=replace-with-the-returned-id
curl -sS "http://localhost:3000/orders/$ORDER_ID"
curl -sS "http://localhost:3000/orders/$ORDER_ID/events"
```

Run `npm run start:api` and `npm run start:worker` in separate terminals to use the compiled build without the watcher. To change the schema, edit [schema.prisma](prisma/schema.prisma), run `npx prisma migrate dev --name <change>` against the development database, and review the generated SQL alongside any domain constraints in the existing migrations.

## How to read the code

| Start here | Responsibility |
| --- | --- |
| [src/main.ts](src/main.ts), [src/app.module.ts](src/app.module.ts) | HTTP bootstrap, validation, JSON logging, and dependency wiring |
| [orders.controller.ts](src/orders/orders.controller.ts), [orders.service.ts](src/orders/orders.service.ts) | Create and read orders, enforce request idempotency, and submit retry or cancellation commands |
| [order-state.ts](src/orders/order-state.ts) | Shared order lock, event writes, and transactional job creation |
| [src/worker.ts](src/worker.ts), [outbox-relay.ts](src/processing/outbox-relay.ts), [rabbit.ts](src/processing/rabbit.ts) | Worker bootstrap, outbox leases, confirmed publication, and consumer acknowledgements |
| [process-jobs.ts](src/processing/process-jobs.ts), [payment.ts](src/processing/payment.ts), [fulfillment.ts](src/processing/fulfillment.ts) | Payment simulation, item transactions, and fulfillment-specific side effects |
| [schema.prisma](prisma/schema.prisma), [migrations](prisma/migrations) | Relationships, state enums, indexes, and SQL constraints |
| [redis.ts](src/infra/redis.ts), [health.controller.ts](src/health.controller.ts) | Redis fallback behavior, health probes, and outbox metrics |

## Test and CI

The integration suite creates its own fixtures and starts real API and worker processes against an isolated Compose stack. It covers concurrent request idempotency, redelivery of committed jobs, subscription extension, inventory contention, partial fulfillment and retry, cancellation, bounded payment failures, and Redis fallback.

```sh
cp .env.test.example .env.test
docker compose --env-file .env.test -p orders-test up -d --wait
npm run db:test:deploy
npm test
docker compose --env-file .env.test -p orders-test down -v
```

The last command removes only the isolated test volumes. [GitHub Actions](.github/workflows/ci.yml) runs the same migration and test commands on pull requests and pushes to `main`.

## Operating assumptions

The demo uses a single currency, USD, and stores integer cents. Payment, digital access, subscription, and shipment effects are local database records. Payment timeouts are simulated before a charge is written. Customers and payment references are supplied by the caller. Authentication, real payment reconciliation, refunds, and carrier integration sit outside the demo. Treat the Compose ports, credentials, and unprotected API as local development defaults.
