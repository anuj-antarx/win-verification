import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { RedisModule } from '@rgs/shared-modules/redis';
import { buildWvRedisOptions, WV_REDIS_NAME } from '../shared/redis-config';
import configuration from '../config/configuration';
import { validateEnv } from '../config/env.validation';
import { RoundsModule } from '../rounds/rounds.module';
import { DistributionModule } from '../distribution/distribution.module';
import { FftModule } from '../fft/fft.module';
import { GamesModule } from '../games/games.module';
import { RunStateModule } from '../run-state/run-state.module';
import { JobProcessorService } from './job-processor.service';

/**
 * Root module for the BullMQ worker process. No HTTP server and no NestJS cron
 * — only the collaborators {@link JobProcessorService} needs.
 *
 * Mongo, Redis cache, and config are provided here (rather than reusing
 * AppModule) so the worker can be deployed as its own container that scales
 * independently of the HTTP server. The BullMQ Worker itself is created in
 * `worker.bootstrap` with a dedicated blocking connection, so this module does
 * not import the global queue module.
 */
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
    // Same shared Redis connection as the HTTP process — used here for the
    // distribution cache (and duplicated in worker.bootstrap for the blocking
    // BullMQ Worker).
    RedisModule.forRootAsync({
      name: WV_REDIS_NAME,
      useFactory: buildWvRedisOptions,
      inject: [ConfigService],
    }),
    RoundsModule,
    DistributionModule,
    FftModule,
    GamesModule,
    RunStateModule,
  ],
  providers: [JobProcessorService],
})
export class WorkerModule {}
