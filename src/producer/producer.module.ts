import { Module } from '@nestjs/common';
import { GamesModule } from '../games/games.module';
import { RunStateModule } from '../run-state/run-state.module';
import { ProducerService } from './producer.service';

/**
 * Provides the {@link ProducerService}. The BullMQ {@link Queue} is injected
 * from the global {@link import('../shared/bullmq.module').BullmqModule}, so
 * only the game config and run-state collaborators need importing here.
 *
 * Imported by both the HTTP/cron path (via WinVerificationModule) and the standalone
 * producer bootstrap.
 */
@Module({
  imports: [GamesModule, RunStateModule],
  providers: [ProducerService],
  exports: [ProducerService],
})
export class ProducerModule {}
