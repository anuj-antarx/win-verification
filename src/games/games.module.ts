import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { GamesService } from './games.service';
import { GamesController } from './games.controller';
import { GameConfig, GameConfigSchema } from './schemas/game-config.schema';

@Module({
  imports: [
    MongooseModule.forFeature([{ name: GameConfig.name, schema: GameConfigSchema }]),
  ],
  controllers: [GamesController],
  providers: [GamesService],
  exports: [GamesService],
})
export class GamesModule {}
