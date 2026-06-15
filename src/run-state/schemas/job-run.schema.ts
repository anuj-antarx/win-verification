import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';
import { LevelScoreStatus, TriggerType } from '../../shared/wv-job.types';

export type JobRunDocument = JobRun & Document;

/** Lifecycle of a single job execution. */
export type JobRunStatus =
  | 'pending'
  | 'processing'
  | 'success'
  | 'failed'
  | 'retrying';

/**
 * Per-level scoring result, embedded in {@link JobRun.levelScores}. A single
 * (gameId, featureMode) job derives every level from one labeling pass, so all
 * entries here are mutually consistent (their `totalRounds` reconcile against
 * the job's `roundsProcessed`).
 */
@Schema({ _id: false })
export class LevelScore {
  @Prop({ required: true })
  level: number;

  @Prop({ required: true })
  totalRounds: number;

  /**
   * Scoring outcome. Anything other than `scored` is a recorded failure for this
   * level (the win vector is missing/invalid, or scoring errored) — surfaced on
   * the dashboard rather than masked behind a neutral score.
   */
  @Prop({ required: true, default: 'scored' })
  status: LevelScoreStatus;

  /** Reason this level was not scored (set when `status !== 'scored'`). */
  @Prop()
  error?: string;

  @Prop({ required: true })
  score: number;

  @Prop({ required: true })
  isAnomaly: boolean;

  @Prop({ required: true })
  observedTotal: number;

  @Prop({ required: true })
  theoreticalMean: number;

  @Prop({ type: [Number], default: [] })
  convolutionPowersUsed: number[];

  @Prop({ default: 0 })
  cacheHits: number;

  @Prop({ default: 0 })
  cacheMisses: number;

  @Prop({ default: 0 })
  distributionSize: number;
}

export const LevelScoreSchema = SchemaFactory.createForClass(LevelScore);

/**
 * One document per job execution (collection `wv_job_runs`).
 *
 * Granularity is one job per (gameId, featureMode); the per-level breakdown
 * lives in {@link levelScores}. The deterministic `jobId` is a unique index and
 * the idempotency key: every write is a
 * `findOneAndUpdate({ jobId }, …, { upsert: true })`, never a blind insert, so
 * a worker restart or BullMQ retry re-targets the same document.
 *
 * `firstRoundId`/`lastRoundId` are reproducibility anchors — given a job-run
 * record you can re-query `gameroundhistories` for the exact window that was
 * scored.
 */
@Schema({ collection: 'wv_job_runs', timestamps: false })
export class JobRun {
  @Prop({ required: true, unique: true, index: true })
  jobId: string;

  @Prop({ required: true, index: true })
  runId: string;

  @Prop({ required: true })
  bullJobId: string;

  @Prop({ required: true })
  gameId: string;

  @Prop({ required: true })
  featureMode: number;

  @Prop({ required: true })
  triggerType: TriggerType;

  @Prop({ required: true, default: 'pending' })
  status: JobRunStatus;

  @Prop({ default: 0 })
  attemptNumber: number;

  @Prop({ default: 0 })
  maxAttempts: number;

  @Prop({ required: true })
  windowStart: Date;

  @Prop({ required: true })
  windowEnd: Date;

  @Prop({ required: true })
  windowMinutes: number;

  // ── Round tracking ──────────────────────────────────────────────────────
  @Prop({ default: 0 })
  roundsQueried: number;

  @Prop({ default: 0 })
  roundsProcessed: number;

  @Prop()
  firstRoundId?: string;

  @Prop()
  lastRoundId?: string;

  // ── Result (per gamble level) ─────────────────────────────────────────────
  @Prop({ type: [LevelScoreSchema], default: [] })
  levelScores: LevelScore[];

  /** Anomalies detected across this job's levels. */
  @Prop({ default: 0 })
  anomalyCount: number;

  /**
   * Idempotency latch for the batch counters. Flips false→true exactly once, in
   * the same atomic update that terminalises the job. A BullMQ at-least-once
   * redelivery finds it already true and is skipped, so completedCount /
   * failedCount / anomalyCount can never double-count a replayed job.
   */
  @Prop({ default: false })
  batchCounted: boolean;

  // ── Timing ──────────────────────────────────────────────────────────────
  @Prop({ required: true })
  enqueuedAt: Date;

  @Prop()
  startedAt?: Date;

  @Prop()
  completedAt?: Date;

  @Prop()
  durationMs?: number;

  @Prop()
  roundsFetchDurationMs?: number;

  /** Total wall-clock spent in worker-thread convolutions across all levels. */
  @Prop()
  convolutionDurationMs?: number;

  // ── Failure ─────────────────────────────────────────────────────────────
  @Prop()
  error?: string;

  @Prop()
  errorStack?: string;

  @Prop()
  willRetry?: boolean;
}

export const JobRunSchema = SchemaFactory.createForClass(JobRun);

// Idempotency + audit/query indexes (jobId unique index declared on the prop).
JobRunSchema.index({ runId: 1, status: 1 });
JobRunSchema.index({ completedAt: 1 });
JobRunSchema.index({ gameId: 1, featureMode: 1, completedAt: 1 });
