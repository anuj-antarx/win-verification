import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { RunStateService } from '../run-state/run-state.service';
import { ProducerService } from '../producer/producer.service';
import { BatchRun } from '../run-state/schemas/batch-run.schema';
import { JobRun } from '../run-state/schemas/job-run.schema';
import { OnDemandRun } from '../run-state/schemas/ondemand-run.schema';
import { WvJobPayload } from '../shared/wv-job.types';

/**
 * Read-only view of the async BullMQ run history (`wv_batch_runs` /
 * `wv_job_runs`). Lets the UI surface results of enqueued runs, which are
 * otherwise only visible in MongoDB.
 */
@Controller('runs')
export class RunsController {
  constructor(
    private readonly runState: RunStateService,
    private readonly producer: ProducerService,
  ) {}

  /** Recent batch runs (newest first). `?limit=` caps the count (default 50). */
  @Get()
  list(@Query('limit') limit?: string): Promise<BatchRun[]> {
    return this.runState.listBatchRuns(this.parseLimit(limit));
  }

  /**
   * Recent on-demand (synchronous, custom-window) runs, newest first. A separate
   * collection from batch runs; the unified Runs UI shows both, tagged by source.
   * Declared BEFORE `:runId` so this literal path isn't captured by the param
   * route. `?limit=` caps the count (default 50).
   */
  @Get('ondemand')
  listOnDemand(@Query('limit') limit?: string): Promise<OnDemandRun[]> {
    return this.runState.listOnDemandRuns(this.parseLimit(limit));
  }

  private parseLimit(limit?: string): number {
    const n = limit ? parseInt(limit, 10) : 50;
    return Number.isFinite(n) && n > 0 ? n : 50;
  }

  /** A batch plus all its per-(game,featureMode) job runs with level scores. */
  @Get(':runId')
  async detail(
    @Param('runId') runId: string,
  ): Promise<{ batch: BatchRun; jobs: JobRun[] }> {
    const batch = await this.runState.getBatchRun(runId);
    if (!batch) throw new NotFoundException(`run ${runId} not found`);
    const jobs = await this.runState.getJobRuns(runId);
    return { batch, jobs };
  }

  /**
   * Retry a terminally-failed job. Atomically resets the job state and decrements
   * the batch's failedCount (race-safe — see RunStateService.resetJobForRetry),
   * then re-enqueues the same jobId so the retried run rejoins its batch.
   *
   * POST /runs/:runId/jobs/:jobId/retry
   * @throws 404 if the job doesn't exist, 409 if it is not a terminal failure.
   */
  @Post(':runId/jobs/:jobId/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  async retryJob(
    @Param('runId') runId: string,
    @Param('jobId') jobId: string,
  ): Promise<{ jobId: string; runId: string; requeued: true }> {
    const job = await this.runState.resetJobForRetry(jobId);

    // Rebuild the wire payload from the persisted descriptors. enqueuedBy is
    // 'admin' (this retry came from the dashboard); the original triggerType is
    // preserved so the job stays attributed to its batch.
    const payload: WvJobPayload = {
      runId: job.runId,
      jobId: job.jobId,
      gameId: job.gameId,
      featureMode: job.featureMode,
      windowStart: new Date(job.windowStart).toISOString(),
      windowEnd: new Date(job.windowEnd).toISOString(),
      windowMinutes: job.windowMinutes,
      triggerType: job.triggerType,
      enqueuedAt: new Date().toISOString(),
      enqueuedBy: 'admin',
    };
    await this.producer.requeueJob(payload);

    return { jobId: job.jobId, runId: job.runId, requeued: true };
  }
}
