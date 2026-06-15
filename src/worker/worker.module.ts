import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { CacheModule } from '@nestjs/cache-manager';
import { redisStore } from 'cache-manager-redis-yet';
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
    CacheModule.registerAsync({
      isGlobal: true,
      inject: [ConfigService],
      useFactory: async (cfg: ConfigService) => {
        const store = await redisStore({
          socket: {
            host: cfg.get<string>('redis.host'),
            port: cfg.get<number>('redis.port'),
          },
          ...(cfg.get<string>('redis.password')
            ? { password: cfg.get<string>('redis.password') }
            : {}),
        });
        return { store, ttl: cfg.get<number>('cache.ttl') * 1000 };
      },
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
