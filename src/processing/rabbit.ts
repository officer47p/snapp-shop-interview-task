import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { BeforeApplicationShutdown, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { AmqpConnectionManager, ChannelWrapper, connect } from 'amqp-connection-manager';
import { Channel, ConsumeMessage } from 'amqplib';
import { JobKind } from '../generated/prisma/client';
import { Job } from '../orders/order-state';
import { ProcessJobs } from './process-jobs';

const queues: Record<JobKind, string> = {
  PAYMENT: 'orders.payment.v1',
  DIGITAL: 'orders.digital.v1',
  SUBSCRIPTION: 'orders.subscription.v1',
  PHYSICAL: 'orders.physical.v1',
};
const kinds = Object.keys(queues) as JobKind[];
const deadLetterQueue = 'orders.invalid.v1';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class Rabbit implements OnModuleInit, BeforeApplicationShutdown {
  private readonly logger = new Logger(Rabbit.name);
  private readonly returned = new Map<string, boolean>();
  private readonly active = new Set<Promise<void>>();
  private connection!: AmqpConnectionManager;
  private publisher!: ChannelWrapper;
  private publisherReady = false;
  private stopping = false;

  constructor(private readonly jobs: ProcessJobs) {}

  onModuleInit() {
    const url = process.env.RABBITMQ_URL;
    if (!url) throw new Error('RABBITMQ_URL is required for the worker');
    this.connection = connect([url], { heartbeatIntervalInSeconds: 5, reconnectTimeInSeconds: 2 });
    this.connection.on('connect', () => this.logger.log('RabbitMQ connected'));
    this.connection.on('connectFailed', ({ err }) => this.logger.warn(`RabbitMQ connection failed: ${err.message}`));
    this.connection.on('disconnect', ({ err }) => {
      this.publisherReady = false;
      this.logger.warn(`RabbitMQ disconnected: ${err?.message}`);
    });

    this.publisher = this.connection.createChannel({
      confirm: true,
      json: true,
      publishTimeout: 5_000,
      setup: async (channel: Channel) => {
        channel.once('close', () => { this.publisherReady = false; });
        await this.assertQueues(channel);
        channel.on('return', (message) => {
          const id = message.properties.messageId;
          if (this.returned.has(id)) this.returned.set(id, true);
        });
      },
    });

    const consumer = this.connection.createChannel({
      confirm: false,
      setup: async (channel: Channel) => {
        await this.assertQueues(channel);
        await channel.prefetch(3);
        for (const kind of kinds) {
          await channel.consume(queues[kind], (message) => this.receive(channel, kind, message));
        }
      },
    });
    this.publisher.on('connect', () => { this.publisherReady = true; });
    this.publisher.on('error', (err) => this.logger.error('Publisher channel setup failed', err));
    consumer.on('error', (err) => this.logger.error('Consumer channel setup failed', err));
  }

  get canPublish() {
    return this.publisherReady && this.connection.isConnected();
  }

  async publish(job: Job, outboxId: bigint) {
    const id = `${outboxId}:${randomUUID()}`;
    this.returned.set(id, false);
    try {
      await this.publisher.sendToQueue(queues[job.kind], job, {
        persistent: true,
        mandatory: true,
        contentType: 'application/json',
        messageId: id,
        correlationId: job.orderId,
      });
      if (this.returned.get(id)) throw new Error(`RabbitMQ returned unroutable message ${id}`);
    } finally {
      this.returned.delete(id);
    }
  }

  async beforeApplicationShutdown() {
    this.stopping = true;
    await this.connection?.close();
    await Promise.allSettled(this.active);
  }

  private async assertQueues(channel: Channel) {
    await channel.assertQueue(deadLetterQueue, {
      durable: true,
      arguments: { 'x-queue-type': 'quorum' },
    });
    for (const kind of kinds) {
      await channel.assertQueue(queues[kind], {
        durable: true,
        deadLetterExchange: '',
        deadLetterRoutingKey: deadLetterQueue,
        arguments: { 'x-queue-type': 'quorum', 'x-delivery-limit': -1 },
      });
    }
  }

  private receive(channel: Channel, kind: JobKind, message: ConsumeMessage | null) {
    if (this.stopping) return;
    if (!message) {
      this.logger.error(`Consumer was cancelled by RabbitMQ for ${kind}; reopening the connection`);
      this.connection.reconnect();
      return;
    }

    const processing = this.handleDelivery(channel, kind, message);
    this.active.add(processing);
    void processing.finally(() => this.active.delete(processing));
  }

  private async handleDelivery(channel: Channel, kind: JobKind, message: ConsumeMessage) {
    const job = parseJob(message.content, kind);
    let disposition: 'ack' | 'reject' | 'requeue' = 'ack';
    if (!job) {
      this.logger.warn({ message: 'Invalid job sent to dead-letter queue', kind, messageId: message.properties.messageId });
      disposition = 'reject';
    } else {
      try {
        await this.jobs.run(job);
      } catch (error) {
        this.logger.error({ message: 'Job transaction failed; requeueing', ...job, error });
        // Keep a PostgreSQL outage from creating a tight requeue loop.
        await sleep(1_000);
        disposition = 'requeue';
      }
    }

    try {
      if (disposition === 'ack') channel.ack(message);
      else channel.nack(message, false, disposition === 'requeue');
    } catch (error) {
      this.logger.debug({ message: 'Delivery channel closed before acknowledgement', error });
    }
  }
}

function parseJob(content: Buffer, kind: JobKind): Job | null {
  let payload: unknown;
  try {
    payload = JSON.parse(content.toString());
  } catch {
    return null;
  }

  if (typeof payload !== 'object' || payload === null) return null;
  const { orderId, itemId, attempt, kind: receivedKind } = payload as Partial<Job>;
  if (receivedKind !== kind || typeof orderId !== 'string' || !uuid.test(orderId)) return null;
  if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 1 || attempt > 2_147_483_647) return null;
  if (kind === 'PAYMENT') {
    if (itemId !== null) return null;
  } else if (typeof itemId !== 'string' || !uuid.test(itemId)) {
    return null;
  }
  return { orderId, itemId, attempt, kind };
}
