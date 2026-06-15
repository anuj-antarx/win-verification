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
import { WV_QUEUE, WV_QUEUE_NAME } from './bullmq.constants';
import { WV_BULLMQ_PREFIX, WV_REDIS_CLIENT } from './redis-config';

/**
 * The single producer-side {@link Queue} for `win-verification-convolution`.
 *
 * It reuses the shared Redis client provided by the global RedisModule (a Queue
 * issues only non-blocking commands, so sharing is safe and avoids a second
 * socket). In cluster mode the queue is given a hash-tag prefix so all of its
 * keys land in the same slot — BullMQ's multi-key Lua scripts require it.
 */
const queueProvider: Provider = {
  provide: WV_QUEUE,
  inject: [WV_REDIS_CLIENT, ConfigService],
  // `connection` is the shared ioredis client from @rgs/shared-modules; typed as
  // `any` because that package pins its own ioredis copy, so its Redis/Cluster
  // type isn't identical to bullmq's expected ConnectionOptions (runtime is fine).
  useFactory: (connection: any, cfg: ConfigService): Queue =>
    new Queue(WV_QUEUE_NAME, {
      connection,
      ...(cfg.get<boolean>('redis.cluster') ? { prefix: WV_BULLMQ_PREFIX } : {}),
    }),
};

/**
 * Global module exposing the shared BullMQ {@link Queue} to the producer
 * service, the HTTP controller, and the cron control service. The BullMQ Worker
 * process deliberately does NOT import this — it duplicates the shared
 * connection in `worker.bootstrap` for its dedicated blocking client.
 */
@Global()
@Module({
  providers: [queueProvider],
  exports: [WV_QUEUE],
})
export class BullmqModule implements OnModuleDestroy {
  private readonly logger = new Logger(BullmqModule.name);

  constructor(@Inject(WV_QUEUE) private readonly queue: Queue) {}

  /**
   * Closes the queue on shutdown. The underlying Redis client is owned by
   * RedisModule and closed by its own onModuleDestroy.
   */
  async onModuleDestroy(): Promise<void> {
    try {
      await this.queue.close();
    } catch (err) {
      this.logger.warn(`Queue close error: ${(err as Error).message}`);
    }
  }
}
