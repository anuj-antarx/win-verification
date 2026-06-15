/**
 * Standalone producer entry point.
 * =================================
 * Enqueues a single scheduled RTP run and exits. This is the *alternative*
 * scheduled path driven by the Kubernetes CronJob (`k8s/cronjob.yaml`); the
 * in-process NestJS `@Cron` remains the primary scheduled trigger. Running both
 * is safe — BullMQ deduplicates by the deterministic `jobId`, and each invocation
 * generates a distinct `runId`, so at worst two near-simultaneous ticks create
 * two batches whose jobs are independently deduplicated.
 *
 * Usage:
 *   npm run start:producer        (ts-node, dev)
 *   node dist/producer.bootstrap.js   (prod/container)
 */

import { Logger, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { NestFactory } from '@nestjs/core';
import configuration from './config/configuration';
import { validateEnv } from './config/env.validation';
import { BullmqModule } from './shared/bullmq.module';
import { ProducerModule } from './producer/producer.module';
import { ProducerService } from './producer/producer.service';

/** Minimal root module: config + Mongo + Redis/queue + producer. No HTTP. */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
      validate: validateEnv,
    }),
    MongooseModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (cfg: ConfigService) => ({ uri: cfg.get<string>('database.uri') }),
    }),
    BullmqModule,
    ProducerModule,
  ],
})
class ProducerBootstrapModule {}

async function bootstrap(): Promise<void> {
  const logger = new Logger('producer-bootstrap');
  const app = await NestFactory.createApplicationContext(ProducerBootstrapModule, {
    logger: ['log', 'warn', 'error'],
  });

  try {
    const config = app.get(ConfigService);
    const producer = app.get(ProducerService);
    const windowMinutes = config.get<number>('monitor.windowMinutes', 15);

    const { runId, jobCount } = await producer.enqueueRun({
      triggerType: 'scheduled',
      enqueuedBy: 'cron',
      windowMinutes,
    });

    logger.log(`Enqueued run ${runId} with ${jobCount} job(s)`);
    await app.close();
    process.exit(0);
  } catch (err) {
    logger.error(`Producer run failed: ${(err as Error).message}`, (err as Error).stack);
    await app.close().catch(() => undefined);
    process.exit(1);
  }
}

void bootstrap();
