import {
  BadRequestException, Body, Controller, Get, Headers, HttpCode, HttpException, Ip,
  Param, ParseUUIDPipe, Post, Query,
} from '@nestjs/common';
import { OptionalRedis } from '../infra/redis';
import { CreateOrderDto, identifier, ListEventsDto, ListOrdersDto, RetryOrderDto } from './order.dto';
import { OrdersService } from './orders.service';

const uuid = new ParseUUIDPipe({ version: '4' });

@Controller('orders')
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    private readonly redis: OptionalRedis,
  ) {}

  @Post()
  @HttpCode(202)
  async create(
    @Headers('idempotency-key') key: string | undefined,
    @Body() input: CreateOrderDto,
    @Ip() ip: string,
  ) {
    if (typeof key !== 'string' || !identifier.test(key)) {
      throw new BadRequestException('A valid Idempotency-Key header is required');
    }
    await this.limitWrites(ip);
    return this.orders.create(input, key);
  }

  @Get()
  list(@Query() query: ListOrdersDto) {
    return this.orders.list(query);
  }

  @Get(':id')
  get(@Param('id', uuid) id: string) {
    return this.orders.get(id);
  }

  @Get(':id/events')
  events(@Param('id', uuid) id: string, @Query() query: ListEventsDto) {
    return this.orders.events(id, query);
  }

  @Post(':id/retry')
  @HttpCode(202)
  async retryOrder(@Param('id', uuid) id: string, @Body() input: RetryOrderDto, @Ip() ip: string) {
    await this.limitWrites(ip);
    return this.orders.retryOrder(id, input ?? {});
  }

  @Post(':id/items/:itemId/retry')
  @HttpCode(202)
  async retryItem(@Param('id', uuid) id: string, @Param('itemId', uuid) itemId: string, @Ip() ip: string) {
    await this.limitWrites(ip);
    return this.orders.retryItem(id, itemId);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  async cancel(@Param('id', uuid) id: string, @Ip() ip: string) {
    await this.limitWrites(ip);
    return this.orders.cancel(id);
  }

  private async limitWrites(ip: string) {
    const count = await this.redis.countRequest(`orders:write-rate:${ip}`, 60);
    if (count !== undefined && count > 120) throw new HttpException('Too many order writes', 429);
  }
}
