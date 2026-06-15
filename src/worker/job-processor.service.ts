import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job } from 'bullmq';
import { RoundsService } from '../rounds/rounds.service';
import { DistributionService } from '../distribution/distribution.service';
import { FftService } from '../fft/fft.service';
import { GamesService } from '../games/games.service';
import { RunStateService } from '../run-state/run-state.service';
import { IDistribution } from '../common/interfaces/distribution.interface';
import {
  IGameRound,
  ILabeledLevel,
} from '../common/interfaces/round.interface';
import { computeProbScore } from '../common/utils/math.utils';
import { InvalidDistributionError } from '../common/errors/invalid-distribution.error';
import { LevelResult, LevelScoreStatus, WvJobPayload } from '../shared/wv-job.types';

/** Lean round documents always carry `_id`; expose it for reproducibility anchors. */
type RoundWithId = IGameRound & { _id: unknown };

/** Default BullMQ attempt budget if the job somehow lacks an explicit option. */
const DEFAULT_MAX_ATTEMPTS = 3;

/** Aggregated outcome of scoring one (gameId, featureMode) over its window. */
interface FeatureModeResult {
  levelScores: LevelResult[];
  anomalyCount: number;
  roundsQueried: number;
  roundsProcessed: number;
  firstRoundId?: string;
  lastRoundId?: string;
  roundsFetchDurationMs: number;
  convolutionDurationMs: number;
}

/**
 * Executes a single RTP convolution job: scores one (gameId, featureMode) over
 * the job's window — every gamble level — and writes a fully-auditable
 * `wv_job_runs` record plus atomic `wv_batch_runs` counters.
 *
 * Crucially, all levels are derived from a SINGLE round-labeling pass (the same
 * approach as the synchronous WinVerificationService), so the per-level results
 * reconcile against each other. Splitting the job per level would re-run the
 * random labeling independently per level and the totals would not add up.
 */
@Injectable()
export class JobProcessorService {
  private readonly logger = new Logger(JobProcessorService.name);

  constructor(
    private readonly roundsService: RoundsService,
    private readonly distributionService: DistributionService,
    private readonly fftService: FftService,
    private readonly gamesService: GamesService,
    private readonly runState: RunStateService,
    private readonly config: ConfigService,
  ) {}

  /**
   * BullMQ job handler. Runs the timed pipeline, persists results, and either
   * resolves (success) or rethrows (so BullMQ schedules the configured retry).
   *
   * Every `wv_job_runs` write is an upsert on `jobId`, so a worker restart or
   * a BullMQ retry re-targets the same document rather than inserting a
   * duplicate. The `wv_batch_runs.failedCount` is only incremented on a
   * terminal failure (no retry remaining) so `completed + failed` never exceeds
   * `jobCount`.
   *
   * @param job the BullMQ job whose `data` is an {@link WvJobPayload}.
   * @throws rethrows any non-recoverable processing error after recording it,
   *         to hand control back to BullMQ's retry/backoff machinery.
   */
  async process(job: Job<WvJobPayload>): Promise<{ anomalyCount: number; levels: number }> {
    const payload = job.data;
    const startedAt = new Date();
    const t0 = Date.now();
    const attemptNumber = job.attemptsMade + 1;
    const maxAttempts = job.opts.attempts ?? DEFAULT_MAX_ATTEMPTS;
    const bullJobId = job.id ?? payload.jobId;

    this.logger.log(
      `JOB START run=${payload.runId} job=${payload.jobId} ` +
        `game=${payload.gameId} fm=${payload.featureMode} ` +
        `attempt=${attemptNumber}/${maxAttempts}`,
    );

    try {
      await this.runState.markJobProcessing(payload, {
        bullJobId,
        attemptNumber,
        maxAttempts,
        startedAt,
      });

      const result = await this.scoreFeatureMode(payload);

      const completedAt = new Date();
      const durationMs = Date.now() - t0;

      // completeJob writes the result AND bumps the batch counters in one
      // idempotent claim — a redelivered duplicate won't double-count.
      await this.runState.completeJob(payload.runId, payload.jobId, {
        roundsQueried: result.roundsQueried,
        roundsProcessed: result.roundsProcessed,
        firstRoundId: result.firstRoundId,
        lastRoundId: result.lastRoundId,
        levelScores: result.levelScores,
        anomalyCount: result.anomalyCount,
        startedAt,
        completedAt,
        durationMs,
        roundsFetchDurationMs: result.roundsFetchDurationMs,
        convolutionDurationMs: result.convolutionDurationMs,
      });

      for (const ls of result.levelScores) {
        if (!ls.isAnomaly) continue;
        this.logger.warn(
          `ANOMALY run=${payload.runId} job=${payload.jobId} ` +
            `game=${payload.gameId} fm=${payload.featureMode} lvl=${ls.level} ` +
            `score=${ls.score.toFixed(6)} observed=${ls.observedTotal.toFixed(4)} ` +
            `mean=${ls.theoreticalMean.toFixed(4)} rounds=${ls.totalRounds} ` +
            `window=[${payload.windowStart}..${payload.windowEnd}]`,
        );
      }

      this.logger.log(
        `JOB DONE run=${payload.runId} job=${payload.jobId} ` +
          `game=${payload.gameId} fm=${payload.featureMode} ` +
          `levels=${result.levelScores.length} anomalies=${result.anomalyCount} durationMs=${durationMs}`,
      );

      return { anomalyCount: result.anomalyCount, levels: result.levelScores.length };
    } catch (err) {
      const e = err as Error;
      const willRetry = attemptNumber < maxAttempts;
      const completedAt = new Date();
      const durationMs = Date.now() - t0;

      const failFields = {
        error: e.message,
        errorStack: e.stack,
        willRetry,
        attemptNumber,
        maxAttempts,
        completedAt,
        durationMs,
      };

      // Bump failedCount only on TERMINAL failure (and exactly once, via the
      // batchCounted claim). Retryable attempts only record diagnostics, so the
      // batch math (completed + failed === jobCount) stays exact across retries.
      if (willRetry) {
        await this.runState.markJobRetrying(payload.jobId, failFields);
      } else {
        await this.runState.failJobTerminal(payload.runId, payload.jobId, failFields);
      }

      this.logger.error(
        `JOB FAIL run=${payload.runId} job=${payload.jobId} ` +
          `attempt=${attemptNumber}/${maxAttempts} willRetry=${willRetry}: ${e.message}`,
        e.stack,
      );

      // Rethrow so BullMQ applies its retry/backoff policy.
      throw err;
    }
  }

  /**
   * Fetches the window's rounds once, runs a single weighted labeling pass to
   * bucket every round into a level, then convolves and scores each non-empty
   * level in a worker thread. This mirrors WinVerificationService.runMonitor but
   * uses the off-main-thread {@link FftService.convolveKInThread} and persists
   * per-level audit detail.
   *
   * @throws rethrows non-NotFound errors (e.g. a worker-thread crash) so the
   *         outer handler can retry. A missing win vector (NotFoundException)
   *         for one level is logged and that level is skipped, not retried.
   */
  private async scoreFeatureMode(payload: WvJobPayload): Promise<FeatureModeResult> {
    const { gameId, featureMode } = payload;
    const windowStart = new Date(payload.windowStart);
    const windowEnd = new Date(payload.windowEnd);

    // ── Step: fetch rounds once (timed) ──────────────────────────────────────
    const fetchStart = Date.now();
    const [allRounds, gambleRounds] = await Promise.all([
      this.roundsService.getRoundsInWindow(gameId, featureMode, windowStart, windowEnd),
      this.roundsService.getRoundsInWindow(gameId, featureMode, windowStart, windowEnd, true),
    ]);
    const roundsFetchDurationMs = Date.now() - fetchStart;
    const roundsQueried = allRounds.length;

    // Reproducibility anchors: earliest/latest round in the window by updatedAt.
    const sorted = [...(allRounds as RoundWithId[])].sort(
      (a, b) => new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime(),
    );
    const firstRoundId = sorted.length > 0 ? String(sorted[0]._id) : undefined;
    const lastRoundId =
      sorted.length > 0 ? String(sorted[sorted.length - 1]._id) : undefined;

    // ── Step: single labeling pass → all levels at once ──────────────────────
    const labeledMap = await this.labelAllLevels(payload, allRounds, gambleRounds);

    const thresholdLow = this.config.get<number>('monitor.anomalyThresholdLow', 0.01);
    const thresholdHigh = this.config.get<number>('monitor.anomalyThresholdHigh', 0.99);

    const levelScores: LevelResult[] = [];
    let anomalyCount = 0;
    let roundsProcessed = 0;
    let convolutionDurationMs = 0;

    // ── Step: convolve + score each non-empty level ──────────────────────────
    for (const [level, labeled] of labeledMap.entries()) {
      if (labeled.totalRounds === 0) continue;
      roundsProcessed += labeled.totalRounds;

      const k = labeled.totalRounds;
      const observedTotal = labeled.totalNormalizedWin;
      const distKey = `${gameId}:${featureMode}:${level}`;

      let status: LevelScoreStatus = 'scored';
      let levelError: string | undefined;
      let score = 0;
      let isAnomaly = false;
      let theoreticalMean = 0;
      let convolutionPowersUsed: number[] = [];
      let cacheHits = 0;
      let cacheMisses = 0;
      let distributionSize = 0;

      // Data errors (missing/invalid win vector) are DETERMINISTIC: retrying the
      // job would fail this level identically, so we record the reason on the
      // level and move on WITHOUT rethrowing (no wasted BullMQ retries). Only
      // genuinely transient failures (e.g. a worker-thread crash during
      // convolution) propagate to trigger a retry.
      try {
        const dist = await this.distributionService.getDistribution(gameId, featureMode, level);
        const convStart = Date.now();
        // Downsampling threshold: defaults to the distribution's own size (no
        // extra downsampling), overridable per game later (see getDownsampleLimit).
        const maxSize = this.gamesService.getDownsampleLimit(gameId, dist.prob.length);
        const conv = await this.fftService.convolveKInThread({ dist, k, distKey, maxSize });
        convolutionDurationMs += Date.now() - convStart;

        score = computeProbScore(conv.prob, conv.support, observedTotal);
        theoreticalMean = this.expectedTotal(dist, k);
        convolutionPowersUsed = conv.powersUsed;
        cacheHits = conv.cacheHits;
        cacheMisses = conv.cacheMisses;
        distributionSize = conv.distributionSize;
        isAnomaly = score < thresholdLow || score >= thresholdHigh;
        if (isAnomaly) anomalyCount++;
      } catch (err) {
        if (err instanceof NotFoundException) {
          status = 'no-winvector';
          levelError = `no win vector stored for ${distKey}`;
          this.logger.warn(
            `No win vector for ${distKey} (run=${payload.runId} job=${payload.jobId}) — ` +
              `recording no-winvector (non-retryable)`,
          );
        } else if (err instanceof InvalidDistributionError) {
          status = 'invalid-distribution';
          levelError = err.reason;
          this.logger.error(
            `Invalid distribution ${distKey} (run=${payload.runId} job=${payload.jobId}): ` +
              `${err.reason} (non-retryable)`,
          );
        } else {
          // Transient — let BullMQ retry the whole job.
          throw err;
        }
      }

      levelScores.push({
        level,
        totalRounds: labeled.totalRounds,
        status,
        error: levelError,
        score,
        isAnomaly,
        observedTotal,
        theoreticalMean,
        convolutionPowersUsed,
        cacheHits,
        cacheMisses,
        distributionSize,
      });
    }

    levelScores.sort((a, b) => a.level - b.level);

    return {
      levelScores,
      anomalyCount,
      roundsQueried,
      roundsProcessed,
      firstRoundId,
      lastRoundId,
      roundsFetchDurationMs,
      convolutionDurationMs,
    };
  }

  /**
   * Produces the level→bucket map for the feature-mode in one pass. When no
   * gamble rounds occurred, every spin is aggregated against the lowest
   * available level (the client fallback in WinVerificationService); otherwise the
   * full weighted labeling runs. Returns an empty map when neither weights nor
   * a fallback level exist.
   */
  private async labelAllLevels(
    payload: WvJobPayload,
    allRounds: IGameRound[],
    gambleRounds: IGameRound[],
  ): Promise<Map<number, ILabeledLevel>> {
    const { gameId, featureMode } = payload;
    const { weights } = this.roundsService.computeGambleWeights(gambleRounds, featureMode);

    if (!weights.length) {
      const fallbackLevel = await this.distributionService.getLowestAvailableLevel(
        gameId,
        featureMode,
      );
      if (fallbackLevel === null) {
        this.logger.warn(
          `No win vector available for ${gameId} fm=${featureMode}; no levels to score`,
        );
        return new Map();
      }
      const bucket = this.roundsService.aggregateAll(allRounds, featureMode, fallbackLevel);
      return new Map([[fallbackLevel, bucket]]);
    }

    return this.roundsService.labelRounds(allRounds, featureMode, weights);
  }

  /**
   * Expected total normalised win over K rounds = K × mean of the (normalised)
   * single-spin distribution. Diagnostic field shown beside the observed total.
   */
  private expectedTotal(dist: IDistribution, k: number): number {
    const mass = dist.prob.reduce((a, b) => a + b, 0) || 1;
    let mean = 0;
    for (let i = 0; i < dist.prob.length; i++) {
      mean += dist.support[i] * (dist.prob[i] / mass);
    }
    return mean * k;
  }
}
