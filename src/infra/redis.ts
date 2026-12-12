import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import Redis from 'ioredis';

const incrementWindow = `
  local count = redis.call('INCR', KEYS[1])
  if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
  return count
`;

const releaseLock = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
  end
  return 0
`;

@Injectable()
export class OptionalRedis implements OnApplicationShutdown {
  private readonly client?: Redis;
  private readonly logger = new Logger(OptionalRedis.name);

  constructor() {
    const url = process.env.REDIS_URL;
    if (!url) return;
    this.client = new Redis(url, {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      connectTimeout: 1_000,
      commandTimeout: 200,
      retryStrategy: () => 1_000,
    });
    this.client.on('ready', () => this.logger.log('Redis is ready'));
    this.client.on('close', () => this.logger.debug('Redis connection closed'));
    this.client.on('error', () => {
      // Commands fall back at the call site while the connection recovers.
    });
  }

  get status() {
    return this.client?.status ?? 'disabled';
  }

  async get(key: string) {
    return this.run((client) => client.get(key));
  }

  async cache(key: string, value: string, seconds: number) {
    await this.run((client) => client.set(key, value, 'EX', seconds));
  }

  async countRequest(key: string, seconds: number) {
    const count = await this.run((client) => client.eval(incrementWindow, 1, key, seconds));
    return typeof count === 'number' ? count : undefined;
  }

  async acquireLock(key: string, token: string, ms: number) {
    const result = await this.run((client) => client.set(key, token, 'PX', ms, 'NX'));
    if (result === undefined) return 'unavailable';
    return result === 'OK' ? 'acquired' : 'busy';
  }

  async releaseLock(key: string, token: string) {
    await this.run((client) => client.eval(releaseLock, 1, key, token));
  }

  private async run<T>(operation: (client: Redis) => Promise<T>): Promise<T | undefined> {
    if (this.client?.status !== 'ready') return undefined;
    try {
      return await operation(this.client);
    } catch (error) {
      this.logger.debug(error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }

  onApplicationShutdown() {
    this.client?.disconnect();
  }
}
