import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';

@Injectable()
export class Database extends PrismaClient implements OnApplicationShutdown {
  constructor() {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL is required');
    super({
      adapter: new PrismaPg({ connectionString, connectionTimeoutMillis: 3_000, max: 12 }),
      transactionOptions: { maxWait: 3_000, timeout: 8_000 },
    });
  }

  async onApplicationShutdown() {
    await this.$disconnect();
  }
}
