import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { BatchRun, BatchRunSchema } from './schemas/batch-run.schema';
import { JobRun, JobRunSchema } from './schemas/job-run.schema';
import { OnDemandRun, OnDemandRunSchema } from './schemas/ondemand-run.schema';
import { RunStateService } from './run-state.service';

/**
 * Owns the run-audit collections and the {@link RunStateService} that mediates
 * all writes to them: `wv_batch_runs` + `wv_job_runs` (async BullMQ pipeline)
 * and `wv_ondemand_runs` (synchronous custom-window scoring). Registers the
 * models with `forFeature` only — the root Mongoose connection is provided by
 * whichever entry module hosts it (AppModule / WorkerModule / producer bootstrap).
 */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: BatchRun.name, schema: BatchRunSchema },
      { name: JobRun.name, schema: JobRunSchema },
      { name: OnDemandRun.name, schema: OnDemandRunSchema },
    ]),
  ],
  providers: [RunStateService],
  exports: [RunStateService],
})
export class RunStateModule {}
