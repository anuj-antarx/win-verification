/**
 * The single implementation of the K-fold self-convolution (powers-of-two
 * decomposition + power-of-2 disk cache), shared by:
 *   - {@link FftService.convolveK}        — synchronous HTTP path, cache backed
 *                                            by the Nest-injected PowerStoreService
 *   - `fft.thread` worker thread          — async BullMQ path, cache backed by
 *                                            {@link FsPowerCache}
 *
 * Both supply their own `convolve` (the native addon) and an optional
 * {@link PowerCache}. Keeping the algorithm here means the two execution paths
 * can never diverge.
 */
import * as fs from 'fs/promises';
import * as path from 'path';
import { IDistribution } from '../common/interfaces/distribution.interface';
import { getPowersOfTwo } from '../common/utils/math.utils';
import { ConvolveResult } from '../shared/wv-job.types';
import { atomicTmpPath, decodeDist, encodeDist } from './power-store.codec';

/** A single self-convolution step: `convolve(d, d)` doubles the round count. */
export type ConvolveFn = (a: IDistribution, b: IDistribution) => IDistribution;

/**
 * Minimal store of power-of-2 intermediates. Implementations: the Nest
 * PowerStoreService (bound to a distKey) or {@link FsPowerCache} (bound to a
 * directory). `get` returns null on miss; `set` is best-effort (never throws).
 */
export interface PowerCache {
  get(power: number): Promise<IDistribution | null>;
  set(power: number, dist: IDistribution): Promise<void>;
}

/** Support is `i * resolution` rounded to 1 dp — derived, never stored. */
function buildSupport(dist: IDistribution): number[] {
  return dist.prob.map((_, i) => Math.round(i * dist.resolution * 10) / 10);
}

/**
 * Convolve `base` with itself K times. Computed power-of-2 intermediates are
 * fetched from / persisted to `cache` when supplied; each is held only for the
 * duration of the call and evicted as soon as it is no longer needed, so the
 * heap never accumulates all powers simultaneously.
 *
 * @returns the K-round distribution plus audit metadata (powers used, cache
 *          hit/miss counts, final size).
 */
export async function convolveKCore(
  base: IDistribution,
  k: number,
  convolve: ConvolveFn,
  cache?: PowerCache,
): Promise<ConvolveResult> {
  if (k <= 1) {
    return {
      prob: base.prob,
      support: buildSupport(base),
      resolution: base.resolution,
      powersUsed: k === 1 ? [1] : [],
      cacheHits: 0,
      cacheMisses: 0,
      distributionSize: base.prob.length,
    };
  }

  const powers = getPowersOfTwo(k); // e.g. k=13 → [8, 4, 1]
  const neededPowers = new Set(powers);
  const highestNeeded = powers[0]; // sorted descending

  const table = new Map<number, IDistribution>();
  table.set(1, base);

  let cacheHits = 0;
  let cacheMisses = 0;

  // Build the doubling chain 2, 4, …, highestNeeded, reusing the cache.
  let p = 1;
  while (p < highestNeeded) {
    const next = p * 2;
    const fromCache = cache ? await cache.get(next) : null;
    if (fromCache) {
      table.set(next, fromCache);
      cacheHits++;
    } else {
      const prev = table.get(p);
      if (!prev) {
        // Unreachable: p is always populated before this point.
        throw new Error(`Missing intermediate power ${p} while building ${next}`);
      }
      const result = convolve(prev, prev);
      table.set(next, result);
      // Persist without support (i*resolution, unused during convolution).
      if (cache) {
        await cache.set(next, {
          prob: result.prob,
          support: [],
          resolution: result.resolution,
        });
      }
      cacheMisses++;
    }

    if (!neededPowers.has(p)) table.delete(p);
    p = next;
  }

  // Combine required powers ascending to keep intermediate sizes small.
  let result: IDistribution | null = null;
  for (const pw of [...powers].sort((a, b) => a - b)) {
    const d = table.get(pw);
    if (!d) {
      // Unreachable: every needed power was cached or computed above.
      throw new Error(`Missing required power ${pw} during final combine`);
    }
    result = result === null ? d : convolve(result, d);
    table.delete(pw);
  }

  const finalDist = result as IDistribution;
  return {
    prob: finalDist.prob,
    support: buildSupport(finalDist),
    resolution: finalDist.resolution,
    powersUsed: powers,
    cacheHits,
    cacheMisses,
    distributionSize: finalDist.prob.length,
  };
}

/**
 * Directory-backed {@link PowerCache} for the worker-thread path. Reads/writes
 * `${baseDir}/${power}.bin` using the shared {@link encodeDist}/{@link decodeDist}
 * codec. All I/O is best-effort: a miss or any error is treated as "not cached"
 * (the caller recomputes). Writes are atomic (tmp file + rename). An empty
 * `baseDir` disables caching entirely (every `get` → null, every `set` → no-op).
 */
export class FsPowerCache implements PowerCache {
  constructor(private readonly baseDir: string) {}

  async get(power: number): Promise<IDistribution | null> {
    if (!this.baseDir) return null;
    try {
      return decodeDist(await fs.readFile(path.join(this.baseDir, `${power}.bin`)));
    } catch {
      // Missing or corrupt — treat as a cache miss.
      return null;
    }
  }

  async set(power: number, dist: IDistribution): Promise<void> {
    if (!this.baseDir) return;
    const file = path.join(this.baseDir, `${power}.bin`);
    const tmp = atomicTmpPath(file);
    try {
      await fs.mkdir(this.baseDir, { recursive: true });
      await fs.writeFile(tmp, encodeDist(dist));
      await fs.rename(tmp, file);
    } catch {
      // Best-effort write; failure only means recompute next time.
      try {
        await fs.unlink(tmp);
      } catch {
        /* ignore secondary cleanup error */
      }
    }
  }
}
