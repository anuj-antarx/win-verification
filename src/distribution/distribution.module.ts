import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { FftModule } from '../fft/fft.module';
import { GamesModule } from '../games/games.module';
import { DistributionController } from './distribution.controller';
import { DistributionService } from './distribution.service';
import { WinVector, WinVectorSchema } from './schemas/win-vector.schema';

@Module({
  imports: [
    MongooseModule.forFeature([{ name: WinVector.name, schema: WinVectorSchema }]),
    FftModule,
    GamesModule,
  ],
  controllers: [DistributionController],
  providers: [DistributionService],
  exports: [DistributionService],
})
export class DistributionModule {}
