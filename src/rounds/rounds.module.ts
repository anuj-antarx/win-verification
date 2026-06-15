import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { RoundsService } from './rounds.service';
import { GameRound, GameRoundSchema } from './schemas/game-round.schema';

@Module({
  imports: [MongooseModule.forFeature([{ name: GameRound.name, schema: GameRoundSchema }])],
  providers: [RoundsService],
  exports: [RoundsService],
})
export class RoundsModule {}
