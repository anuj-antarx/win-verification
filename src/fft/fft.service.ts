import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Worker } from 'worker_threads';
import { IDistribution } from '../common/interfaces/distribution.interface';
import { convolveKCore } from './convolve-k.core';
import { PowerStoreService } from './power-store.service';
import {
  ConvolveResult,
  FftThreadError,
  FftThreadInput,
} from '../shared/wv-job.types';
import * as path from 'path';

/**
 * Native addon contract: a synchronous C++ convolution that downsamples to
 * `maxSize` in C++ and returns Float64Array views. There is no JS fallback —
 * the addon is mandatory (see {@link FftService.onModuleInit}).
 */
interface FftAddon {
  convolve(
    a: { prob: number[]; resolution: number },
    b: { prob: number[]; resolution: number },
    maxSize: number,
  ): { prob: Float64Array; support: Float64Array; resolution: number };
}

@Injectable()
export class FftService implements OnModuleInit {
  private readonly logger = new Logger(FftService.name);
  // Assigned in onModuleInit; the process fails to boot if the native addon is
  // missing, so this is always defined by the time convolve() is called.
  private addon!: FftAddon;

  /**
   * Maximum number of bins kept in any single distribution on the JS side.
   * Read from config (MAX_FFT_DIST_SIZE env var) so NestJS/dotenv has loaded
   * the value before it is consumed.
   *
   *   500_000 → ~4 MB per distribution  (default)
   *   100_000 → ~0.8 MB  (5× less; good starting point if memory is tight)
   *    50_000 → ~0.4 MB  (10× less; coarser resolution)
   */
  private maxDistSize!: number;

  /**
   * Root FFT cache directory (FFT_CACHE_DIR). Used by the worker-thread path to
   * locate the same `{gameId}/{fm}/{level}/{power}.bin` files the synchronous
   * PowerStoreService reads/writes. Empty string disables on-disk caching.
   */
  private fftCacheDir = '';

  constructor(
    private readonly powerStore: PowerStoreService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    // Non-null assertion: maxFftDistSize always resolves via configuration.ts
    // (defaults to 500_000), so the config value is guaranteed present.
    this.maxDistSize = this.config.get<number>('maxFftDistSize')!;
    this.fftCacheDir = this.config.get<string>('fftCacheDir') ?? '';
    this.logger.log(`Max FFT distribution size: ${this.maxDistSize}`);

    const addonPath = path.resolve(process.cwd(), 'native/build/Release/fftaddon');
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      this.addon = require(addonPath) as FftAddon;
    } catch (e) {
      // The native addon is mandatory — there is no JS fallback. Fail fast at
      // boot with an actionable message rather than degrading silently at runtime.
      throw new Error(
        `FFT native addon failed to load from ${addonPath}: ${(e as Error).message}. ` +
          `Build it before starting: npm run build:native`,
      );
    }
    this.logger.log('FFT native addon loaded successfully');
  }

  convolve(d1: IDistribution, d2: IDistribution, maxSize: number = this.maxDistSize): IDistribution {
    // maxSize is passed to the native addon so downsampling happens in C++ before
    // the Float64Array is handed to V8 — the large intermediate array never exists
    // in the JS heap. Callers pass the per-game maxDistSize; the global
    // MAX_FFT_DIST_SIZE remains the default/upper bound.
    const raw = this.addon.convolve(
      { prob: d1.prob, resolution: d1.resolution },
      { prob: d2.prob, resolution: d2.resolution },
      maxSize,
    );

    return {
      prob: Array.from(raw.prob),
      support: Array.from(raw.support),
      resolution: raw.resolution,
    };
  }

  /**
   * Convolve a distribution with itself K times using the powers-of-2 trick.
   *
   * When distKey is provided, computed power-of-2 intermediates are persisted
   * to the on-disk PowerStoreService and reused on subsequent calls.  Only the
   * final combine step (O(log K) convolutions) is paid each cron tick instead
   * of rebuilding the full table from scratch.
   *
   * Memory strategy: each fetched/computed power is held in a local Map only
   * for the duration of this call and released immediately after use.  The
   * process heap therefore never accumulates all powers simultaneously.
   */
  async convolveK(
    dist: IDistribution,
    k: number,
    distKey?: string,
    maxSize?: number,
  ): Promise<IDistribution> {
    // k<=1 needs no convolution; return the input object unchanged (callers rely
    // on this identity, and it avoids rebuilding an identical support array).
    if (k <= 1) return dist;

    // Downsample target: the per-game maxDistSize when supplied, else the global
    // MAX_FFT_DIST_SIZE. Determines the bin count of every intermediate and the
    // final K-round distribution.
    const effectiveMax = maxSize ?? this.maxDistSize;

    // The powers-of-two algorithm lives in convolveKCore (shared with the
    // worker-thread path). Here the cache is the Nest-injected PowerStoreService,
    // bound to this distKey; omit it to convolve without persisting.
    const cache = distKey
      ? {
          get: (power: number) => this.powerStore.get(distKey, power),
          set: (power: number, d: IDistribution) => this.powerStore.set(distKey, power, d),
        }
      : undefined;

    const res = await convolveKCore(dist, k, (a, b) => this.convolve(a, b, effectiveMax), cache);

    if (distKey && (res.cacheHits > 0 || res.cacheMisses > 0)) {
      this.logger.debug(
        `convolveK distKey=${distKey} k=${k}: ${res.cacheHits} from disk, ${res.cacheMisses} computed`,
      );
    }

    return { prob: res.prob, support: res.support, resolution: res.resolution };
  }

  /**
   * Off-main-thread variant of {@link convolveK} for the BullMQ worker path.
   *
   * Spawns a dedicated `worker_thread` (`fft.thread`) that runs the identical
   * powers-of-two + on-disk-cache algorithm synchronously, then resolves with
   * the distribution plus audit metadata (powers used, cache hits/misses,
   * final size). This keeps the worker process's event loop free so BullMQ can
   * renew the job lock during the multi-second native FFT.
   *
   * `convolveK` itself is deliberately left unchanged for the synchronous HTTP
   * path — this method does not call it.
   *
   * @param args.dist    base single-spin distribution.
   * @param args.k       number of self-convolutions (rounds).
   * @param args.distKey `${gameId}:${featureMode}:${level}` — resolves the
   *                     per-distribution cache directory. Omit to disable caching.
   * @returns the K-round distribution and convolution metadata.
   * @throws Error if the thread posts an error message, emits an `error` event,
   *         or exits with a non-zero code before posting a result.
   */
  async convolveKInThread(args: {
    dist: IDistribution;
    k: number;
    distKey?: string;
    maxSize?: number;
  }): Promise<ConvolveResult> {
    const { dist, k, distKey, maxSize } = args;
    const cacheDir =
      distKey && this.fftCacheDir
        ? path.join(this.fftCacheDir, ...distKey.split(':'))
        : '';

    // Resolve the thread script for both ts-node (dev) and compiled (prod) runs.
    // This file lives in fft/; the thread script lives in the sibling worker/.
    const isTs = __filename.endsWith('.ts');
    const workerFile = path.join(
      __dirname,
      '..',
      'worker',
      isTs ? 'fft.thread.ts' : 'fft.thread.js',
    );
    const execArgv = isTs
      ? ['-r', 'ts-node/register', '-r', 'tsconfig-paths/register']
      : [];

    const workerData: FftThreadInput = {
      prob: dist.prob,
      resolution: dist.resolution,
      k,
      // Per-game maxDistSize when supplied, else the global MAX_FFT_DIST_SIZE.
      maxSize: maxSize ?? this.maxDistSize,
      cacheDir,
    };

    return new Promise<ConvolveResult>((resolve, reject) => {
      const worker = new Worker(workerFile, { workerData, execArgv });
      let settled = false;

      worker.once('message', (msg: ConvolveResult | FftThreadError) => {
        settled = true;
        if ('error' in msg) {
          const e = new Error(msg.error);
          if (msg.stack) e.stack = msg.stack;
          reject(e);
        } else {
          resolve(msg);
        }
        void worker.terminate();
      });

      worker.once('error', (err) => {
        settled = true;
        reject(err);
      });

      worker.once('exit', (code) => {
        if (!settled && code !== 0) {
          reject(new Error(`fft worker thread exited with code ${code}`));
        }
      });
    });
  }

  /**
   * Evict all cached power-of-2 distributions for the given key.
   * Call this whenever the underlying win vector is replaced.
   */
  async evictDistribution(distKey: string): Promise<void> {
    await this.powerStore.evict(distKey);
  }

  /**
   * Returns a snapshot of what is currently in the power store.
   * Useful for observability — e.g. GET /win-vectors/cache-stats.
   */
  async getPowerCacheStats(): Promise<Record<string, number[]>> {
    return this.powerStore.getStats();
  }
}
