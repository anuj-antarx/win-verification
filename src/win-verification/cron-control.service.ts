import { Inject, Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { CRON_PAUSED_KEY, WV_QUEUE } from '../shared/bullmq.constants';
import { WV_REDIS_SERVICE } from '../shared/redis-config';
import { RedisService } from '@rgs/shared-modules/redis';

/** Current pause state of the scheduled cron sweep. */
export interface CronStatus {
  paused: boolean;
  pausedAt?: string;
  queueDepth: {
    waiting: number;
    active: number;
    delayed: number;
    failed: number;
  };
}

/**
 * Cross-cutting control for the scheduled monitor: a single Redis flag that
 * pauses the in-process `@Cron` sweep, plus a queue-depth probe. Backed by the
 * shared BullMQ Redis connection so pause state survives across HTTP and
 * cron processes (and pod restarts).
 */
@Injectable()
export class CronControlService {
  private readonly logger = new Logger(CronControlService.name);

  constructor(
    @Inject(WV_REDIS_SERVICE) private readonly redis: RedisService,
    @Inject(WV_QUEUE) private readonly queue: Queue,
  ) {}

  /**
   * Pause the scheduled sweep. Stores an ISO timestamp under
   * {@link CRON_PAUSED_KEY}. Idempotent — re-pausing overwrites the timestamp.
   *
   * @returns the pause timestamp.
   */
  async pause(): Promise<string> {
    const at = new Date().toISOString();
    await this.redis.set(CRON_PAUSED_KEY, at);
    this.logger.warn(`Scheduled monitor PAUSED at ${at}`);
    return at;
  }

  /**
   * Resume the scheduled sweep by deleting the pause key. Idempotent.
   *
   * @returns the resume timestamp.
   */
  async resume(): Promise<string> {
    await this.redis.del(CRON_PAUSED_KEY);
    const at = new Date().toISOString();
    this.logger.warn(`Scheduled monitor RESUMED at ${at}`);
    return at;
  }

  /** True when the sweep is currently paused. */
  async isPaused(): Promise<boolean> {
    return this.redis.exists(CRON_PAUSED_KEY);
  }

  /** ISO timestamp the sweep was paused at, or null if running. */
  async pausedAt(): Promise<string | null> {
    return this.redis.get(CRON_PAUSED_KEY);
  }

  /**
   * Full status snapshot: pause state plus live queue depth counters. Counter
   * read errors are surfaced as zeros rather than failing the endpoint.
   */
  async status(): Promise<CronStatus> {
    const pausedAt = await this.pausedAt();
    const counts = await this.queue
      .getJobCounts('waiting', 'active', 'delayed', 'failed')
      .catch((err) => {
        this.logger.warn(`getJobCounts failed: ${(err as Error).message}`);
        return { waiting: 0, active: 0, delayed: 0, failed: 0 };
      });

    return {
      paused: pausedAt !== null,
      ...(pausedAt !== null ? { pausedAt } : {}),
      queueDepth: {
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        delayed: counts.delayed ?? 0,
        failed: counts.failed ?? 0,
      },
    };
  }
}
