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
 * Redis key toggled to pause/resume the NestJS scheduled cron sweep. Stored via
 * the shared RedisService (so it gets the service's namespace prefix).
 */
export const CRON_PAUSED_KEY = 'cron:paused';
