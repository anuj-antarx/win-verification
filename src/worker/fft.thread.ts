/**
 * FFT convolution worker-thread script.
 * ======================================
 * The native `fftaddon.convolve` is a synchronous, multi-second, CPU-bound
 * call. Running it on the worker process's main thread would block the event
 * loop and starve BullMQ's lock-renewal heartbeat, causing jobs to be marked
 * "stalled" and re-run. This script therefore runs the entire K-fold
 * self-convolution inside a dedicated `worker_thread` and posts the result back.
 *
 * The algorithm and the on-disk cache format are NOT reimplemented here — they
 * come from the shared {@link convolveKCore} + {@link FsPowerCache}, the exact
 * same code the synchronous {@link FftService.convolveK} runs. This thread only
 * supplies the native-addon `convolve` and a directory-backed cache.
 *
 * Input  (workerData): {@link FftThreadInput}
 * Output (postMessage): {@link ConvolveResult} on success, {@link FftThreadError}.
 */

import { parentPort, workerData } from 'worker_threads';
import * as path from 'path';
import { IDistribution } from '../common/interfaces/distribution.interface';
import { ConvolveFn, FsPowerCache, convolveKCore } from '../fft/convolve-k.core';
import { ConvolveResult, FftThreadInput } from '../shared/wv-job.types';

/** Native addon contract (same object shape as the NestJS FftService uses). */
interface FftAddon {
  convolve(
    a: { prob: number[]; resolution: number },
    b: { prob: number[]; resolution: number },
    maxSize: number,
  ): { prob: Float64Array; support: Float64Array; resolution: number };
}

/** Load the prebuilt native addon relative to the process working directory. */
function loadAddon(): FftAddon {
  const addonPath = path.resolve(process.cwd(), 'native/build/Release/fftaddon');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require(addonPath) as FftAddon;
}

async function run(): Promise<ConvolveResult> {
  const { prob, resolution, k, maxSize, cacheDir } = workerData as FftThreadInput;
  const addon = loadAddon();

  // Native convolution, downsampled to maxSize in C++. Support is rebuilt by
  // the core from i*resolution, so it is not carried through intermediates.
  const convolve: ConvolveFn = (a, b) => {
    const raw = addon.convolve(
      { prob: a.prob, resolution: a.resolution },
      { prob: b.prob, resolution: b.resolution },
      maxSize,
    );
    return { prob: Array.from(raw.prob), support: [], resolution: raw.resolution };
  };

  const base: IDistribution = { prob, support: [], resolution };
  const cache = cacheDir ? new FsPowerCache(cacheDir) : undefined;
  return convolveKCore(base, k, convolve, cache);
}

// ── Thread entry ─────────────────────────────────────────────────────────────
if (!parentPort) {
  throw new Error('fft.thread must be run as a worker_thread');
}
run()
  .then((output) => parentPort!.postMessage(output))
  // postMessage rather than throw so the parent receives a structured error.
  .catch((err: Error) =>
    parentPort!.postMessage({ error: err.message, stack: err.stack }),
  );
