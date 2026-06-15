import { Inject, Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { WV_QUEUE } from '../shared/bullmq.constants';
import { EnqueuedBy, WvJobPayload, TriggerType } from '../shared/wv-job.types';
import { GamesService } from '../games/games.service';
import { RunStateService } from '../run-state/run-state.service';

/** Options accepted by {@link ProducerService.enqueueRun}. */
export interface EnqueueRunOptions {
  triggerType: TriggerType;
  enqueuedBy: EnqueuedBy;
  windowMinutes: number;
}

/** Summary returned to the caller after a successful enqueue. */
export interface EnqueueRunResult {
  runId: string;
  jobCount: number;
}

/** Per-second milliseconds — window arithmetic is done in ms. */
const MS_PER_MINUTE = 60 * 1000;

/**
 * Single point of truth for enqueuing a win-verification run. Both the NestJS
 * cron and the HTTP `/win-verification/trigger` endpoint call this so the enqueue
 * semantics, idempotency, and batch bookkeeping live in exactly one place.
 */
@Injectable()
export class ProducerService {
  private readonly logger = new Logger(ProducerService.name);

  constructor(
    @Inject(WV_QUEUE) private readonly queue: Queue,
    private readonly gamesService: GamesService,
    private readonly runState: RunStateService,
  ) {}

  /**
   * Enumerates every (game × gamble-eligible featureMode × gambleLevel)
   * combination, records a `wv_batch_runs` document, and bulk-enqueues one
   * job per combination.
   *
   * Ordering guarantees, for debuggability:
   *  1. The batch document is written in `enqueuing` state **before** `addBulk`,
   *     so a failed enqueue still leaves a forensic record.
   *  2. On success the batch flips to `enqueued` with the final `jobCount`.
   *  3. On `addBulk` failure the batch flips to `failed` and the error rethrows.
   *
   * Idempotency: each job is added with `jobId` set to the deterministic
   * `${runId}:${gameId}:${fm}:${level}`. BullMQ deduplicates by `jobId`, so a
   * retried enqueue within the same run is a no-op rather than a double-count.
   *
   * @returns the generated `runId` and the number of jobs enqueued.
   * @throws Error rethrown from BullMQ if `addBulk` fails (after marking the
   *         batch `failed`). Mongo errors from the bookkeeping writes propagate.
   */
  async enqueueRun(options: EnqueueRunOptions): Promise<EnqueueRunResult> {
    const { triggerType, enqueuedBy, windowMinutes } = options;

    // Cross-run dedup for SCHEDULED runs: derive the runId from the floored
    // window slot, not the raw clock. If both the in-process @Cron and the k8s
    // CronJob fire for the same window, they compute the SAME runId — hence the
    // same deterministic jobIds — so BullMQ collapses them into one run and the
    // window is scored once, not twice. Manual triggers keep a unique runId so an
    // operator can always force a fresh re-run. (createBatchEnqueuing upserts on
    // runId and jobs upsert on jobId, so a repeated scheduled runId is a no-op.)
    const now = Date.now();
    const windowMs = windowMinutes * MS_PER_MINUTE;
    const slot = triggerType === 'scheduled' ? Math.floor(now / windowMs) * windowMs : now;
    const runId = `run-${triggerType[0]}-${slot}`;
    const enqueuedAt = new Date();
    const windowEnd = enqueuedAt;
    const windowStart = new Date(windowEnd.getTime() - windowMinutes * MS_PER_MINUTE);

    const payloads = this.buildPayloads({
      runId,
      triggerType,
      enqueuedBy,
      windowStart,
      windowEnd,
      windowMinutes,
      enqueuedAt,
    });
    const gameIds = [...new Set(payloads.map((p) => p.gameId))];

    this.logger.log(
      `Enqueuing run ${runId} (${triggerType}/${enqueuedBy}): ` +
        `${payloads.length} job(s) across ${gameIds.length} game(s)`,
    );

    await this.runState.createBatchEnqueuing({
      runId,
      triggerType,
      triggeredBy: enqueuedBy,
      windowStart,
      windowEnd,
      windowMinutes,
      gameIds,
      enqueuedAt,
      // Known before addBulk; recording it now (not after) avoids the
      // "all jobs finish before jobCount is set" stuck-batch race.
      jobCount: payloads.length,
    });

    try {
      await this.queue.addBulk(
        payloads.map((payload) => ({
          name: 'convolve',
          data: payload,
          opts: {
            jobId: payload.jobId,
            attempts: 3,
            backoff: { type: 'exponential', delay: 2000 },
            removeOnComplete: { count: 500 },
            removeOnFail: { count: 200 },
          },
        })),
      );
    } catch (err) {
      await this.runState.markBatchFailed(runId);
      this.logger.error(
        `addBulk failed for run ${runId}: ${(err as Error).message}`,
      );
      throw err;
    }

    await this.runState.markBatchEnqueued(runId);
    this.logger.log(`Run ${runId} enqueued: ${payloads.length} job(s)`);

    return { runId, jobCount: payloads.length };
  }

  /**
   * Re-enqueue a single job (operator-driven retry of a terminally-failed job).
   * The job state must already have been reset via
   * {@link RunStateService.resetJobForRetry} — this method only touches BullMQ.
   *
   * BullMQ deduplicates by `jobId`, and `removeOnFail` retains the original
   * failed job, so the stale job is removed first; otherwise the re-add would be
   * a silent no-op. The job is not active (only terminal failures are
   * retryable), so removal is safe.
   */
  async requeueJob(payload: WvJobPayload): Promise<void> {
    await this.queue.remove(payload.jobId).catch((err) => {
      // A missing job is fine (already evicted); log anything else and proceed —
      // the add below is what matters.
      this.logger.debug(`remove(${payload.jobId}) before requeue: ${(err as Error).message}`);
    });
    await this.queue.add('convolve', payload, {
      jobId: payload.jobId,
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { count: 500 },
      removeOnFail: { count: 200 },
    });
    this.logger.log(`Requeued job ${payload.jobId} (run ${payload.runId})`);
  }

  /**
   * Expands the static game configuration into one fully-populated job payload
   * per gamble-eligible (game, featureMode) combination. Mirrors the cron's
   * existing gating: featureModes that do not offer gambling are skipped. Each
   * job scores all of that feature-mode's gamble levels internally, so the
   * level dimension is intentionally NOT a job boundary.
   */
  private buildPayloads(common: {
    runId: string;
    triggerType: TriggerType;
    enqueuedBy: EnqueuedBy;
    windowStart: Date;
    windowEnd: Date;
    windowMinutes: number;
    enqueuedAt: Date;
  }): WvJobPayload[] {
    const payloads: WvJobPayload[] = [];
    const windowStartIso = common.windowStart.toISOString();
    const windowEndIso = common.windowEnd.toISOString();
    const enqueuedAtIso = common.enqueuedAt.toISOString();

    for (const gameId of this.gamesService.getAllGameIds()) {
      const cfg = this.gamesService.getConfig(gameId);
      for (const featureMode of cfg.featureModes) {
        if (!this.gamesService.isGambleAllowed(gameId, featureMode)) continue;
        payloads.push({
          runId: common.runId,
          jobId: `${common.runId}:${gameId}:${featureMode}`,
          gameId,
          featureMode,
          windowStart: windowStartIso,
          windowEnd: windowEndIso,
          windowMinutes: common.windowMinutes,
          triggerType: common.triggerType,
          enqueuedAt: enqueuedAtIso,
          enqueuedBy: common.enqueuedBy,
        });
      }
    }

    return payloads;
  }
}
