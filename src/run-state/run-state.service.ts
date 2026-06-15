import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { BatchRun, BatchRunDocument } from './schemas/batch-run.schema';
import { JobRun, JobRunDocument, LevelScore } from './schemas/job-run.schema';
import { OnDemandRun, OnDemandRunDocument } from './schemas/ondemand-run.schema';
import { LevelScore as MonitorLevelScore } from '../win-verification/dto/monitor-result.dto';
import { WvJobPayload, TriggerType } from '../shared/wv-job.types';

/** Fields the worker records when a job starts processing. */
export interface JobProcessingInit {
  bullJobId: string;
  attemptNumber: number;
  maxAttempts: number;
  startedAt: Date;
}

/** Result fields recorded on successful job completion (one per game,featureMode). */
export interface JobSuccessFields {
  roundsQueried: number;
  roundsProcessed: number;
  firstRoundId?: string;
  lastRoundId?: string;
  levelScores: LevelScore[];
  anomalyCount: number;
  startedAt: Date;
  completedAt: Date;
  durationMs: number;
  roundsFetchDurationMs: number;
  convolutionDurationMs: number;
}

/** Diagnostics recorded when a job attempt fails (terminally or pending retry). */
export interface JobFailureFields {
  error: string;
  errorStack?: string;
  willRetry: boolean;
  attemptNumber: number;
  maxAttempts: number;
  completedAt: Date;
  durationMs: number;
}

/**
 * Single owner of all writes to `wv_batch_runs` and `wv_job_runs`.
 *
 * Concurrency contract:
 *  - Every job-run write is a `findOneAndUpdate({ jobId }, …, { upsert: true })`
 *    so two workers (or a retry after a crash) converge on one document.
 *  - Every batch counter mutation uses `$inc` so concurrent completions never
 *    clobber each other.
 *  - Batch terminalisation is guarded by a `status` filter so the transition to
 *    completed/partial happens at most once.
 */
@Injectable()
export class RunStateService {
  private readonly logger = new Logger(RunStateService.name);

  constructor(
    @InjectModel(BatchRun.name)
    private readonly batchModel: Model<BatchRunDocument>,
    @InjectModel(JobRun.name)
    private readonly jobModel: Model<JobRunDocument>,
    @InjectModel(OnDemandRun.name)
    private readonly onDemandModel: Model<OnDemandRunDocument>,
  ) {}

  // ── Read API (for the admin UI / observability) ──────────────────────────

  /** Most-recent batch runs first. */
  async listBatchRuns(limit = 50): Promise<BatchRun[]> {
    return this.batchModel
      .find()
      .sort({ enqueuedAt: -1 })
      .limit(limit)
      .lean<BatchRun[]>()
      .exec();
  }

  /** A single batch run by id, or null. */
  async getBatchRun(runId: string): Promise<BatchRun | null> {
    return this.batchModel.findOne({ runId }).lean<BatchRun>().exec();
  }

  /** All job runs for a batch, ordered by featureMode. */
  async getJobRuns(runId: string): Promise<JobRun[]> {
    return this.jobModel
      .find({ runId })
      .sort({ featureMode: 1 })
      .lean<JobRun[]>()
      .exec();
  }

  /** Most-recent on-demand (synchronous) runs first. */
  async listOnDemandRuns(limit = 50): Promise<OnDemandRun[]> {
    return this.onDemandModel
      .find()
      .sort({ computedAt: -1 })
      .limit(limit)
      .lean<OnDemandRun[]>()
      .exec();
  }

  /**
   * Persist one on-demand scoring result. `anomalyCount` is derived from the
   * level scores here so callers can't forget it; the stored record is an
   * immutable snapshot (no upsert — every run is its own row).
   */
  async createOnDemandRun(run: {
    gameId: string;
    featureMode: number;
    windowStart: Date;
    windowEnd: Date;
    totalRoundsAnalyzed: number;
    levelScores: MonitorLevelScore[];
    triggeredBy: string;
    durationMs: number;
    computedAt: Date;
  }): Promise<OnDemandRun> {
    const anomalyCount = run.levelScores.filter((s) => s.isAnomaly).length;
    const doc = await this.onDemandModel.create({ ...run, anomalyCount });
    return doc.toObject();
  }

  // ── Batch run ─────────────────────────────────────────────────────────────

  /**
   * Create (or re-assert) the batch document in `enqueuing` state before any
   * job is added to the queue, so a failed enqueue still leaves a record.
   *
   * Idempotent via upsert on the unique `runId`; safe to call twice for the
   * same run without throwing a duplicate-key error.
   *
   * @throws never under normal operation; Mongo connectivity errors propagate.
   */
  async createBatchEnqueuing(args: {
    runId: string;
    triggerType: TriggerType;
    triggeredBy: string;
    windowStart: Date;
    windowEnd: Date;
    windowMinutes: number;
    gameIds: string[];
    enqueuedAt: Date;
    jobCount: number;
  }): Promise<void> {
    await this.batchModel.findOneAndUpdate(
      { runId: args.runId },
      {
        $set: {
          triggerType: args.triggerType,
          triggeredBy: args.triggeredBy,
          status: 'enqueuing',
          windowStart: args.windowStart,
          windowEnd: args.windowEnd,
          windowMinutes: args.windowMinutes,
          gameIds: args.gameIds,
          enqueuedAt: args.enqueuedAt,
          // jobCount is known up front (combos are computed before addBulk) and
          // set here, NOT after enqueue: otherwise a job that completes before
          // the producer records jobCount would see jobCount=0, skip
          // terminalisation, and leave the batch stuck forever.
          jobCount: args.jobCount,
        },
        $setOnInsert: {
          runId: args.runId,
          completedCount: 0,
          failedCount: 0,
          anomalyCount: 0,
        },
      },
      { upsert: true },
    );
  }

  /** Flip the batch to `enqueued` once addBulk succeeded (jobCount already set). */
  async markBatchEnqueued(runId: string): Promise<void> {
    await this.batchModel.updateOne({ runId }, { $set: { status: 'enqueued' } });
  }

  /** Mark the batch as failed (the enqueue threw before jobs were queued). */
  async markBatchFailed(runId: string): Promise<void> {
    await this.batchModel.updateOne({ runId }, { $set: { status: 'failed' } });
  }

  /**
   * Transition a batch to its terminal state once every job has reported.
   * `partial` when at least one job failed, otherwise `completed`. The
   * `status` guard makes this a no-op on repeat calls.
   */
  private async maybeTerminalise(
    batch: BatchRunDocument | null,
  ): Promise<void> {
    if (!batch) return;
    const done = batch.completedCount + batch.failedCount;
    if (batch.jobCount <= 0 || done < batch.jobCount) return;

    const finalStatus = batch.failedCount > 0 ? 'partial' : 'completed';
    await this.batchModel.updateOne(
      { runId: batch.runId, status: { $nin: ['completed', 'partial', 'failed'] } },
      { $set: { status: finalStatus, completedAt: new Date() } },
    );
  }

  // ── Job run ───────────────────────────────────────────────────────────────

  /**
   * Mark the start of an attempt. Done as two idempotent updates:
   *  1. `$setOnInsert` to create the doc with immutable descriptors (and the
   *     `batchCounted:false` latch) — never disturbs an existing doc.
   *  2. set `processing` for this attempt, but ONLY when the job has not already
   *     succeeded (`status != 'success'`), so a replay-after-success never
   *     reopens a finished job.
   * Keyed on the unique `jobId`, so restarts/retries reuse the same record.
   */
  async markJobProcessing(
    payload: WvJobPayload,
    init: JobProcessingInit,
  ): Promise<void> {
    await this.jobModel.updateOne(
      { jobId: payload.jobId },
      {
        $setOnInsert: {
          jobId: payload.jobId,
          runId: payload.runId,
          gameId: payload.gameId,
          featureMode: payload.featureMode,
          triggerType: payload.triggerType,
          windowStart: new Date(payload.windowStart),
          windowEnd: new Date(payload.windowEnd),
          windowMinutes: payload.windowMinutes,
          enqueuedAt: new Date(payload.enqueuedAt),
          status: 'pending',
          batchCounted: false,
        },
      },
      { upsert: true },
    );

    await this.jobModel.updateOne(
      { jobId: payload.jobId, status: { $ne: 'success' } },
      {
        $set: {
          status: 'processing',
          bullJobId: init.bullJobId,
          attemptNumber: init.attemptNumber,
          maxAttempts: init.maxAttempts,
          startedAt: init.startedAt,
        },
      },
    );
  }

  /**
   * Record a successful job AND, idempotently, its contribution to the batch
   * counters.
   *
   * The `{ batchCounted: false }` filter is the claim: it flips false→true in
   * the same atomic update that writes the result. Only the delivery that wins
   * the flip (`modifiedCount === 1`) performs the batch `$inc`; a redelivered
   * duplicate matches nothing and is a no-op — so `completedCount` and
   * `anomalyCount` are exactly-once even under BullMQ at-least-once delivery.
   *
   * @throws propagates Mongo errors; callers rethrow to let BullMQ retry.
   */
  async completeJob(
    runId: string,
    jobId: string,
    fields: JobSuccessFields,
  ): Promise<void> {
    const res = await this.jobModel.updateOne(
      { jobId, batchCounted: false },
      { $set: { status: 'success', batchCounted: true, ...fields } },
    );
    if (res.modifiedCount !== 1) return; // already counted (replay) → no double-inc

    const inc: Record<string, number> = { completedCount: 1 };
    if (fields.anomalyCount > 0) inc.anomalyCount = fields.anomalyCount;

    const batch = await this.batchModel.findOneAndUpdate(
      { runId },
      { $inc: inc },
      { new: true },
    );
    await this.maybeTerminalise(batch);
  }

  /**
   * Record a TERMINAL failure (no retries left) AND, idempotently, bump the
   * batch `failedCount`. Same claim pattern as {@link completeJob}: counted at
   * most once per job. Only call when the job will not be retried, so
   * `completedCount + failedCount` never exceeds `jobCount`.
   */
  async failJobTerminal(
    runId: string,
    jobId: string,
    fields: JobFailureFields,
  ): Promise<void> {
    const res = await this.jobModel.updateOne(
      { jobId, batchCounted: false },
      { $set: { status: 'failed', batchCounted: true, ...fields } },
    );
    if (res.modifiedCount !== 1) return;

    const batch = await this.batchModel.findOneAndUpdate(
      { runId },
      { $inc: { failedCount: 1 } },
      { new: true },
    );
    await this.maybeTerminalise(batch);
  }

  /**
   * Record a non-terminal failed attempt that BullMQ will retry. No batch
   * counter changes (the job is not done). Guarded by `batchCounted:false` so a
   * slow duplicate can never overwrite an already-counted terminal state.
   */
  async markJobRetrying(jobId: string, fields: JobFailureFields): Promise<void> {
    await this.jobModel.updateOne(
      { jobId, batchCounted: false },
      { $set: { status: 'retrying', ...fields } },
    );
  }

  /**
   * Reset a TERMINALLY-FAILED job so it can be re-enqueued (operator-driven
   * retry from the dashboard). Returns the pre-reset job document, whose
   * descriptors (gameId, featureMode, window…) the caller uses to rebuild the
   * BullMQ payload.
   *
   * Race safety — this mirrors the {@link failJobTerminal} claim in reverse and
   * is the single concurrency-sensitive write of the retry path:
   *  - The claim `{ jobId, status:'failed', batchCounted:true }` together with
   *    flipping `batchCounted` true→false in the SAME atomic findOneAndUpdate
   *    means two concurrent retry requests cannot both match: the first flips
   *    the latch, the second finds nothing and is rejected. So `failedCount` is
   *    decremented exactly once, never twice.
   *  - Only a counted terminal failure is claimable, so a retry can never race
   *    an in-flight attempt (pending/processing/retrying jobs are not matched).
   *  - The owning batch is reopened to `enqueued` (clearing `completedAt`) so it
   *    no longer reads as done while the job reruns; when the retried job
   *    terminalises, {@link maybeTerminalise} recomputes partial/completed from
   *    the corrected counters.
   *
   * @throws NotFoundException if no such job exists.
   * @throws ConflictException if the job is not a counted terminal failure
   *         (e.g. still running, already reset, or succeeded).
   */
  async resetJobForRetry(jobId: string): Promise<JobRun> {
    const claimed = await this.jobModel.findOneAndUpdate(
      { jobId, status: 'failed', batchCounted: true },
      {
        $set: { status: 'pending', batchCounted: false, willRetry: true },
        $unset: { error: '', errorStack: '', completedAt: '', durationMs: '' },
      },
      { new: false }, // pre-image: carries the descriptors needed to re-enqueue
    );

    if (!claimed) {
      const existing = await this.jobModel.findOne({ jobId }).lean<JobRun>();
      if (!existing) throw new NotFoundException(`job ${jobId} not found`);
      throw new ConflictException(
        `job ${jobId} is not retryable (status=${existing.status})`,
      );
    }

    // Only the winning claim reaches here → adjust counters and reopen the batch
    // exactly once. completed + failed drops below jobCount, so the batch is no
    // longer terminal until the retried job reports.
    await this.batchModel.updateOne(
      { runId: claimed.runId },
      { $inc: { failedCount: -1 }, $set: { status: 'enqueued' }, $unset: { completedAt: '' } },
    );

    this.logger.log(
      `Reset job ${jobId} (run ${claimed.runId}) for retry — failedCount decremented, batch reopened`,
    );
    return claimed;
  }
}
