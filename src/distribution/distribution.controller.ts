import {
  Controller,
  Post,
  Get,
  Delete,
  Body,
  Param,
  ParseIntPipe,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { DistributionService, StoredVectorValidity } from './distribution.service';
import { FftService } from '../fft/fft.service';
import { UpsertWinVectorDto } from './dto/upsert-win-vector.dto';
import { IngestWinVectorDto } from './dto/ingest-win-vector.dto';
import { IDistribution } from '../common/interfaces/distribution.interface';
import { WinVectorStats } from '../common/utils/win-vector.parser';

@Controller('win-vectors')
export class DistributionController {
  constructor(
    private readonly distributionService: DistributionService,
    private readonly fftService: FftService,
  ) {}

  /**
   * Upload (create or replace) a win vector.
   * This is the canonical ingestion point — used by the dashboard and file loader alike.
   * On success the distribution cache for this key is invalidated automatically.
   *
   * POST /win-vectors
   * Body: { gameId, featureMode, gambleLevel, prob: number[], resolution?: number }
   */
  @Post()
  @HttpCode(HttpStatus.NO_CONTENT)
  async upsert(@Body() dto: UpsertWinVectorDto): Promise<void> {
    await this.distributionService.upsertWinVector(
      dto.gameId,
      dto.featureMode,
      dto.gambleLevel,
      dto.prob,
      dto.resolution,
    );
  }

  /**
   * Ingest a win vector from the client's sparse `multiplier;weight` file
   * (format 3). The form supplies identity (game/featureMode/level/resolution);
   * the raw file text is parsed and validated server-side and stored as raw
   * integer weights. Returns the summary stats for an upload confirmation.
   *
   * POST /win-vectors/ingest
   * Body: { gameId, featureMode, gambleLevel, resolution?, content }
   */
  @Post('ingest')
  async ingest(@Body() dto: IngestWinVectorDto): Promise<WinVectorStats> {
    return this.distributionService.ingestFormat3(
      dto.gameId,
      dto.featureMode,
      dto.gambleLevel,
      dto.content,
      dto.resolution,
    );
  }

  /**
   * Validate every stored win vector against the storage invariant and return
   * each one's verdict + summary stats. Read-only; lets the dashboard flag a
   * missing/broken vector before it silently fails a scoring run.
   *
   * Declared before the `:gameId/:featureMode/:level` route so the literal
   * `validate` segment is never captured as a gameId.
   *
   * GET /win-vectors/validate
   */
  @Get('validate')
  async validateAll(): Promise<StoredVectorValidity[]> {
    return this.distributionService.validateAllStored();
  }

  /**
   * Validate the single stored vector for a key (read-only).
   *
   * GET /win-vectors/validate/:gameId/:featureMode/:level
   */
  @Get('validate/:gameId/:featureMode/:level')
  async validateOne(
    @Param('gameId') gameId: string,
    @Param('featureMode', ParseIntPipe) featureMode: number,
    @Param('level', ParseIntPipe) level: number,
  ): Promise<{ valid: boolean; problems: string[]; stats: WinVectorStats }> {
    return this.distributionService.validateStored(gameId, featureMode, level);
  }

  /**
   * Retrieve the normalised distribution for a given game/featureMode/level.
   * Useful for inspection and dashboard previews.
   *
   * GET /win-vectors/:gameId/:featureMode/:level
   */
  @Get(':gameId/:featureMode/:level')
  async getDistribution(
    @Param('gameId') gameId: string,
    @Param('featureMode', ParseIntPipe) featureMode: number,
    @Param('level', ParseIntPipe) level: number,
  ): Promise<IDistribution> {
    return this.distributionService.getDistribution(gameId, featureMode, level);
  }

  /**
   * Show which power-of-2 convolutions are currently in the on-disk store.
   * Each key is "{gameId}:{featureMode}:{gambleLevel}" and the value is the
   * list of cached powers (e.g. [1, 2, 4, 8, 16, ...]).
   *
   * GET /win-vectors/cache-stats
   */
  @Get('cache-stats')
  async getPowerCacheStats(): Promise<Record<string, number[]>> {
    return this.fftService.getPowerCacheStats();
  }

  /**
   * Evict all cached power-of-2 convolutions for one distribution. Idempotent —
   * a non-existent key is a no-op. The next monitor pass recomputes from the
   * stored win vector, so this is always safe (only the cached intermediates are
   * dropped, never the win vector itself).
   *
   * The literal `cache` segment keeps this off the `:gameId/...` routes.
   *
   * DELETE /win-vectors/cache/:gameId/:featureMode/:level
   */
  @Delete('cache/:gameId/:featureMode/:level')
  @HttpCode(HttpStatus.NO_CONTENT)
  async evictCache(
    @Param('gameId') gameId: string,
    @Param('featureMode', ParseIntPipe) featureMode: number,
    @Param('level', ParseIntPipe) level: number,
  ): Promise<void> {
    await this.fftService.evictDistribution(`${gameId}:${featureMode}:${level}`);
  }
}
