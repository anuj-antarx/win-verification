import { IsArray, IsInt, IsNumber, IsString, Min } from 'class-validator';
import { Type } from 'class-transformer';

/** Body for POST /games — create or replace a game config. */
export class UpsertGameConfigDto {
  @IsString()
  gameId: string;

  @IsString()
  name: string;

  @IsInt()
  @Min(0)
  @Type(() => Number)
  variant: number;

  @IsArray()
  @IsInt({ each: true })
  featureModes: number[];

  @IsNumber()
  @Type(() => Number)
  creditsPerBet: number;

  @IsArray()
  @IsInt({ each: true })
  allowedGambleModes: number[];

  @IsArray()
  @IsInt({ each: true })
  gambleLevels: number[];

  @IsInt()
  @Min(1)
  @Type(() => Number)
  maxDistSize: number;
}
