import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';
import { LevelScore } from '../../win-verification/dto/monitor-result.dto';

export type OnDemandRunDocument = OnDemandRun & Document;

/**
 * One document per on-demand (synchronous) scoring run — the custom-window
 * GET/POST /win-verification path (collection `wv_ondemand_runs`).
 *
 * Deliberately SEPARATE from `wv_batch_runs`: an on-demand run has no queue
 * lifecycle, no jobs, no retries, and scores exactly one (gameId, featureMode)
 * over an operator-chosen window. Cramming it into the batch/job audit model
 * would force hollow fields (jobCount, attempts, status machine) and pollute the
 * async pipeline's health view. This record is a flat snapshot of one result.
 * The unified Runs UI reads both collections and tags each row with its source.
 */
@Schema({ collection: 'wv_ondemand_runs', timestamps: false })
export class OnDemandRun {
  @Prop({ required: true, index: true })
  gameId: string;

  @Prop({ required: true })
  featureMode: number;

  @Prop({ required: true })
  windowStart: Date;

  @Prop({ required: true })
  windowEnd: Date;

  @Prop({ required: true })
  totalRoundsAnalyzed: number;

  /** Per-level results, stored verbatim from the scoring result. */
  @Prop({ type: [Object], default: [] })
  levelScores: LevelScore[];

  @Prop({ default: 0 })
  anomalyCount: number;

  /** Who ran it — 'http' (On-Demand page) or 'admin'. */
  @Prop({ required: true })
  triggeredBy: string;

  /** Wall-clock duration of the synchronous scoring call, milliseconds. */
  @Prop({ default: 0 })
  durationMs: number;

  @Prop({ required: true, index: true })
  computedAt: Date;
}

export const OnDemandRunSchema = SchemaFactory.createForClass(OnDemandRun);
