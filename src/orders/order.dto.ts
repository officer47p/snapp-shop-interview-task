import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsEnum, IsInt, IsObject, IsString, IsUUID,
  Matches, Max, Min, ValidateIf, ValidateNested,
} from 'class-validator';
import { OrderStatus } from '../generated/prisma/client';

export const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}$/;

class OrderLineDto {
  @IsUUID()
  productId!: string;

  @IsInt()
  @Min(1)
  @Max(100)
  quantity!: number;
}

export class CreateOrderDto {
  @IsString()
  @Matches(identifier)
  customerId!: string;

  @IsString()
  @Matches(identifier)
  paymentReference!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => OrderLineDto)
  items!: OrderLineDto[];
}

export class RetryOrderDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsString()
  @Matches(identifier)
  paymentReference?: string;
}

class PageDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 20;
}

export class ListOrdersDto extends PageDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @Matches(identifier)
  customerId?: string;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsEnum(OrderStatus)
  status?: OrderStatus;

  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsUUID('4')
  after?: string;
}

export class ListEventsDto extends PageDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @Matches(/^[1-9][0-9]{0,18}$/)
  after?: string;
}
