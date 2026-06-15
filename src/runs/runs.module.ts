import { Module } from '@nestjs/common';
import { RunStateModule } from '../run-state/run-state.module';
import { ProducerModule } from '../producer/producer.module';
import { RunsController } from './runs.controller';

/**
 * HTTP layer for run history + operator actions (job retry). Lives only in the
 * HTTP app (AppModule), not in the worker/producer processes, so those don't
 * expose controllers. ProducerModule supplies the queue access used to
 * re-enqueue a retried job.
 */
@Module({
  imports: [RunStateModule, ProducerModule],
  controllers: [RunsController],
})
export class RunsModule {}
