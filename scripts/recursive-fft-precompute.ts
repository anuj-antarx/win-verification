#!/usr/bin/env ts-node
/**
 * Recursive FFT precompute — implements the exact algorithm from the client doc.
 *
 * Cooley-Tukey recursive FFT:
 *   - Split input into ODD-indexed and EVEN-indexed subsequences
 *   - P = FFT(odd), E = FFT(even)
 *   - output[k]       = P[k] + E[k] * (cos(-2πk/N) + i·sin(-2πk/N))
 *   - output[k + N/2] = P[k] - E[k] * (cos(-2πk/N) + i·sin(-2πk/N))
 *
 * IFFT (conjugate trick from doc):
 *   1. Conjugate the input
 *   2. Apply FFT
 *   3. Divide each element by N
 *   4. Keep real part; strip zero-padding back to convolution length
 *
 * Usage:
 *   npx ts-node scripts/recursive-fft-precompute.ts [maxPower] [--dump-text]
 *
 * Reads WIN_VECTOR_DIR + FFT_CACHE_DIR from .env (same as precompute-fft.ts).
 * Writes .bin files using the same PowerStore format so verify-fft-cache.js can
 * compare them directly against the client reference files.
 */

import * as fs   from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';

dotenv.config();

// ---------------------------------------------------------------------------
// Complex number helpers
// ---------------------------------------------------------------------------

type Cx = [number, number]; // [real, imag]

const add  = (a: Cx, b: Cx): Cx => [a[0] + b[0], a[1] + b[1]];
const sub  = (a: Cx, b: Cx): Cx => [a[0] - b[0], a[1] - b[1]];
const mul  = (a: Cx, b: Cx): Cx => [a[0]*b[0] - a[1]*b[1], a[0]*b[1] + a[1]*b[0]];
const conj = (a: Cx): Cx        => [a[0], -a[1]];
const real = (a: Cx): number    => a[0];

// ---------------------------------------------------------------------------
// Recursive FFT — exact translation of the doc algorithm
// ---------------------------------------------------------------------------

function fftRecursive(a: Cx[]): Cx[] {
  const N = a.length;
  if (N === 1) return a;

  // Doc uses 1-based indexing:
  //   "odd 1-based"  indexes = 1, 3, 5, ... = 0-based EVEN (0, 2, 4, ...) → P
  //   "even 1-based" indexes = 2, 4, 6, ... = 0-based ODD  (1, 3, 5, ...) → Q
  // This produces the standard Cooley-Tukey DIT recurrence:
  //   output[k]       = P[k] + e^{-2πik/N} * Q[k]
  //   output[k + N/2] = P[k] - e^{-2πik/N} * Q[k]
  const P_seq: Cx[] = [];   // 0-based even  (doc's "odd")
  const Q_seq: Cx[] = [];   // 0-based odd   (doc's "even")
  for (let i = 0; i < N; i++) {
    if (i % 2 === 0) P_seq.push(a[i]);
    else             Q_seq.push(a[i]);
  }

  const P = fftRecursive(P_seq);   // FFT of doc's "odd-indexed" values
  const E = fftRecursive(Q_seq);   // FFT of doc's "even-indexed" values

  const out: Cx[] = new Array(N);
  for (let k = 0; k < N / 2; k++) {
    const p = P[k];
    // Q = E[k] * (cos(-2πk/N) + i·sin(-2πk/N))
    const ang = -2 * Math.PI * k / N;
    const twiddle: Cx = [Math.cos(ang), Math.sin(ang)];
    const q = mul(E[k], twiddle);

    out[k]         = add(p, q);   //  P + Q
    out[k + N / 2] = sub(p, q);   //  P - Q
  }
  return out;
}

// ---------------------------------------------------------------------------
// IFFT — conjugate trick from doc
// ---------------------------------------------------------------------------

function ifft(a: Cx[]): Cx[] {
  const N = a.length;
  // 1. Conjugate the input
  const conjugated = a.map(conj);
  // 2. Apply FFT
  const transformed = fftRecursive(conjugated);
  // 3. Divide each element by N
  return transformed.map(c => [c[0] / N, c[1] / N]);
}

// ---------------------------------------------------------------------------
// Convolution (polynomial multiplication in probability space)
// ---------------------------------------------------------------------------

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function downsample(input: number[]): number[] {
  const n = input.length;
  const tmp = [...input];
  for (let i = 1; i < n; i += 2) {
    const half = tmp[i] / 2;
    tmp[i - 1] += half;
    if (i + 1 < n) tmp[i + 1] += half;
  }
  const outSize = Math.ceil(n / 2);
  const out: number[] = new Array(outSize);
  for (let i = 0; i < outSize; i++) out[i] = tmp[i * 2];
  return out;
}

function convolve(a: number[], b: number[], maxSize: number): { prob: number[]; resolution: number } {
  // We ignore resolution alignment here since self-convolution always has matching resolution.
  const n1 = a.length;
  const n2 = b.length;
  const resultLen = n1 + n2 - 1;
  const fftSize = nextPow2(resultLen);

  // Pad to FFT size
  const fa: Cx[] = new Array(fftSize).fill(null).map((_, i) => [i < n1 ? a[i] : 0, 0] as Cx);
  const fb: Cx[] = new Array(fftSize).fill(null).map((_, i) => [i < n2 ? b[i] : 0, 0] as Cx);

  // Forward FFT
  const FA = fftRecursive(fa);
  const FB = fftRecursive(fb);

  // Pointwise multiply in frequency domain
  const FC: Cx[] = FA.map((v, i) => mul(v, FB[i]));

  // Inverse FFT
  const fc = ifft(FC);

  // Take real part of first resultLen values, clamp negatives (doc: numeric inaccuracies)
  // Step 4 from doc: "Remove the extra trailing zeroes" = trim to resultLen
  let output: number[] = fc.slice(0, resultLen).map(c => Math.max(0, real(c)));

  // Downsample until fits in maxSize
  let curLen = resultLen;
  let resolutionFactor = 1; // tracks how many times we doubled the resolution
  while (curLen > maxSize) {
    output = downsample(output);
    curLen = output.length;
    resolutionFactor *= 2;
  }

  return { prob: output, resolution: resolutionFactor };
}

function normalize(prob: number[]): number[] {
  const sum = prob.reduce((a, b) => a + b, 0);
  if (sum === 0) return prob;
  return prob.map(v => v / sum);
}

// ---------------------------------------------------------------------------
// Binary cache format (matches PowerStoreService)
// ---------------------------------------------------------------------------

function encodeBin(prob: number[], resolution: number): Buffer {
  const buf = Buffer.allocUnsafe(12 + prob.length * 8);
  buf.writeDoubleLE(resolution, 0);
  buf.writeUInt32LE(prob.length, 8);
  for (let i = 0; i < prob.length; i++) {
    buf.writeDoubleLE(prob[i], 12 + i * 8);
  }
  return buf;
}

function writeBin(filePath: string, prob: number[], resolution: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, encodeBin(prob, resolution));
  fs.renameSync(tmp, filePath);
}

// ---------------------------------------------------------------------------
// Powers-of-2 decomposition (for convolveK)
// ---------------------------------------------------------------------------

function getPowersOfTwo(n: number): number[] {
  const result: number[] = [];
  let power = 1;
  while (n > 0) {
    if (n & 1) result.push(power);
    n >>= 1;
    power <<= 1;
  }
  return result.reverse();
}

// ---------------------------------------------------------------------------
// Main precompute loop
// ---------------------------------------------------------------------------

interface WinVector {
  gameId: string;
  featureMode: number;
  gambleLevel: number;
  prob: number[];
  resolution?: number;
}

function main() {
  const args = process.argv.slice(2);
  const dumpText = args.includes('--dump-text');
  const positional = args.filter(a => !a.startsWith('--'));
  const maxPower = parseInt(positional[0] ?? '32768', 10);

  if (isNaN(maxPower) || maxPower < 2 || (maxPower & (maxPower - 1)) !== 0) {
    console.error('maxPower must be a power of 2 >= 2');
    process.exit(1);
  }

  const winVectorDir = process.env.WIN_VECTOR_DIR;
  const fftCacheDir  = process.env.FFT_CACHE_DIR;
  const maxSize      = parseInt(process.env.MAX_FFT_DIST_SIZE ?? '50001', 10);

  if (!winVectorDir) { console.error('WIN_VECTOR_DIR not set'); process.exit(1); }
  if (!fftCacheDir)  { console.error('FFT_CACHE_DIR not set');  process.exit(1); }

  const files = fs.readdirSync(winVectorDir).filter(f => f.endsWith('.json'));
  console.log(`Recursive FFT precompute: maxPower=${maxPower}, ${files.length} win vector(s)`);

  for (const file of files) {
    const wv: WinVector = JSON.parse(fs.readFileSync(path.join(winVectorDir, file), 'utf8'));
    const baseResolution = wv.resolution ?? 0.1;
    const distKey = `${wv.gameId}:${wv.featureMode}:${wv.gambleLevel}`;
    const distDir = path.join(fftCacheDir, wv.gameId, String(wv.featureMode), String(wv.gambleLevel));

    console.log(`[${distKey}] Computing powers 2…${maxPower} (base prob length: ${wv.prob.length})`);

    // Table holds: prob array + cumulative resolution multiplier
    const table = new Map<number, { prob: number[]; resMul: number }>();
    table.set(1, { prob: wv.prob, resMul: 1 });

    const powers = getPowersOfTwo(maxPower);
    const needed = new Set(powers);
    const highest = powers[0];

    let p = 1;
    while (p < highest) {
      const next = p * 2;
      const prev = table.get(p)!;

      const { prob: convProb, resolution: resMul } = convolve(prev.prob, prev.prob, maxSize);
      const normProb = normalize(convProb);
      const totalResMul = prev.resMul * resMul;

      table.set(next, { prob: normProb, resMul: totalResMul });

      // Write .bin file — resolution stored as actual value (baseResolution * multiplier)
      const actualResolution = baseResolution * totalResMul;
      const binFile = path.join(distDir, `${next}.bin`);
      writeBin(binFile, normProb, actualResolution);

      if (dumpText) {
        const txtFile = path.join(distDir, `${next}.txt`);
        fs.writeFileSync(txtFile, JSON.stringify(normProb));
        console.log(`[${distKey}] Wrote ${txtFile}`);
      }

      if (!needed.has(p)) table.delete(p);
      p = next;
    }

    console.log(`[${distKey}] Done`);
  }

  console.log('Recursive FFT precompute complete.');
}

main();
