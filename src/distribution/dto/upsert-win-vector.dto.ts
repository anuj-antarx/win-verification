import { IsString, IsInt, IsArray, IsNumber, IsOptional, Min } from 'class-validator';
import { Type } from 'class-transformer';

export class UpsertWinVectorDto {
  @IsString()
  gameId: string;

  @IsInt()
  @Min(0)
  @Type(() => Number)
  featureMode: number;

  @IsInt()
  @Min(1)
  @Type(() => Number)
  gambleLevel: number;

  @IsArray()
  @IsNumber({}, { each: true })
  prob: number[];

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  resolution?: number;
}
