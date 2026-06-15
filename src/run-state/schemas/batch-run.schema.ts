import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';
import { TriggerType } from '../../shared/wv-job.types';

export type BatchRunDocument = BatchRun & Document;

/** Lifecycle of a batch run, from enqueue attempt to terminal state. */
export type BatchRunStatus =
  | 'enqueuing'
  | 'enqueued'
  | 'partial'
  | 'completed'
  | 'failed';

/**
 * One document per cron tick or manual trigger (collection `wv_batch_runs`).
 *
 * Counters (`completedCount`, `failedCount`, `anomalyCount`) are only ever
 * mutated with the MongoDB `$inc` operator from the worker so concurrent job
 * completions never lose an update. The producer owns creation and the
 * enqueuing → enqueued/failed transition.
 */
@Schema({ collection: 'wv_batch_runs', timestamps: false })
export class BatchRun {
  @Prop({ required: true, unique: true, index: true })
  runId: string;

  @Prop({ required: true })
  triggerType: TriggerType;

  @Prop({ required: true })
  triggeredBy: string;

  @Prop({ required: true, index: true, default: 'enqueuing' })
  status: BatchRunStatus;

  @Prop({ required: true })
  windowStart: Date;

  @Prop({ required: true })
  windowEnd: Date;

  @Prop({ required: true })
  windowMinutes: number;

  @Prop({ default: 0 })
  jobCount: number;

  @Prop({ default: 0 })
  completedCount: number;

  @Prop({ default: 0 })
  failedCount: number;

  @Prop({ required: true, index: true })
  enqueuedAt: Date;

  @Prop()
  completedAt?: Date;

  @Prop({ type: [String], default: [] })
  gameIds: string[];

  @Prop({ default: 0 })
  anomalyCount: number;
}

export const BatchRunSchema = SchemaFactory.createForClass(BatchRun);
