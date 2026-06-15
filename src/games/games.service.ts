import { Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { GameConfig, GameConfigDocument } from './schemas/game-config.schema';

// Re-export so existing importers (`import { GameConfig } from './games.service'`)
// keep working now that the type lives on the schema.
export { GameConfig } from './schemas/game-config.schema';

/**
 * Games registry, backed by MongoDB (`wv_game_configs`) with an in-memory cache.
 *
 * The cache is loaded once at startup (and refreshable via {@link reload}) so
 * the hot-path accessors stay synchronous — callers (cron, producer, monitor)
 * are unchanged. Writes go through {@link upsertConfig}, which updates both the
 * DB and the local cache. Note: in a multi-process deployment, a config added
 * on one process is visible to others only after their next reload/restart.
 */
@Injectable()
export class GamesService implements OnModuleInit {
  private readonly logger = new Logger(GamesService.name);
  private cache = new Map<string, GameConfig>();

  constructor(
    @InjectModel(GameConfig.name)
    private readonly model: Model<GameConfigDocument>,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.reload();
  }

  /** Reload the in-memory cache from the DB. */
  async reload(): Promise<void> {
    const docs = await this.model.find().lean<GameConfig[]>().exec();
    this.cache = new Map(docs.map((d) => [d.gameId, d]));
    this.logger.log(`Loaded ${this.cache.size} game config(s) from wv_game_configs`);
    if (this.cache.size === 0) {
      this.logger.warn(
        'No game configs found — seed wv_game_configs (scripts/seed-game-configs.js) or POST /games',
      );
    }
  }

  /**
   * Create or update a game config and refresh the cache.
   * @throws Mongo errors propagate.
   */
  async upsertConfig(cfg: GameConfig): Promise<GameConfig> {
    await this.model.updateOne({ gameId: cfg.gameId }, { $set: cfg }, { upsert: true });
    await this.reload();
    return this.getConfig(cfg.gameId);
  }

  /**
   * Config for a game from the cache.
   * @throws NotFoundException if the game is not configured.
   */
  getConfig(gameId: string): GameConfig {
    const cfg = this.cache.get(gameId);
    if (!cfg) throw new NotFoundException(`Game config not found for gameId=${gameId}`);
    return cfg;
  }

  /** All configs. */
  getAllConfigs(): GameConfig[] {
    return [...this.cache.values()];
  }

  getAllGameIds(): string[] {
    return [...this.cache.keys()];
  }

  /** Canonical win-vector length for a game (used to zero-pad uploads). */
  getMaxDistSize(gameId: string): number {
    return this.getConfig(gameId).maxDistSize;
  }

  /**
   * Bin-count ceiling for FFT convolution of this game's distributions — i.e.
   * the downsampling threshold. Above it, the native addon halves resolution
   * until the result fits; at or below it, full resolution is kept.
   *
   * Default: the distribution's own size, so no extra downsampling is applied
   * beyond what the data already is. A per-game override (a `downsampleLimit`
   * field on the game config, itself defaulting to `maxDistSize`) will take
   * precedence once that field is added — implemented later.
   */
  getDownsampleLimit(gameId: string, distributionSize: number): number {
    // TODO: honour a per-game `downsampleLimit` (falling back to maxDistSize)
    //       once it exists on the game config:
    //   const cfg = this.getConfig(gameId);
    //   return cfg.downsampleLimit ?? cfg.maxDistSize;
    return distributionSize;
  }

  isValidFeatureMode(gameId: string, featureMode: number): boolean {
    return this.cache.get(gameId)?.featureModes.includes(featureMode) ?? false;
  }

  isGambleAllowed(gameId: string, featureMode: number): boolean {
    return this.cache.get(gameId)?.allowedGambleModes.includes(featureMode) ?? false;
  }
}
