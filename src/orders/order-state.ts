import { EventType, JobKind, OrderStatus, Prisma } from '../generated/prisma/client';

export type Job = {
  orderId: string;
  kind: JobKind;
  itemId: string | null;
  attempt: number;
};

type LockedOrder = {
  id: string;
  customerId: string;
  status: OrderStatus;
};

export async function lockOrder(tx: Prisma.TransactionClient, orderId: string) {
  const [order] = await tx.$queryRaw<LockedOrder[]>`
    SELECT id, "customerId", status FROM "Order"
    WHERE id = ${orderId}::uuid FOR UPDATE
  `;
  return order;
}

export function recordEvent(
  tx: Prisma.TransactionClient,
  orderId: string,
  type: EventType,
  options: { itemId?: string; details?: Prisma.InputJsonObject } = {},
) {
  return tx.orderEvent.create({ data: { orderId, type, ...options } });
}

export function enqueue(tx: Prisma.TransactionClient, job: Job, delayMs = 0) {
  return tx.outbox.create({
    data: {
      ...job,
      availableAt: delayMs > 0 ? new Date(Date.now() + delayMs) : undefined,
    },
  });
}
