import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { ScheduleModule } from '@nestjs/schedule';
import { CacheModule } from '@nestjs/cache-manager';
import { redisStore } from 'cache-manager-redis-yet';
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
    CacheModule.registerAsync({
      isGlobal: true,
      inject: [ConfigService],
      useFactory: async (cfg: ConfigService) => {
        const store = await redisStore({
          socket: {
            host: cfg.get<string>('redis.host'),
            port: cfg.get<number>('redis.port'),
          },
          ...(cfg.get<string>('redis.password') ? { password: cfg.get<string>('redis.password') } : {}),
        });
        return { store, ttl: cfg.get<number>('cache.ttl') * 1000 };
      },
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
