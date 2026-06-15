/**
 * FFT Power Precompute — standalone script
 * =========================================
 * Pre-generates all power-of-2 convolutions for every win vector found in
 * WIN_VECTOR_DIR and writes them to the on-disk binary store (FFT_CACHE_DIR).
 *
 * Run this once after uploading / updating win vectors so the cron job finds
 * everything already on disk and never has to compute during live monitoring.
 *
 * Usage
 * -----
 *   npx ts-node -r tsconfig-paths/register src/precompute-fft.ts [maxPower] [--dump-text]
 *
 *   maxPower     Highest power of 2 to pre-generate (default: 65536, which
 *                covers the default MAX_ROUNDS_PER_LEVEL of 50 000).
 *                Must be a power of 2.
 *
 *   --dump-text  Also write each cached distribution as a plain-text JSON
 *                array alongside the .bin file (e.g. 32768.txt).  Useful for
 *                manual comparison against reference .output files from the
 *                game engine.
 *
 * Required env vars (loaded from .env automatically)
 * ---------------------------------------------------
 *   WIN_VECTOR_DIR   Directory containing win vector JSON files.
 *   FFT_CACHE_DIR    Directory where binary power files are written.
 *
 * Optional env vars
 * -----------------
 *   MAX_FFT_DIST_SIZE   Cap on bins per distribution (default: 500 000).
 *
 * The native C++ FFT addon MUST be built (`npm run build:native`) — it is
 * mandatory (there is no JS fallback) and FftService fails to boot without it.
 */

import { NestFactory } from '@nestjs/core';
import { Module, Logger } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import configuration from './config/configuration';
import { FftModule } from './fft/fft.module';
import { FftService } from './fft/fft.service';
import { IDistribution } from './common/interfaces/distribution.interface';

// ---------------------------------------------------------------------------
// Minimal NestJS module — no HTTP server, no MongoDB, no Redis
// ---------------------------------------------------------------------------
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
    FftModule,
  ],
})
class PrecomputeModule {}

// ---------------------------------------------------------------------------
// Win-vector file shape (same as DistributionService file loader)
// ---------------------------------------------------------------------------
interface WinVectorFile {
  gameId: string;
  featureMode: number;
  gambleLevel: number;
  prob: number[];
  resolution?: number;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
async function bootstrap(): Promise<void> {
  const logger = new Logger('precompute-fft');

  // Parse args — maxPower positional, --dump-text flag anywhere
  const args = process.argv.slice(2);
  const dumpText = args.includes('--dump-text');
  const positional = args.filter((a) => !a.startsWith('--'));

  const rawMax = parseInt(positional[0] || '65536', 10);
  if (isNaN(rawMax) || rawMax < 2 || (rawMax & (rawMax - 1)) !== 0) {
    logger.error(`maxPower must be a power of 2 ≥ 2 (got: ${positional[0]})`);
    process.exit(1);
  }
  const maxPower = rawMax;

  const app = await NestFactory.createApplicationContext(PrecomputeModule, {
    logger: ['log', 'warn', 'error'],
  });

  const config = app.get(ConfigService);
  const fftService = app.get(FftService);

  const winVectorDir = config.get<string>('winVectorDir');
  const fftCacheDir = config.get<string>('fftCacheDir');

  if (!winVectorDir) {
    logger.error('WIN_VECTOR_DIR is not configured. Set it in your .env file.');
    await app.close();
    process.exit(1);
  }

  if (!fftCacheDir) {
    logger.error('FFT_CACHE_DIR is not configured. Set it in your .env file.');
    await app.close();
    process.exit(1);
  }

  // Enumerate win vector files
  let files: string[];
  try {
    files = fs.readdirSync(winVectorDir).filter((f) => f.endsWith('.json'));
  } catch (e) {
    logger.error(`Cannot read WIN_VECTOR_DIR (${winVectorDir}): ${(e as Error).message}`);
    await app.close();
    process.exit(1);
  }

  if (files.length === 0) {
    logger.warn(`No JSON files found in ${winVectorDir}. Nothing to precompute.`);
    await app.close();
    return;
  }

  logger.log(
    `Precomputing FFT powers up to ${maxPower} for ${files.length} win vector(s) → ${fftCacheDir}` +
    (dumpText ? ' (--dump-text: writing .txt alongside .bin)' : ''),
  );

  let succeeded = 0;
  let failed = 0;

  for (const file of files) {
    const filePath = path.join(winVectorDir, file);
    let data: WinVectorFile;

    try {
      data = JSON.parse(fs.readFileSync(filePath, 'utf8')) as WinVectorFile;
    } catch (e) {
      logger.error(`Skipping ${file}: ${(e as Error).message}`);
      failed++;
      continue;
    }

    const { gameId, featureMode, gambleLevel, prob, resolution = 0.1 } = data;

    if (!gameId || featureMode == null || gambleLevel == null || !Array.isArray(prob)) {
      logger.error(`Skipping ${file}: missing required fields (gameId, featureMode, gambleLevel, prob)`);
      failed++;
      continue;
    }

    const distKey = `${gameId}:${featureMode}:${gambleLevel}`;
    const dist: IDistribution = { prob, support: [], resolution };

    logger.log(`[${distKey}] Computing powers 2…${maxPower} (prob length: ${prob.length}) …`);
    const t0 = Date.now();

    try {
      // convolveK stores every intermediate power-of-2 to disk as a side effect.
      // Calling it with k = maxPower causes the loop to build and persist
      // powers 2, 4, 8, …, maxPower before returning.
      await fftService.convolveK(dist, maxPower, distKey);

      if (dumpText) {
        await dumpTextFiles(fftCacheDir, distKey, maxPower, logger);
      }

      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      logger.log(`[${distKey}] Done in ${elapsed}s`);
      succeeded++;
    } catch (e) {
      logger.error(`[${distKey}] Failed: ${(e as Error).message}`);
      failed++;
    }
  }

  logger.log(`Precompute complete. Succeeded: ${succeeded}, Failed: ${failed}`);
  await app.close();

  if (failed > 0) process.exit(1);
}

// ---------------------------------------------------------------------------
// Text dump helper
// ---------------------------------------------------------------------------

/**
 * For each power-of-2 .bin file under distKey's cache dir, write a sibling
 * .txt file containing the prob array as a plain JSON array (one line).
 * The format matches the game engine's .output files for easy diffing.
 */
async function dumpTextFiles(
  fftCacheDir: string,
  distKey: string,
  maxPower: number,
  logger: Logger,
): Promise<void> {
  const parts = distKey.split(':');
  const distDir = path.join(fftCacheDir, ...parts);

  for (let power = 2; power <= maxPower; power *= 2) {
    const binFile = path.join(distDir, `${power}.bin`);
    const txtFile = path.join(distDir, `${power}.txt`);

    let buf: Buffer;
    try {
      buf = fs.readFileSync(binFile);
    } catch (e) {
      logger.warn(`[${distKey}] Could not read ${binFile} for text dump: ${(e as Error).message}`);
      continue;
    }

    const prob = decodeBin(buf);
    fs.writeFileSync(txtFile, JSON.stringify(prob));
    logger.log(`[${distKey}] Wrote ${txtFile}`);
  }
}

/**
 * Minimal decode of the PowerStore binary format (little-endian):
 *   float64  resolution  (8 bytes)
 *   uint32   prob_length (4 bytes)
 *   float64  prob[0..N]  (N × 8 bytes)
 */
function decodeBin(buf: Buffer): number[] {
  if (buf.length < 12) throw new Error(`Truncated bin: ${buf.length} bytes`);
  const length = buf.readUInt32LE(8);
  if (buf.length < 12 + length * 8) throw new Error(`Truncated bin: expected ${12 + length * 8}, got ${buf.length}`);
  const prob = new Array<number>(length);
  for (let i = 0; i < length; i++) {
    prob[i] = buf.readDoubleLE(12 + i * 8);
  }
  return prob;
}

bootstrap().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
