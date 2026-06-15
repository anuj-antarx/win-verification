import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Inject,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '@rgs/shared-modules/redis';
import { WV_REDIS_SERVICE } from '../shared/redis-config';
import { Model } from 'mongoose';
import * as fs from 'fs';
import * as path from 'path';
import { WinVector, WinVectorDocument } from './schemas/win-vector.schema';
import { IDistribution } from '../common/interfaces/distribution.interface';
import { FftService } from '../fft/fft.service';
import { GamesService } from '../games/games.service';
import { InvalidDistributionError } from '../common/errors/invalid-distribution.error';
import {
  validateDistribution,
  summarizeWinVector,
  parseSparseFormat3,
  WinVectorStats,
} from '../common/utils/win-vector.parser';
import { normalize } from '../common/utils/math.utils';

interface WinVectorFile {
  gameId: string;
  featureMode: number;
  gambleLevel: number;
  prob: number[];
  resolution?: number;
}

/** A stored vector's identity, validity verdict, and summary stats. */
export interface StoredVectorValidity {
  gameId: string;
  featureMode: number;
  gambleLevel: number;
  valid: boolean;
  problems: string[];
  stats: WinVectorStats;
}

@Injectable()
export class DistributionService implements OnModuleInit {
  private readonly logger = new Logger(DistributionService.name);

  constructor(
    @InjectModel(WinVector.name)
    private readonly winVectorModel: Model<WinVectorDocument>,
    @Inject(WV_REDIS_SERVICE) private readonly redis: RedisService,
    private readonly config: ConfigService,
    private readonly fftService: FftService,
    private readonly gamesService: GamesService,
  ) {}

  /**
   * On startup, load win vectors from the directory specified by WIN_VECTOR_DIR.
   * Each JSON file must contain: { gameId, featureMode, gambleLevel, prob, resolution? }
   * This is a dev-only convenience — in production, vectors come via POST /win-vectors.
   */
  async onModuleInit() {
    const dir = this.config.get<string>('winVectorDir');
    if (dir) {
      await this.loadFromDirectory(dir);
    }
  }

  private async loadFromDirectory(dir: string): Promise<void> {
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch {
      this.logger.warn(`Win vector directory not found or unreadable: ${dir}`);
      return;
    }

    this.logger.log(`Loading ${files.length} win vector file(s) from ${dir}`);
    for (const file of files) {
      try {
        const raw = fs.readFileSync(path.join(dir, file), 'utf8');
        const data = JSON.parse(raw) as WinVectorFile;

        // Seed-if-missing: the DB is the source of truth. If a vector already
        // exists for this key we leave it untouched (important when pointing at
        // a shared DB that already has vectors). Use POST /win-vectors to
        // explicitly overwrite.
        const exists = await this.winVectorModel.exists({
          gameId: data.gameId,
          featureMode: data.featureMode,
          gambleLevel: data.gambleLevel,
        });
        if (exists) {
          this.logger.log(
            `Win vector already in DB for ${data.gameId} fm=${data.featureMode} lvl=${data.gambleLevel} — skipping ${file}`,
          );
          continue;
        }

        await this.upsertWinVector(
          data.gameId,
          data.featureMode,
          data.gambleLevel,
          data.prob,
          data.resolution ?? 0.1,
        );
        this.logger.log(`Seeded win vector: ${file}`);
      } catch (e) {
        this.logger.error(`Failed to load win vector file ${file}: ${e.message}`);
      }
    }
  }

  /**
   * Lowest gambleLevel for which a win vector exists.
   * Used as fallback when an interval contains no gamble rounds (per client:
   * "every spin would use the Level1Dist for probability calculations"), and
   * for featureModes where not all levels are stored (e.g. fm4 → lvl2, fm5 → lvl3).
   */
  async getLowestAvailableLevel(
    gameId: string,
    featureMode: number,
  ): Promise<number | null> {
    const doc = await this.winVectorModel
      .findOne({ gameId, featureMode })
      .sort({ gambleLevel: 1 })
      .select('gambleLevel')
      .lean();
    return doc?.gambleLevel ?? null;
  }

  async getDistribution(
    gameId: string,
    featureMode: number,
    gambleLevel: number,
  ): Promise<IDistribution> {
    const cacheKey = `dist:${gameId}:${featureMode}:${gambleLevel}`;
    const cached = await this.redis.getJSON<IDistribution>(cacheKey);
    if (cached) return cached;

    const doc = await this.winVectorModel.findOne({ gameId, featureMode, gambleLevel }).lean();
    if (!doc) {
      throw new NotFoundException(
        `Win vector not found for gameId=${gameId} fm=${featureMode} lvl=${gambleLevel}`,
      );
    }

    const resolution = doc.resolution;
    const distKey = `${gameId}:${featureMode}:${gambleLevel}`;

    // Stage-2 validation on read: a vector that cannot be turned into a usable
    // distribution must fail loudly (the worker classifies this as a
    // non-retryable data error and records the reason on the level), never be
    // silently treated as "ok".
    const problems = validateDistribution(doc.prob);
    if (problems.length > 0) {
      throw new InvalidDistributionError(distKey, problems.join('; '));
    }

    // Normalise on read. Vectors are stored as RAW counts (or pre-normalised
    // floats); convolution needs Σ≈1 or it overflows float64 over K
    // self-convolutions, so normalisation lives here rather than at ingest.
    const prob = normalize(doc.prob);
    const support = prob.map((_, i) => Math.round(i * resolution * 10) / 10);
    const dist: IDistribution = { prob, support, resolution };

    await this.redis.setJSON(cacheKey, dist, { ttlSeconds: this.config.get<number>('cache.ttl') });
    return dist;
  }

  /**
   * Re-validate the STORED vector for a key against the storage invariant
   * (finite, non-negative, normalisable) and report its summary stats. Read-only
   * and never throws for a "merely invalid" vector — it returns the verdict so
   * the dashboard can show why a vector would fail scoring without running a job.
   * @throws NotFoundException only when no vector exists for the key.
   */
  async validateStored(
    gameId: string,
    featureMode: number,
    gambleLevel: number,
  ): Promise<{ valid: boolean; problems: string[]; stats: WinVectorStats }> {
    const doc = await this.winVectorModel
      .findOne({ gameId, featureMode, gambleLevel })
      .lean();
    if (!doc) {
      throw new NotFoundException(
        `Win vector not found for gameId=${gameId} fm=${featureMode} lvl=${gambleLevel}`,
      );
    }
    const problems = validateDistribution(doc.prob);
    return {
      valid: problems.length === 0,
      problems,
      stats: summarizeWinVector(doc.prob, doc.resolution),
    };
  }

  /**
   * Validate EVERY stored win vector against the storage invariant and return
   * each one's verdict + summary stats. Drives the dashboard validity table so
   * an operator can spot a missing/broken vector before it silently fails a run.
   * Read-only; never throws for a merely-invalid vector.
   */
  async validateAllStored(): Promise<StoredVectorValidity[]> {
    const docs = await this.winVectorModel
      .find()
      .sort({ gameId: 1, featureMode: 1, gambleLevel: 1 })
      .lean();
    return docs.map((d) => {
      const problems = validateDistribution(d.prob);
      return {
        gameId: d.gameId,
        featureMode: d.featureMode,
        gambleLevel: d.gambleLevel,
        valid: problems.length === 0,
        problems,
        stats: summarizeWinVector(d.prob, d.resolution),
      };
    });
  }

  /**
   * Ingest a win vector from the client's sparse `multiplier;weight` text
   * (format 3): parse → dense RAW integer vector → store. The parser rejects any
   * malformed line, duplicate index, non-integer/negative weight, or off-grid
   * multiplier with a precise reason (surfaced to the uploader as a 400), so a
   * bad file never lands in the DB. Returns the summary stats for a confirmation
   * preview.
   * @throws BadRequestException on any parse/validation failure.
   */
  async ingestFormat3(
    gameId: string,
    featureMode: number,
    gambleLevel: number,
    content: string,
    resolution = 0.1,
  ): Promise<WinVectorStats> {
    let prob: number[];
    try {
      prob = parseSparseFormat3(content, resolution);
    } catch (e) {
      throw new BadRequestException(
        `win vector for ${gameId} fm=${featureMode} lvl=${gambleLevel}: ${(e as Error).message}`,
      );
    }
    await this.upsertWinVector(gameId, featureMode, gambleLevel, prob, resolution);
    return summarizeWinVector(prob, resolution);
  }

  async upsertWinVector(
    gameId: string,
    featureMode: number,
    gambleLevel: number,
    prob: number[],
    resolution = 0.1,
  ): Promise<void> {
    // Validate against the (DB-backed) game config and normalise the length.
    const cfg = this.gamesService.getConfig(gameId); // throws 404 for unknown game
    if (!cfg.featureModes.includes(featureMode)) {
      throw new BadRequestException(
        `featureMode ${featureMode} is not configured for game ${gameId}`,
      );
    }
    if (!cfg.gambleLevels.includes(gambleLevel)) {
      throw new BadRequestException(
        `gambleLevel ${gambleLevel} is not configured for game ${gameId}`,
      );
    }
    // Stage-1 storage validation: reject anything that cannot become a usable
    // distribution (non-finite, negative, or all-zero) loudly at ingest rather
    // than letting it fail silently at score time.
    const problems = validateDistribution(prob);
    if (problems.length > 0) {
      throw new BadRequestException(
        `win vector for ${gameId} fm=${featureMode} lvl=${gambleLevel} is invalid: ${problems.join('; ')}`,
      );
    }

    const target = cfg.maxDistSize;
    if (prob.length > target) {
      throw new BadRequestException(
        `prob length ${prob.length} exceeds game ${gameId} maxDistSize ${target}`,
      );
    }
    if (prob.length < target) {
      // Shorter vectors are zero-padded to the game's canonical length so every
      // level shares the same support/resolution alignment. Trailing zeros add
      // no probability mass.
      this.logger.log(
        `Zero-padding ${gameId} fm=${featureMode} lvl=${gambleLevel}: ${prob.length} → ${target}`,
      );
      prob = [...prob, ...new Array<number>(target - prob.length).fill(0)];
    }

    // Read the existing record before writing so we can detect a real change.
    // Only evict caches when the win vector data actually changes — this
    // preserves precomputed FFT powers across application restarts when the
    // same static files are loaded via WIN_VECTOR_DIR.
    const existing = await this.winVectorModel
      .findOne({ gameId, featureMode, gambleLevel })
      .lean();

    const dataUnchanged =
      existing !== null &&
      existing.resolution === resolution &&
      existing.prob.length === prob.length &&
      existing.prob.every((v, i) => v === prob[i]);

    await this.winVectorModel.findOneAndUpdate(
      { gameId, featureMode, gambleLevel },
      { prob, resolution },
      { upsert: true, new: true },
    );

    if (dataUnchanged) {
      this.logger.debug(
        `Win vector unchanged for ${gameId} fm=${featureMode} lvl=${gambleLevel} — FFT cache preserved`,
      );
      return;
    }

    const cacheKey = `dist:${gameId}:${featureMode}:${gambleLevel}`;
    await this.redis.del(cacheKey);
    await this.fftService.evictDistribution(`${gameId}:${featureMode}:${gambleLevel}`);
    this.logger.log(`Upserted win vector: ${gameId} fm=${featureMode} lvl=${gambleLevel}`);
  }
}
