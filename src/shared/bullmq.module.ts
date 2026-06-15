import {
  Global,
  Inject,
  Logger,
  Module,
  OnModuleDestroy,
  Provider,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import IORedis, { Redis } from 'ioredis';
import {
  WV_QUEUE,
  WV_QUEUE_NAME,
  WV_REDIS_CONNECTION,
} from './bullmq.constants';

/**
 * Builds the shared ioredis connection used by the queue and the cron-pause
 * control key.
 *
 * `maxRetriesPerRequest: null` is mandatory for any connection BullMQ touches —
 * BullMQ issues blocking commands and ioredis will otherwise abort them.
 */
const connectionProvider: Provider = {
  provide: WV_REDIS_CONNECTION,
  inject: [ConfigService],
  useFactory: (config: ConfigService): Redis => {
    const host = config.get<string>('redis.host');
    const port = config.get<number>('redis.port');
    const password = config.get<string>('redis.password');
    return new IORedis({
      host,
      port,
      ...(password ? { password } : {}),
      maxRetriesPerRequest: null,
    });
  },
};

/**
 * The single producer-side {@link Queue} for `win-verification-convolution`. Shares the
 * connection above (a Queue performs only non-blocking commands, so reuse is
 * safe and avoids a second socket per HTTP/producer process).
 */
const queueProvider: Provider = {
  provide: WV_QUEUE,
  inject: [WV_REDIS_CONNECTION],
  useFactory: (connection: Redis): Queue =>
    new Queue(WV_QUEUE_NAME, { connection }),
};

/**
 * Global module exposing the shared BullMQ {@link Queue} and ioredis
 * connection to the producer service, the HTTP controller, and the cron
 * control service. The BullMQ Worker process deliberately does NOT import this
 * — it creates its own dedicated blocking connection in `worker.bootstrap`.
 *
 * On shutdown the queue and connection are closed so the process can exit
 * cleanly without leaking sockets.
 */
@Global()
@Module({
  providers: [connectionProvider, queueProvider],
  exports: [WV_QUEUE, WV_REDIS_CONNECTION],
})
export class BullmqModule implements OnModuleDestroy {
  private readonly logger = new Logger(BullmqModule.name);

  constructor(
    @Inject(WV_QUEUE) private readonly queue: Queue,
    @Inject(WV_REDIS_CONNECTION) private readonly connection: Redis,
  ) {}

  /**
   * Gracefully closes the queue then the underlying connection. Errors are
   * logged and swallowed so a flaky Redis never blocks process shutdown.
   */
  async onModuleDestroy(): Promise<void> {
    try {
      await this.queue.close();
    } catch (err) {
      this.logger.warn(`Queue close error: ${(err as Error).message}`);
    }
    try {
      await this.connection.quit();
    } catch (err) {
      this.logger.warn(`Redis close error: ${(err as Error).message}`);
    }
  }
}
