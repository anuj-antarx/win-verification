import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type GameRoundDocument = GameRound & Document;

@Schema({ collection: 'gameroundhistories', timestamps: false })
export class GameRound {
  @Prop({ required: true, index: true }) gameId: string;
  @Prop({ index: true }) featureMode: number;
  @Prop() gambleOffered: boolean;
  @Prop({ index: true }) updatedAt: Date;
  @Prop({ type: [], default: [] }) data: Record<string, any>[];
}

export const GameRoundSchema = SchemaFactory.createForClass(GameRound);
GameRoundSchema.index({ gameId: 1, featureMode: 1, updatedAt: 1 });
