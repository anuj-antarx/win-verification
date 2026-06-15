/**
 * Shared BullMQ identifiers used by the producer, the worker process, and the
 * HTTP/cron path.  Kept in one place so the queue name and DI tokens can never
 * drift between the three execution paths.
 */

/** Name of the single queue all RTP convolution jobs flow through. */
export const WV_QUEUE_NAME = 'win-verification-convolution';

/** DI token for the shared BullMQ {@link import('bullmq').Queue} instance. */
export const WV_QUEUE = 'WV_QUEUE';

/**
 * DI token for the shared ioredis connection used by the queue and for the
 * cron-pause control key.  This is a general-purpose (non-blocking) connection;
 * the worker process creates its own dedicated connection for the BullMQ Worker.
 */
export const WV_REDIS_CONNECTION = 'WV_REDIS_CONNECTION';

/** Redis key toggled to pause/resume the NestJS scheduled cron sweep. */
export const CRON_PAUSED_KEY = 'wv:cron:paused';
