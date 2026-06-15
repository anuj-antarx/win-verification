import { IsString, IsInt, IsOptional, IsDateString, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';

export class MonitorQueryDto {
  @IsString()
  gameId: string;

  @IsInt()
  @Min(0)
  @Max(5)
  @Type(() => Number)
  featureMode: number;

  @IsOptional()
  @IsDateString()
  startTime?: string;

  @IsOptional()
  @IsDateString()
  endTime?: string;
}
