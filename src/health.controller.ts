import { Controller, Get, Header, ServiceUnavailableException } from '@nestjs/common';
import { Database } from './infra/database';
import { OptionalRedis } from './infra/redis';

@Controller()
export class HealthController {
  constructor(
    private readonly db: Database,
    private readonly redis: OptionalRedis,
  ) {}

  @Get('health/live')
  live() {
    return { status: 'ok' };
  }

  @Get('health/ready')
  async ready() {
    try {
      await this.db.$queryRaw`SELECT 1`;
      return { status: 'ready', redis: this.redis.status };
    } catch {
      throw new ServiceUnavailableException('PostgreSQL unavailable');
    }
  }

  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  async metrics() {
    const [backlog] = await this.db.$queryRaw<{ count: bigint; oldestSeconds: number }[]>`
      SELECT count(*) AS count,
        COALESCE(GREATEST(0, EXTRACT(EPOCH FROM (now() - min("availableAt")))), 0)::float8 AS "oldestSeconds"
      FROM "Outbox" WHERE "publishedAt" IS NULL AND "availableAt" <= now()
    `;
    return [
      '# TYPE orders_outbox_ready gauge',
      `orders_outbox_ready ${backlog.count}`,
      '# TYPE orders_outbox_oldest_ready_seconds gauge',
      `orders_outbox_oldest_ready_seconds ${backlog.oldestSeconds}`,
      '',
    ].join('\n');
  }
}
