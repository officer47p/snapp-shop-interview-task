import { Injectable } from '@nestjs/common';
import { Payment, Prisma } from '../generated/prisma/client';
import { Database } from '../infra/database';
import { enqueue, Job, lockOrder, recordEvent } from '../orders/order-state';
import { extendSubscription, grantDigitalAccess, reserveAndShip } from './fulfillment';
import { simulatePayment } from './payment';

const paymentRetryDelays = [1_000, 3_000];

@Injectable()
export class ProcessJobs {
  constructor(private readonly db: Database) {}

  run(job: Job) {
    return job.kind === 'PAYMENT' ? this.processPayment(job) : this.processItem(job);
  }

  private processPayment(job: Job) {
    return this.db.$transaction(async (tx) => {
      const order = await lockOrder(tx, job.orderId);
      if (order?.status !== 'PENDING_PAYMENT') return;
      const payment = await tx.payment.findUniqueOrThrow({ where: { orderId: order.id } });
      if (payment.status !== 'PENDING' || payment.attempt !== job.attempt) return;

      await recordEvent(tx, order.id, 'PAYMENT_STARTED', { details: { attempt: job.attempt } });
      const outcome = simulatePayment(payment.reference, payment.timeouts);
      if (outcome === 'DECLINED') {
        await this.failPayment(tx, payment, 'DECLINED');
        return;
      }
      if (outcome === 'TIMEOUT') {
        await this.handlePaymentTimeout(tx, payment);
        return;
      }

      await tx.payment.update({
        where: { orderId: order.id },
        data: { status: 'SUCCEEDED', chargedAt: new Date(), failureCode: null },
      });
      const items = await tx.orderItem.findMany({
        where: { orderId: order.id },
        select: { id: true, type: true, attempt: true },
      });
      await tx.outbox.createMany({
        data: items.map((item) => ({
          orderId: order.id, itemId: item.id, kind: item.type, attempt: item.attempt,
        })),
      });
      await tx.order.update({ where: { id: order.id }, data: { status: 'PROCESSING' } });
      await recordEvent(tx, order.id, 'PAYMENT_SUCCEEDED', { details: { attempt: job.attempt } });
    });
  }

  private async handlePaymentTimeout(tx: Prisma.TransactionClient, payment: Payment) {
    const { orderId, attempt, timeouts } = payment;
    await recordEvent(tx, orderId, 'PAYMENT_TIMED_OUT', { details: { attempt } });
    const delay = paymentRetryDelays[timeouts];
    if (delay === undefined) {
      await this.failPayment(tx, payment, 'TIMEOUT');
      return;
    }

    const nextAttempt = attempt + 1;
    await tx.payment.update({
      where: { orderId },
      data: { attempt: nextAttempt, timeouts: { increment: 1 } },
    });
    await enqueue(tx, { orderId, kind: 'PAYMENT', itemId: null, attempt: nextAttempt }, delay);
    await recordEvent(tx, orderId, 'RETRY_SCHEDULED', {
      details: { kind: 'PAYMENT', attempt: nextAttempt, delayMs: delay },
    });
  }

  private async failPayment(tx: Prisma.TransactionClient, payment: Payment, code: 'DECLINED' | 'TIMEOUT') {
    const { orderId, attempt } = payment;
    await tx.payment.update({
      where: { orderId },
      data: {
        status: 'FAILED',
        failureCode: code,
        timeouts: code === 'TIMEOUT' ? { increment: 1 } : undefined,
      },
    });
    await tx.order.update({ where: { id: orderId }, data: { status: 'PAYMENT_FAILED' } });
    await recordEvent(tx, orderId, 'PAYMENT_FAILED', { details: { code, attempt } });
    await recordEvent(tx, orderId, 'ORDER_FAILED', { details: { stage: 'PAYMENT' } });
  }

  private processItem(job: Job) {
    return this.db.$transaction(async (tx) => {
      const order = await lockOrder(tx, job.orderId);
      if (order?.status !== 'PROCESSING' || !job.itemId) return;
      const item = await tx.orderItem.findFirst({ where: { id: job.itemId, orderId: order.id } });
      if (item?.status !== 'PENDING' || item.attempt !== job.attempt || item.type !== job.kind) return;

      const itemId = item.id;
      const attempt = item.attempt;
      await recordEvent(tx, order.id, 'ITEM_STARTED', { itemId, details: { attempt } });

      let failureCode: string | null = null;
      switch (item.type) {
        case 'DIGITAL':
          await grantDigitalAccess(tx, item);
          break;
        case 'SUBSCRIPTION':
          await extendSubscription(tx, item, order.customerId);
          break;
        case 'PHYSICAL':
          failureCode = await reserveAndShip(tx, item);
          break;
      }
      await tx.orderItem.update({
        where: { id: itemId },
        data: { status: failureCode ? 'FAILED' : 'COMPLETED', failureCode },
      });
      await recordEvent(tx, order.id, failureCode ? 'ITEM_FAILED' : 'ITEM_SUCCEEDED', {
        itemId,
        details: failureCode ? { attempt, code: failureCode } : { attempt },
      });
      await this.updateOrderStatus(tx, order.id);
    });
  }

  private async updateOrderStatus(tx: Prisma.TransactionClient, orderId: string) {
    const states = await tx.orderItem.groupBy({ by: ['status'], where: { orderId } });
    if (states.some(({ status }) => status === 'PENDING')) return;
    const failed = states.some(({ status }) => status === 'FAILED');
    await tx.order.update({
      where: { id: orderId },
      data: { status: failed ? 'FULFILLMENT_FAILED' : 'COMPLETED' },
    });
    await recordEvent(tx, orderId, failed ? 'ORDER_FAILED' : 'ORDER_COMPLETED', {
      details: failed ? { stage: 'FULFILLMENT' } : undefined,
    });
  }
}
