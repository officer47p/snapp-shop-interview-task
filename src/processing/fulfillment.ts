import { OrderItem, Prisma } from '../generated/prisma/client';
import { recordEvent } from '../orders/order-state';

export async function grantDigitalAccess(tx: Prisma.TransactionClient, item: OrderItem) {
  await tx.digitalGrant.create({ data: { itemId: item.id } });
}

export async function extendSubscription(
  tx: Prisma.TransactionClient,
  item: OrderItem,
  customerId: string,
) {
  if (item.subscriptionDays === null) throw new Error('Subscription duration is missing');
  const days = item.subscriptionDays * item.quantity;
  await tx.$executeRaw`
    INSERT INTO "Subscription" ("customerId", "productId", "expiresAt")
    VALUES (${customerId}, ${item.productId}::uuid, statement_timestamp() + ${days} * interval '24 hours')
    ON CONFLICT ("customerId", "productId") DO UPDATE
    SET "expiresAt" = GREATEST("Subscription"."expiresAt", statement_timestamp()) + ${days} * interval '24 hours'
  `;
}

export async function reserveAndShip(tx: Prisma.TransactionClient, item: OrderItem) {
  const { count } = await tx.product.updateMany({
    where: { id: item.productId, type: 'PHYSICAL', stock: { gte: item.quantity } },
    data: { stock: { decrement: item.quantity } },
  });
  if (count === 0) return 'OUT_OF_STOCK';

  const shipment = await tx.shipment.create({ data: { itemId: item.id } });
  await recordEvent(tx, item.orderId, 'SHIPMENT_CREATED', {
    itemId: item.id,
    details: { shipmentId: shipment.id },
  });
  return null;
}
