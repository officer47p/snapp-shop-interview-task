import { randomUUID } from 'node:crypto';
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Database } from '../infra/database';
import { OptionalRedis } from '../infra/redis';
import { Job } from '../orders/order-state';
import { Rabbit } from './rabbit';

type OutboxJob = Job & { id: bigint };
const lockKey = 'orders:relay-claim:v1';

@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelay.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;

  constructor(
    private readonly db: Database,
    private readonly redis: OptionalRedis,
    private readonly rabbit: Rabbit,
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => {
      if (!this.rabbit.canPublish || this.running) return;
      this.running = this.publishBatch()
        .catch((error: unknown) => this.logger.error('Outbox relay failed', error))
        .finally(() => { this.running = undefined; });
    }, 250);
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.running;
  }

  private async publishBatch() {
    const token = randomUUID();
    const jobs = await this.claimBatch(token);
    const results = await Promise.all(jobs.map(async ({ id, ...job }) => {
      try {
        await this.rabbit.publish(job, id);
        return id;
      } catch (error) {
        this.logger.warn({ message: 'Outbox publication failed; will retry after lease', outboxId: String(id), error });
        return undefined;
      }
    }));
    const ids = results.filter((id) => id !== undefined);
    if (ids.length === 0) return;

    await this.db.outbox.updateMany({
      where: { id: { in: ids }, leaseToken: token },
      data: { publishedAt: new Date(), leaseToken: null, leaseUntil: null },
    });
  }

  private async claimBatch(token: string) {
    const lock = await this.redis.acquireLock(lockKey, token, 1_000);
    if (lock === 'busy') return [];

    try {
      return await this.db.$queryRaw<OutboxJob[]>`
        WITH ready AS (
          SELECT id FROM "Outbox"
          WHERE "publishedAt" IS NULL AND "availableAt" <= now()
            AND ("leaseUntil" IS NULL OR "leaseUntil" <= now())
          ORDER BY "availableAt", id
          LIMIT 24
          FOR UPDATE SKIP LOCKED
        )
        UPDATE "Outbox" AS job
        SET "leaseToken" = ${token}::uuid, "leaseUntil" = now() + interval '20 seconds'
        FROM ready WHERE job.id = ready.id
        RETURNING job.id, job."orderId", job."itemId", job.kind, job.attempt
      `;
    } finally {
      if (lock === 'acquired') await this.redis.releaseLock(lockKey, token);
    }
  }
}
