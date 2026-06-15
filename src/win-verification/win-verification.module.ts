import { Module } from '@nestjs/common';
import { WinVerificationService } from './win-verification.service';
import { WinVerificationController } from './win-verification.controller';
import { WinVerificationCron } from './win-verification.cron';
import { CronControlService } from './cron-control.service';
import { RoundsModule } from '../rounds/rounds.module';
import { DistributionModule } from '../distribution/distribution.module';
import { FftModule } from '../fft/fft.module';
import { GamesModule } from '../games/games.module';
import { ProducerModule } from '../producer/producer.module';
import { RunStateModule } from '../run-state/run-state.module';

@Module({
  imports: [RoundsModule, DistributionModule, FftModule, GamesModule, ProducerModule, RunStateModule],
  controllers: [WinVerificationController],
  providers: [WinVerificationService, WinVerificationCron, CronControlService],
})
export class WinVerificationModule {}
