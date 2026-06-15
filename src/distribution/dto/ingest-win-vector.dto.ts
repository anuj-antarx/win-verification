import { IsString, IsInt, IsOptional, IsNumber, Min } from 'class-validator';
import { Type } from 'class-transformer';

/**
 * Ingest a win vector from the client's sparse `multiplier;weight` text (format
 * 3). The file carries no identity, so the dashboard form supplies it via these
 * selector fields; `content` is the raw uploaded file text, parsed and validated
 * server-side (the backend is the authority — the client preview is advisory).
 */
export class IngestWinVectorDto {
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

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  resolution?: number;

  /** Raw text of the uploaded format-3 file (`<multiplier>;<weight>,` per line). */
  @IsString()
  content: string;
}
