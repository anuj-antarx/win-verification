/**
 * Wire types shared across the producer, the BullMQ worker, and the persistence
 * layer.  These are intentionally plain interfaces (no class-validator) because
 * they cross a process boundary as JSON and must serialise losslessly.
 */

/** Who/what initiated an enqueue. */
export type TriggerType = 'scheduled' | 'manual';

/** Which surface enqueued the run. */
export type EnqueuedBy = 'cron' | 'http' | 'admin';

/**
 * The full, self-describing payload carried by every job.  There is no implicit
 * state: everything the worker needs to fetch rounds, score every gamble level
 * of one feature-mode, and write an auditable result is present here.
 *
 * Granularity is one job per (gameId, featureMode). This matches the atomic unit
 * of the round-labeling step: a single labeling pass covers all of a
 * feature-mode's rounds and produces every level together, so the per-level
 * results within a job always reconcile (no cross-job random-labeling drift).
 */
export interface WvJobPayload {
  /** Batch identifier — identical for every job in one cron tick / manual run. */
  runId: string;
  /** Deterministic per-job id: `${runId}:${gameId}:${featureMode}`. */
  jobId: string;
  gameId: string;
  featureMode: number;
  /** ISO timestamp — inclusive lower bound of the analysis window. */
  windowStart: string;
  /** ISO timestamp — inclusive upper bound of the analysis window. */
  windowEnd: string;
  windowMinutes: number;
  triggerType: TriggerType;
  /** ISO timestamp captured when the job was enqueued. */
  enqueuedAt: string;
  enqueuedBy: EnqueuedBy;
}

/**
 * Outcome of scoring one level. Anything other than `scored` is a surfaced
 * failure, NOT a silently-degraded score:
 *  - `scored`              — convolution + p-score computed normally.
 *  - `no-winvector`        — no win vector stored for this (game,fm,level).
 *  - `invalid-distribution`— the stored vector is structurally unusable.
 *  - `error`               — an unexpected failure while scoring this level.
 */
export type LevelScoreStatus =
  | 'scored'
  | 'no-winvector'
  | 'invalid-distribution'
  | 'error';

/**
 * Per-level scoring result produced within a single (gameId, featureMode) job.
 * Stored as an element of `wv_job_runs.levelScores`.
 */
export interface LevelResult {
  level: number;
  /** Rounds attributed to this level by the (single) labeling pass. */
  totalRounds: number;
  /** Outcome of scoring this level; only `scored` carries a meaningful `score`. */
  status: LevelScoreStatus;
  /** Reason this level was not scored (set when `status !== 'scored'`). */
  error?: string;
  /** Right-tail score P(X >= observed); ~0 = high anomaly, ~1 = low anomaly. */
  score: number;
  isAnomaly: boolean;
  /** The observed total normalised win (the X the score is computed against). */
  observedTotal: number;
  /** K × mean of the single-spin distribution — diagnostic expected total. */
  theoreticalMean: number;
  /** Powers of two summed to K for this level's convolution. */
  convolutionPowersUsed: number[];
  cacheHits: number;
  cacheMisses: number;
  distributionSize: number;
}

/**
 * Result of a K-fold self-convolution executed in a worker thread, including
 * the observability metadata the job-run audit record requires.
 */
export interface ConvolveResult {
  /** Final K-round summed distribution (probability per bin). */
  prob: number[];
  /** Support values (win amount) aligned 1:1 with {@link prob}. */
  support: number[];
  /** Bin step size of the returned distribution. */
  resolution: number;
  /** Powers of two that summed to K (the convolution decomposition). */
  powersUsed: number[];
  /** Power-of-two intermediates served from the on-disk cache. */
  cacheHits: number;
  /** Power-of-two intermediates computed fresh (and persisted). */
  cacheMisses: number;
  /** Length of the final {@link prob} array. */
  distributionSize: number;
}

/** Arguments passed to the worker-thread script via `workerData`. */
export interface FftThreadInput {
  prob: number[];
  resolution: number;
  k: number;
  maxSize: number;
  /**
   * Absolute directory holding this distribution's `{power}.bin` cache files,
   * already resolved to `${FFT_CACHE_DIR}/${gameId}/${fm}/${level}`.  Empty
   * string disables on-disk caching for the call.
   */
  cacheDir: string;
}

/** Message posted back from the worker thread on success. */
export type FftThreadSuccess = ConvolveResult;

/** Message posted back from the worker thread on failure. */
export interface FftThreadError {
  error: string;
  stack?: string;
}
