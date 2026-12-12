import 'dotenv/config';
import 'reflect-metadata';
import { ConsoleLogger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Database } from './infra/database';
import { OptionalRedis } from './infra/redis';
import { OutboxRelay } from './processing/outbox-relay';
import { ProcessJobs } from './processing/process-jobs';
import { Rabbit } from './processing/rabbit';

@Module({ providers: [Database, OptionalRedis, ProcessJobs, Rabbit, OutboxRelay] })
class WorkerModule {}

async function main() {
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: new ConsoleLogger({ json: true }),
  });
  app.enableShutdownHooks();
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
