import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { ScheduleModule } from '@nestjs/schedule';
import { RedisModule } from '@rgs/shared-modules/redis';
import { buildWvRedisOptions, WV_REDIS_NAME } from './shared/redis-config';
import configuration from './config/configuration';
import { validateEnv } from './config/env.validation';
import { FftModule } from './fft/fft.module';
import { GamesModule } from './games/games.module';
import { RoundsModule } from './rounds/rounds.module';
import { DistributionModule } from './distribution/distribution.module';
import { WinVerificationModule } from './win-verification/win-verification.module';
import { RunsModule } from './runs/runs.module';
import { BullmqModule } from './shared/bullmq.module';
import { HealthController } from './health/health.controller';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [configuration], validate: validateEnv }),
    MongooseModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (cfg: ConfigService) => ({
        uri: cfg.get<string>('database.uri'),
      }),
    }),
    // One shared Redis connection (standalone or cluster) for BullMQ, the
    // cron-pause key, and the cache. @Global, so its client/service tokens are
    // available everywhere.
    RedisModule.forRootAsync({
      name: WV_REDIS_NAME,
      useFactory: buildWvRedisOptions,
      inject: [ConfigService],
    }),
    ScheduleModule.forRoot(),
    BullmqModule,
    FftModule,
    GamesModule,
    RoundsModule,
    DistributionModule,
    WinVerificationModule,
    RunsModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
