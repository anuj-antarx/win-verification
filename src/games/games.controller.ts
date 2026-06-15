import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { GamesService } from './games.service';
import { GameConfig } from './schemas/game-config.schema';
import { UpsertGameConfigDto } from './dto/upsert-game-config.dto';

/**
 * Read/write access to the DB-backed games registry. Lets clients (e.g. the
 * admin UI) list games to populate selectors and manage configs without code
 * changes.
 */
@Controller('games')
export class GamesController {
  constructor(private readonly games: GamesService) {}

  /** All configured games. */
  @Get()
  list(): GameConfig[] {
    return this.games.getAllConfigs();
  }

  /** A single game's config (throws 404 if unknown). */
  @Get(':gameId')
  get(@Param('gameId') gameId: string): GameConfig {
    return this.games.getConfig(gameId);
  }

  /**
   * Create or replace a game config (persisted to MongoDB, cache refreshed).
   * @returns the stored config.
   */
  @Post()
  upsert(@Body() dto: UpsertGameConfigDto): Promise<GameConfig> {
    return this.games.upsertConfig(dto);
  }
}
