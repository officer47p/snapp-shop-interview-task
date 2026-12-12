import { Module } from '@nestjs/common';
import { CatalogController } from './catalog.controller';
import { HealthController } from './health.controller';
import { Database } from './infra/database';
import { OptionalRedis } from './infra/redis';
import { OrdersController } from './orders/orders.controller';
import { OrdersService } from './orders/orders.service';

@Module({
  controllers: [CatalogController, HealthController, OrdersController],
  providers: [Database, OptionalRedis, OrdersService],
})
export class AppModule {}
