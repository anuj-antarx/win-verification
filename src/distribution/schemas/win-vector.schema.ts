import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type WinVectorDocument = WinVector & Document;

@Schema({ collection: 'winvectors', timestamps: true })
export class WinVector {
  @Prop({ required: true, index: true }) gameId: string;
  @Prop({ required: true, index: true }) featureMode: number;
  @Prop({ required: true, index: true }) gambleLevel: number;
  @Prop({ required: true, type: [Number] }) prob: number[];
  @Prop({ required: true, default: 0.1 }) resolution: number;
}

export const WinVectorSchema = SchemaFactory.createForClass(WinVector);
WinVectorSchema.index({ gameId: 1, featureMode: 1, gambleLevel: 1 }, { unique: true });
