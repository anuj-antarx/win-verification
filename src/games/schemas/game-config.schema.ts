import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type GameConfigDocument = GameConfig & Document;

/**
 * Per-game configuration for the Win verification (collection `wv_game_configs`).
 * Source of truth for the games registry — replaces the old hardcoded array.
 *
 * NOTE: deliberately namespaced `wv_*` so it does NOT collide with the rgs
 * platform's own `gameconfigs` collection (game definitions/paytables), which
 * has an unrelated schema. `maxDistSize` is the canonical win-vector length for
 * the game: uploads shorter than this are zero-padded up to it on ingest.
 */
@Schema({ collection: 'wv_game_configs', timestamps: true })
export class GameConfig {
  @Prop({ required: true, unique: true, index: true })
  gameId: string;

  /** Human-readable label. In production, sourced from the platform's game name
   *  (kept or renamed when the monitor config is created). Descriptive only. */
  @Prop({ default: '' })
  name: string;

  /** RTP variant of the game (e.g. 94 = the 94% RTP build). Descriptive only. */
  @Prop({ default: 0 })
  variant: number;

  @Prop({ type: [Number], default: [] })
  featureModes: number[];

  @Prop({ default: 1 })
  creditsPerBet: number;

  @Prop({ type: [Number], default: [] })
  allowedGambleModes: number[];

  @Prop({ type: [Number], default: [] })
  gambleLevels: number[];

  /** Canonical win-vector length for this game; uploads are zero-padded to it. */
  @Prop({ required: true })
  maxDistSize: number;
}

export const GameConfigSchema = SchemaFactory.createForClass(GameConfig);
