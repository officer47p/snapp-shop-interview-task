import { createHash, randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { OrderItem, OrderStatus, Prisma } from '../generated/prisma/client';
import { Database } from '../infra/database';
import { CreateOrderDto, ListEventsDto, ListOrdersDto, RetryOrderDto } from './order.dto';
import { enqueue, lockOrder, recordEvent } from './order-state';

const maxDatabaseBigInt = 9_223_372_036_854_775_807n;

@Injectable()
export class OrdersService {
  constructor(private readonly db: Database) {}

  async create(input: CreateOrderDto, idempotencyKey: string) {
    const lines = input.items
      .map(({ productId, quantity }) => ({ productId: productId.toLowerCase(), quantity }))
      .sort((left, right) => left.productId.localeCompare(right.productId));
    if (new Set(lines.map(({ productId }) => productId)).size !== lines.length) {
      throw new BadRequestException('Each product must appear once');
    }

    const requestHash = createHash('sha256')
      .update(JSON.stringify({ paymentReference: input.paymentReference, lines }))
      .digest('hex');
    const orderKey = { customerId: input.customerId, idempotencyKey };
    const findExisting = (tx: Prisma.TransactionClient) => tx.order.findUnique({
      where: { customerId_idempotencyKey: orderKey },
      select: { id: true, status: true, requestHash: true },
    });

    return this.db.$transaction(async (tx) => {
      const existing = await findExisting(tx);
      if (existing) return this.replay(existing, requestHash);

      const products = await tx.product.findMany({
        where: { id: { in: lines.map(({ productId }) => productId) } },
      });
      const productsById = new Map(products.map((product) => [product.id, product]));
      const items = lines.map((line) => {
        const product = productsById.get(line.productId);
        if (!product) throw new BadRequestException(`Unknown product ${line.productId}`);
        if (product.type === 'DIGITAL' && line.quantity !== 1) {
          throw new BadRequestException('Digital products require quantity 1');
        }
        return {
          ...line,
          type: product.type,
          unitPriceMinor: product.priceMinor,
          subscriptionDays: product.subscriptionDays,
        };
      });
      const totalMinor = items.reduce(
        (total, item) => total + item.unitPriceMinor * BigInt(item.quantity), 0n,
      );
      if (totalMinor > maxDatabaseBigInt) throw new BadRequestException('Order total is too large');

      const id = randomUUID();
      const [created] = await tx.$queryRaw<{ id: string; status: OrderStatus }[]>`
        INSERT INTO "Order" (id, "customerId", "idempotencyKey", "requestHash", "totalMinor", "updatedAt")
        VALUES (${id}::uuid, ${input.customerId}, ${idempotencyKey}, ${requestHash}, ${totalMinor}, now())
        ON CONFLICT ("customerId", "idempotencyKey") DO NOTHING
        RETURNING id, status
      `;
      if (!created) {
        // At READ COMMITTED this statement sees the conflicting insert after it commits.
        const winner = await findExisting(tx);
        if (!winner) throw new Error('Idempotency winner disappeared');
        return this.replay(winner, requestHash);
      }

      await tx.orderItem.createMany({ data: items.map((item) => ({ ...item, orderId: id })) });
      await tx.payment.create({
        data: { orderId: id, amountMinor: totalMinor, reference: input.paymentReference },
      });
      await recordEvent(tx, id, 'ORDER_CREATED');
      await enqueue(tx, { orderId: id, kind: 'PAYMENT', itemId: null, attempt: 1 });
      return created;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  private replay(existing: { id: string; status: OrderStatus; requestHash: string }, requestHash: string) {
    if (existing.requestHash !== requestHash) {
      throw new ConflictException('Idempotency-Key was already used with a different request');
    }
    return { id: existing.id, status: existing.status };
  }

  async get(orderId: string) {
    const order = await this.db.$transaction((tx) => tx.order.findUnique({
      where: { id: orderId },
      omit: { requestHash: true, idempotencyKey: true },
      include: {
        payment: true,
        items: {
          orderBy: { productId: 'asc' },
          include: { shipment: true, digitalGrant: true },
        },
      },
    }), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    if (!order) throw new NotFoundException('Order not found');
    return order;
  }

  async list(query: ListOrdersDto) {
    const anchor = query.after ? await this.db.order.findUnique({
      where: { id: query.after },
      select: { id: true, createdAt: true },
    }) : null;
    if (query.after && !anchor) throw new BadRequestException('Unknown order cursor');

    const orders = await this.db.order.findMany({
      where: {
        customerId: query.customerId,
        status: query.status,
        OR: anchor ? [
          { createdAt: { lt: anchor.createdAt } },
          { createdAt: anchor.createdAt, id: { lt: anchor.id } },
        ] : undefined,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      omit: { requestHash: true, idempotencyKey: true },
    });
    const data = orders.slice(0, query.limit);
    return { data, nextCursor: orders.length > query.limit ? data.at(-1)?.id : null };
  }

  async events(orderId: string, query: ListEventsDto) {
    const after = BigInt(query.after ?? 0);
    if (after > maxDatabaseBigInt) throw new BadRequestException('Invalid event cursor');
    const order = await this.db.order.findUnique({ where: { id: orderId }, select: { id: true } });
    if (!order) throw new NotFoundException('Order not found');
    const events = await this.db.orderEvent.findMany({
      where: { orderId, id: { gt: after } },
      orderBy: { id: 'asc' },
      take: query.limit + 1,
    });
    const data = events.slice(0, query.limit);
    return { data, nextCursor: events.length > query.limit ? data.at(-1)?.id : null };
  }

  retryOrder(orderId: string, input: RetryOrderDto) {
    return this.db.$transaction(async (tx) => {
      const order = await lockOrder(tx, orderId);
      if (!order) throw new NotFoundException('Order not found');
      if (order.status === 'PAYMENT_FAILED') {
        return this.retryPayment(tx, order.id, input.paymentReference);
      }
      if (order.status !== 'FULFILLMENT_FAILED') throw new ConflictException('Order cannot be retried');
      if (input.paymentReference !== undefined) {
        throw new BadRequestException('paymentReference is only accepted for a payment retry');
      }

      const items = await tx.orderItem.findMany({ where: { orderId: order.id, status: 'FAILED' } });
      for (const item of items) await this.retryFailedItem(tx, item);
      return tx.order.update({
        where: { id: order.id },
        data: { status: 'PROCESSING' },
        select: { id: true, status: true },
      });
    });
  }

  retryItem(orderId: string, itemId: string) {
    return this.db.$transaction(async (tx) => {
      const order = await lockOrder(tx, orderId);
      if (!order) throw new NotFoundException('Order not found');
      const item = await tx.orderItem.findFirst({ where: { id: itemId, orderId: order.id } });
      if (!item) throw new NotFoundException('Item not found');
      if (item.status !== 'FAILED' ||
          (order.status !== 'PROCESSING' && order.status !== 'FULFILLMENT_FAILED')) {
        throw new ConflictException('Item cannot be retried');
      }

      await this.retryFailedItem(tx, item);
      return tx.order.update({
        where: { id: order.id },
        data: { status: 'PROCESSING' },
        select: { id: true, status: true },
      });
    });
  }

  cancel(orderId: string) {
    return this.db.$transaction(async (tx) => {
      const order = await lockOrder(tx, orderId);
      if (!order) throw new NotFoundException('Order not found');
      if (order.status === 'CANCELLED') return { id: order.id, status: order.status };
      if (order.status !== 'PENDING_PAYMENT') throw new ConflictException('Order cannot be cancelled');
      await tx.payment.update({ where: { orderId: order.id }, data: { status: 'CANCELLED' } });
      await tx.orderItem.updateMany({ where: { orderId: order.id }, data: { status: 'CANCELLED' } });
      await recordEvent(tx, order.id, 'ORDER_CANCELLED');
      return tx.order.update({
        where: { id: order.id },
        data: { status: 'CANCELLED' },
        select: { id: true, status: true },
      });
    });
  }

  private async retryPayment(tx: Prisma.TransactionClient, orderId: string, reference?: string) {
    const payment = await tx.payment.findUniqueOrThrow({ where: { orderId } });
    if (!reference || reference === payment.reference) throw new BadRequestException('A new paymentReference is required');
    const { attempt } = await tx.payment.update({
      where: { orderId },
      data: { status: 'PENDING', attempt: { increment: 1 }, timeouts: 0, reference, failureCode: null },
    });
    await enqueue(tx, { orderId, kind: 'PAYMENT', itemId: null, attempt });
    await recordEvent(tx, orderId, 'RETRY_SCHEDULED', { details: { kind: 'PAYMENT', attempt } });
    return tx.order.update({
      where: { id: orderId },
      data: { status: 'PENDING_PAYMENT' },
      select: { id: true, status: true },
    });
  }

  private async retryFailedItem(tx: Prisma.TransactionClient, item: OrderItem) {
    const { attempt } = await tx.orderItem.update({
      where: { id: item.id },
      data: { status: 'PENDING', attempt: { increment: 1 }, failureCode: null },
    });
    await enqueue(tx, { orderId: item.orderId, itemId: item.id, kind: item.type, attempt });
    await recordEvent(tx, item.orderId, 'RETRY_SCHEDULED', {
      itemId: item.id,
      details: { kind: item.type, attempt },
    });
  }
}
