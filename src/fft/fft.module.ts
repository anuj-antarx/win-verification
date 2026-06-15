import { Module } from '@nestjs/common';
import { FftService } from './fft.service';
import { PowerStoreService } from './power-store.service';

@Module({
  providers: [FftService, PowerStoreService],
  exports: [FftService],
})
export class FftModule {}
