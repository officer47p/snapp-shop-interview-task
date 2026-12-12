import { Controller, Get } from '@nestjs/common';
import { Database } from './infra/database';
import { OptionalRedis } from './infra/redis';

@Controller('products')
export class CatalogController {
  constructor(
    private readonly db: Database,
    private readonly redis: OptionalRedis,
  ) {}

  @Get()
  async list() {
    const cacheKey = 'orders:catalog:v1';
    const cached = await this.redis.get(cacheKey);
    if (cached) return JSON.parse(cached) as unknown;

    const products = await this.db.product.findMany({ orderBy: { name: 'asc' } });
    const data = products.map((product) => ({ ...product, priceMinor: product.priceMinor.toString() }));
    await this.redis.cache(cacheKey, JSON.stringify(data), 10);
    return data;
  }
}
