import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs/promises';
import * as path from 'path';
import { IDistribution } from '../common/interfaces/distribution.interface';
import { atomicTmpPath, decodeDist, encodeDist } from './power-store.codec';

/**
 * On-disk binary store for FFT power-of-2 convolutions.
 *
 * Motivation: keeping all cached powers in the V8 heap (up to 16 powers ×
 * many distKeys) exhausts memory for large win vectors.  By persisting to disk
 * we can fetch each power on demand and let V8 GC it immediately after use,
 * so the process heap never holds more than the 2 distributions currently
 * being combined.
 *
 * File layout
 * -----------
 *   {cacheDir}/{gameId}/{featureMode}/{gambleLevel}/{power}.bin
 *
 * Binary format (little-endian throughout)
 * -----------------------------------------
 *   [ float64  resolution  (8 bytes)      ]
 *   [ uint32   prob_length (4 bytes)      ]
 *   [ float64  prob[0..N]  (N × 8 bytes)  ]
 *
 * All writes are atomic: the encoded buffer is written to a *.tmp file and
 * then renamed into place.  A crash mid-write therefore never leaves a
 * partially-written entry in the cache.
 *
 * All disk errors are non-fatal: they are logged at WARN level and the
 * service degrades gracefully (treating the entry as a cache miss).
 *
 * The service is fully disabled when FFT_CACHE_DIR is not configured — all
 * operations become no-ops so the rest of the application is unaffected.
 */
@Injectable()
export class PowerStoreService {
  private readonly logger = new Logger(PowerStoreService.name);
  private readonly cacheDir: string;

  constructor(private readonly config: ConfigService) {
    this.cacheDir = this.config.get<string>('fftCacheDir') ?? '';
  }

  /** True when FFT_CACHE_DIR is configured and on-disk caching is active. */
  get enabled(): boolean {
    return this.cacheDir.length > 0;
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Retrieve a cached power-of-2 distribution.
   * Returns null on cache miss or any I/O / decode error.
   */
  async get(distKey: string, power: number): Promise<IDistribution | null> {
    if (!this.enabled) return null;
    const file = this.fileFor(distKey, power);
    try {
      const buf = await fs.readFile(file);
      return decodeDist(buf);
    } catch (e) {
      // ENOENT is expected (cache miss) — only warn on unexpected errors
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn(`PowerStore read error ${file}: ${(e as Error).message}`);
      }
      return null;
    }
  }

  /**
   * Persist a power-of-2 distribution to disk atomically.
   *
   * Errors are caught and logged — callers must NOT assume this succeeds.
   * A write failure only means the next call will recompute the power rather
   * than retrieve it from disk; correctness is never compromised.
   */
  async set(distKey: string, power: number, dist: IDistribution): Promise<void> {
    if (!this.enabled) return;
    const file = this.fileFor(distKey, power);
    const tmp = atomicTmpPath(file);
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(tmp, encodeDist(dist));
      await fs.rename(tmp, file);
    } catch (e) {
      this.logger.warn(`PowerStore write error ${file}: ${(e as Error).message}`);
      // Best-effort cleanup of the temp file; ignore any secondary error
      fs.unlink(tmp).catch(() => undefined);
    }
  }

  /**
   * Remove all cached powers for the given distKey.
   * Call this whenever the underlying win vector is replaced so stale
   * convolutions are not served on the next cron tick.
   */
  async evict(distKey: string): Promise<void> {
    if (!this.enabled) return;
    const dir = this.dirFor(distKey);
    try {
      await fs.rm(dir, { recursive: true, force: true });
      this.logger.log(`PowerStore evicted: ${distKey}`);
    } catch (e) {
      this.logger.warn(`PowerStore evict error ${dir}: ${(e as Error).message}`);
    }
  }

  /**
   * Walk the cache directory and return a snapshot of stored powers.
   *
   * Returns:
   *   { 'gameId:featureMode:gambleLevel': [1, 2, 4, 8, ...], ... }
   *
   * Useful for the GET /win-vectors/cache-stats observability endpoint.
   */
  async getStats(): Promise<Record<string, number[]>> {
    if (!this.enabled) return {};
    const stats: Record<string, number[]> = {};
    try {
      const gameIds = await fs.readdir(this.cacheDir);
      for (const gameId of gameIds) {
        const gamePath = path.join(this.cacheDir, gameId);
        const fms = await fs.readdir(gamePath).catch(() => [] as string[]);
        for (const fm of fms) {
          const fmPath = path.join(gamePath, fm);
          const levels = await fs.readdir(fmPath).catch(() => [] as string[]);
          for (const level of levels) {
            const levelPath = path.join(fmPath, level);
            const files = await fs.readdir(levelPath).catch(() => [] as string[]);
            const powers = files
              .filter((f) => f.endsWith('.bin'))
              .map((f) => parseInt(f.slice(0, -4), 10))
              .filter((n) => !isNaN(n))
              .sort((a, b) => a - b);
            if (powers.length > 0) {
              stats[`${gameId}:${fm}:${level}`] = powers;
            }
          }
        }
      }
    } catch {
      // Cache directory does not exist yet — report as empty
    }
    return stats;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /** Resolve the directory for all powers of a given distKey. */
  private dirFor(distKey: string): string {
    // distKey = '{gameId}:{featureMode}:{gambleLevel}'
    const parts = distKey.split(':');
    return path.join(this.cacheDir, ...parts);
  }

  /** Resolve the file path for a specific power. */
  private fileFor(distKey: string, power: number): string {
    return path.join(this.dirFor(distKey), `${power}.bin`);
  }
}
