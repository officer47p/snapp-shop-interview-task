BEGIN;

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "ProductType" AS ENUM ('DIGITAL', 'SUBSCRIPTION', 'PHYSICAL');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('PENDING_PAYMENT', 'PROCESSING', 'PAYMENT_FAILED', 'FULFILLMENT_FAILED', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ItemStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "JobKind" AS ENUM ('PAYMENT', 'DIGITAL', 'SUBSCRIPTION', 'PHYSICAL');

-- CreateEnum
CREATE TYPE "EventType" AS ENUM ('ORDER_CREATED', 'PAYMENT_STARTED', 'PAYMENT_SUCCEEDED', 'PAYMENT_FAILED', 'PAYMENT_TIMED_OUT', 'ITEM_STARTED', 'ITEM_SUCCEEDED', 'ITEM_FAILED', 'RETRY_SCHEDULED', 'SHIPMENT_CREATED', 'ORDER_COMPLETED', 'ORDER_FAILED', 'ORDER_CANCELLED');

-- CreateTable
CREATE TABLE "Product" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "type" "ProductType" NOT NULL,
    "priceMinor" BIGINT NOT NULL,
    "stock" INTEGER,
    "subscriptionDays" INTEGER,
    "digitalMetadata" JSONB,

    CONSTRAINT "Product_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Order" (
    "id" UUID NOT NULL,
    "customerId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'PENDING_PAYMENT',
    "totalMinor" BIGINT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderItem" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "type" "ProductType" NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPriceMinor" BIGINT NOT NULL,
    "subscriptionDays" INTEGER,
    "status" "ItemStatus" NOT NULL DEFAULT 'PENDING',
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "failureCode" TEXT,

    CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Payment" (
    "orderId" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "status" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
    "amountMinor" BIGINT NOT NULL,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "timeouts" INTEGER NOT NULL DEFAULT 0,
    "failureCode" TEXT,
    "chargedAt" TIMESTAMPTZ(3),

    CONSTRAINT "Payment_pkey" PRIMARY KEY ("orderId")
);

-- CreateTable
CREATE TABLE "Shipment" (
    "id" UUID NOT NULL,
    "itemId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Shipment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DigitalGrant" (
    "itemId" UUID NOT NULL,
    "grantedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DigitalGrant_pkey" PRIMARY KEY ("itemId")
);

-- CreateTable
CREATE TABLE "Subscription" (
    "customerId" TEXT NOT NULL,
    "productId" UUID NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Subscription_pkey" PRIMARY KEY ("customerId","productId")
);

-- CreateTable
CREATE TABLE "OrderEvent" (
    "id" BIGSERIAL NOT NULL,
    "orderId" UUID NOT NULL,
    "itemId" UUID,
    "type" "EventType" NOT NULL,
    "details" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Outbox" (
    "id" BIGSERIAL NOT NULL,
    "orderId" UUID NOT NULL,
    "itemId" UUID,
    "kind" "JobKind" NOT NULL,
    "attempt" INTEGER NOT NULL,
    "availableAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseUntil" TIMESTAMPTZ(3),
    "leaseToken" UUID,
    "publishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "Outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Order_createdAt_id_idx" ON "Order"("createdAt", "id");

-- CreateIndex
CREATE INDEX "Order_customerId_createdAt_id_idx" ON "Order"("customerId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "Order_status_createdAt_id_idx" ON "Order"("status", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Order_customerId_idempotencyKey_key" ON "Order"("customerId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "OrderItem_orderId_productId_key" ON "OrderItem"("orderId", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "Shipment_itemId_key" ON "Shipment"("itemId");

-- CreateIndex
CREATE INDEX "OrderEvent_orderId_id_idx" ON "OrderEvent"("orderId", "id");

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Shipment" ADD CONSTRAINT "Shipment_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "OrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalGrant" ADD CONSTRAINT "DigitalGrant_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "OrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderEvent" ADD CONSTRAINT "OrderEvent_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderEvent" ADD CONSTRAINT "OrderEvent_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "OrderItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Outbox" ADD CONSTRAINT "Outbox_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Domain checks that Prisma schema cannot express.
ALTER TABLE "Product"
  ADD CONSTRAINT product_nonnegative_price CHECK ("priceMinor" >= 0),
  ADD CONSTRAINT product_stock_by_type CHECK (
    (type = 'PHYSICAL' AND stock IS NOT NULL AND stock >= 0) OR
    (type <> 'PHYSICAL' AND stock IS NULL)
  ),
  ADD CONSTRAINT product_subscription_days_by_type CHECK (
    (type = 'SUBSCRIPTION' AND "subscriptionDays" IS NOT NULL AND "subscriptionDays" > 0) OR
    (type <> 'SUBSCRIPTION' AND "subscriptionDays" IS NULL)
  );

ALTER TABLE "Order"
  ADD CONSTRAINT order_nonnegative_total CHECK ("totalMinor" >= 0);

ALTER TABLE "OrderItem"
  ADD CONSTRAINT order_item_positive_quantity CHECK (quantity > 0),
  ADD CONSTRAINT order_item_digital_quantity CHECK (type <> 'DIGITAL' OR quantity = 1),
  ADD CONSTRAINT order_item_nonnegative_price CHECK ("unitPriceMinor" >= 0),
  ADD CONSTRAINT order_item_positive_attempt CHECK (attempt > 0),
  ADD CONSTRAINT order_item_subscription_days_by_type CHECK (
    (type = 'SUBSCRIPTION' AND "subscriptionDays" IS NOT NULL AND "subscriptionDays" > 0) OR
    (type <> 'SUBSCRIPTION' AND "subscriptionDays" IS NULL)
  );

ALTER TABLE "Payment"
  ADD CONSTRAINT payment_nonnegative_amount CHECK ("amountMinor" >= 0),
  ADD CONSTRAINT payment_valid_attempt CHECK (attempt > 0 AND timeouts >= 0 AND timeouts <= attempt),
  ADD CONSTRAINT payment_charged_at_when_succeeded CHECK ((status = 'SUCCEEDED') = ("chargedAt" IS NOT NULL));

ALTER TABLE "Outbox"
  ADD CONSTRAINT outbox_positive_attempt CHECK (attempt > 0),
  ADD CONSTRAINT outbox_target_by_kind CHECK ((kind = 'PAYMENT') = ("itemId" IS NULL)),
  ADD CONSTRAINT outbox_lease_pair CHECK (("leaseToken" IS NULL) = ("leaseUntil" IS NULL)),
  ADD CONSTRAINT outbox_published_without_lease CHECK ("publishedAt" IS NULL OR "leaseToken" IS NULL);

CREATE INDEX outbox_unpublished_by_availability ON "Outbox" ("availableAt", id)
WHERE "publishedAt" IS NULL;

COMMIT;
