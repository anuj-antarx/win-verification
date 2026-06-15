import { IsString, IsInt, IsDateString, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';

/**
 * Body for POST /win-verification/run — a synchronous on-demand scoring run that is
 * also persisted to `wv_ondemand_runs`. Unlike the GET read endpoint, the
 * window is REQUIRED: a logged run must record exactly which window it scored.
 */
export class RunOnDemandDto {
  @IsString()
  gameId: string;

  @IsInt()
  @Min(0)
  @Max(5)
  @Type(() => Number)
  featureMode: number;

  @IsDateString()
  startTime: string;

  @IsDateString()
  endTime: string;
}
