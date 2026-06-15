/**
 * BullMQ worker entry point.
 * ===========================
 * Boots a headless NestJS application context (no HTTP server) and attaches a
 * single BullMQ {@link Worker} to the `win-verification-convolution` queue.
 *
 * Concurrency is configurable via WORKER_CONCURRENCY (default 1). Each job
 * offloads its CPU-bound native FFT to a worker_thread, so concurrency > 1
 * lets one container process that many jobs in parallel across cores — size it
 * to the container's allocated vCPUs. Total parallelism = replicas ×
 * concurrency, so you can scale vertically (this knob) and horizontally
 * (Kubernetes replicas) independently.
 *
 * Graceful shutdown: on SIGTERM/SIGINT the worker stops accepting new jobs,
 * waits for the in-flight job to finish (`worker.close()`), then closes the
 * Nest context and exits 0. Kubernetes `terminationGracePeriodSeconds` must
 * exceed the worst-case job duration so a draining job is never SIGKILLed.
 *
 * Usage:
 *   npm run start:worker          (ts-node, dev)
 *   node dist/worker.bootstrap.js     (prod/container)
 */

import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { Worker, Job } from 'bullmq';
import { WorkerModule } from './worker/worker.module';
import { JobProcessorService } from './worker/job-processor.service';
import { WV_QUEUE_NAME } from './shared/bullmq.constants';
import { WV_BULLMQ_PREFIX, WV_REDIS_CLIENT } from './shared/redis-config';
import { WvJobPayload } from './shared/wv-job.types';

async function bootstrap(): Promise<void> {
  const logger = new Logger('worker-bootstrap');

  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: ['log', 'warn', 'error'],
  });

  const config = app.get(ConfigService);
  const processor = app.get(JobProcessorService);

  // Dedicated blocking connection for the Worker: duplicate the shared client
  // (which already carries maxRetriesPerRequest:null, TLS, cluster topology) so
  // the Worker's blocking commands don't monopolise the connection the cache
  // uses. In cluster mode the queue keys are pinned to one slot via the hash-tag
  // prefix.
  // `any`: the shared client is from @rgs/shared-modules (its own ioredis copy),
  // so its type isn't identical to bullmq's expected connection (runtime is fine).
  const shared = app.get<any>(WV_REDIS_CLIENT);
  const connection = shared.duplicate();
  const isCluster = config.get<boolean>('redis.cluster');

  const concurrency = config.get<number>('worker.concurrency', 1);

  const worker = new Worker<WvJobPayload>(
    WV_QUEUE_NAME,
    async (job: Job<WvJobPayload>) => processor.process(job),
    { connection, concurrency, ...(isCluster ? { prefix: WV_BULLMQ_PREFIX } : {}) },
  );

  // The 'error' event surfaces connection-level problems; without a listener
  // these would become unhandled and crash the process.
  worker.on('error', (err) => {
    logger.error(`Worker error: ${err.message}`, err.stack);
  });

  worker.on('ready', () => {
    logger.log(`Worker ready — consuming '${WV_QUEUE_NAME}' (concurrency=${concurrency})`);
  });

  // ── Graceful shutdown ──────────────────────────────────────────────────────
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.log(`Received ${signal} — draining in-flight job and shutting down`);
    try {
      await worker.close(); // waits for the active job to complete
      await connection.quit();
      await app.close();
      logger.log('Shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error(`Error during shutdown: ${(err as Error).message}`);
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  logger.log('Worker bootstrap complete');
}

bootstrap().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Fatal worker bootstrap error:', err);
  process.exit(1);
});
