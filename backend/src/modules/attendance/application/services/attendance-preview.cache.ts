import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

/**
 * Preview-session store for attendance import.
 *
 * Sessions do not time out: they live until confirm deletes the key (or the
 * process restarts for the in-memory fallback). Uses Redis when
 * REDIS_ENABLED=true; otherwise an in-memory Map.
 */
@Injectable()
export class AttendancePreviewCache implements OnModuleDestroy {
  private readonly logger = new Logger(AttendancePreviewCache.name);
  private readonly memory = new Map<string, unknown>();
  private readonly redis: Redis | null;
  private readonly redisEnabled: boolean;

  constructor(private readonly config: ConfigService) {
    this.redisEnabled = this.config.get<string>('REDIS_ENABLED') === 'true';
    if (this.redisEnabled) {
      this.redis = new Redis({
        host: this.config.get<string>('REDIS_HOST', 'localhost'),
        port: this.config.get<number>('REDIS_PORT', 6379),
        maxRetriesPerRequest: 1,
        lazyConnect: true,
      });
      this.redis.connect().catch((error: unknown) => {
        this.logger.warn(
          `Redis connect failed for attendance preview cache: ${
            error instanceof Error ? error.message : String(error)
          }. Falling back to in-memory.`,
        );
      });
    } else {
      this.redis = null;
      this.logger.log(
        'REDIS_ENABLED=false - attendance preview cache uses in-memory store',
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.redis) {
      await this.redis.quit().catch(() => undefined);
    }
  }

  /**
   * Stores a preview payload until confirm (or process restart for memory).
   */
  async set<T>(key: string, value: T): Promise<void> {
    if (await this.tryRedisSet(key, value)) {
      return;
    }
    this.memory.set(key, value);
  }

  /**
   * Returns a preview payload or null when missing (e.g. after confirm).
   */
  async get<T>(key: string): Promise<T | null> {
    const fromRedis = await this.tryRedisGet<T>(key);
    if (fromRedis !== undefined) {
      return fromRedis;
    }

    if (!this.memory.has(key)) {
      return null;
    }
    return this.memory.get(key) as T;
  }

  /**
   * Deletes a preview payload after confirm.
   */
  async del(key: string): Promise<void> {
    if (this.redis && this.redis.status === 'ready') {
      try {
        await this.redis.del(key);
      } catch (error: unknown) {
        this.logger.warn(
          `Redis DEL failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    this.memory.delete(key);
  }

  private async tryRedisSet<T>(key: string, value: T): Promise<boolean> {
    if (!this.redis || this.redis.status !== 'ready') {
      return false;
    }
    try {
      // No EX — import sessions must not expire while HR is still reviewing.
      await this.redis.set(key, JSON.stringify(value));
      return true;
    } catch (error: unknown) {
      this.logger.warn(
        `Redis SET failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }

  private async tryRedisGet<T>(key: string): Promise<T | null | undefined> {
    if (!this.redis || this.redis.status !== 'ready') {
      return undefined;
    }
    try {
      const raw = await this.redis.get(key);
      if (raw === null) {
        return null;
      }
      return JSON.parse(raw) as T;
    } catch (error: unknown) {
      this.logger.warn(
        `Redis GET failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return undefined;
    }
  }
}
