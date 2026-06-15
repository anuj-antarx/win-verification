#!/usr/bin/env node
/**
 * Verify that the precomputed FFT cache for a given distKey + power matches
 * a reference distribution file produced by the game engine.
 *
 * Usage:
 *   node scripts/verify-fft-cache.js <binFile> <refFile> [tolerance]
 *
 * Example:
 *   node scripts/verify-fft-cache.js \
 *     data/fft-cache/bdg163094/0/1/32768.bin \
 *     data/win-vectors/RegularLevel1_32768Dist.output \
 *     1e-9
 *
 * Binary format expected in <binFile> (little-endian):
 *   float64  resolution  (8 bytes)
 *   uint32   prob_length (4 bytes)
 *   float64  prob[0..N]  (N × 8 bytes)
 *
 * <refFile> must be a JSON array of numbers (one line, Java-style E notation ok).
 */

const fs = require('fs');

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------
const [,, binFile, refFile, toleranceArg] = process.argv;

if (!binFile || !refFile) {
  console.error('Usage: node scripts/verify-fft-cache.js <binFile> <refFile> [tolerance]');
  process.exit(1);
}

const TOLERANCE = toleranceArg != null ? parseFloat(toleranceArg) : 1e-9;

// ---------------------------------------------------------------------------
// Read & decode .bin
// ---------------------------------------------------------------------------
let binBuf;
try {
  binBuf = fs.readFileSync(binFile);
} catch (e) {
  console.error(`Cannot read bin file: ${e.message}`);
  process.exit(1);
}

if (binBuf.length < 12) {
  console.error(`Bin file too small (${binBuf.length} bytes) — not a valid power store entry.`);
  process.exit(1);
}

const resolution = binBuf.readDoubleLE(0);
const probLength = binBuf.readUInt32LE(8);
const expectedSize = 12 + probLength * 8;

if (binBuf.length < expectedSize) {
  console.error(`Bin file truncated: expected ${expectedSize} bytes, got ${binBuf.length}`);
  process.exit(1);
}

const cached = new Array(probLength);
for (let i = 0; i < probLength; i++) {
  cached[i] = binBuf.readDoubleLE(12 + i * 8);
}

// ---------------------------------------------------------------------------
// Read & parse reference file
// ---------------------------------------------------------------------------
let refRaw;
try {
  const refBuf = fs.readFileSync(refFile);
  refRaw = (refBuf[0] === 0xFF && refBuf[1] === 0xFE)
    ? refBuf.slice(2).toString('utf16le')
    : refBuf.toString('utf8');
} catch (e) {
  console.error(`Cannot read ref file: ${e.message}`);
  process.exit(1);
}

let ref;
try {
  ref = JSON.parse(refRaw);
} catch (e) {
  console.error(`Failed to parse ref file as JSON: ${e.message}`);
  process.exit(1);
}

if (!Array.isArray(ref)) {
  console.error('Ref file must be a JSON array.');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Compare
// ---------------------------------------------------------------------------
console.log(`Bin  : ${binFile}`);
console.log(`Ref  : ${refFile}`);
console.log(`Resolution (from bin): ${resolution}`);
console.log(`Cached length : ${probLength}`);
console.log(`Ref    length : ${ref.length}`);
console.log(`Tolerance     : ${TOLERANCE}`);
console.log('');

if (probLength !== ref.length) {
  console.error(`LENGTH MISMATCH: cached=${probLength}  ref=${ref.length}`);
  process.exit(1);
}

let maxAbsDiff = 0;
let maxAbsIdx = 0;
let sumAbsDiff = 0;
let mismatchCount = 0;
const SHOW_FIRST = 5;
const mismatches = [];

for (let i = 0; i < probLength; i++) {
  const diff = Math.abs(cached[i] - ref[i]);
  sumAbsDiff += diff;
  if (diff > maxAbsDiff) { maxAbsDiff = diff; maxAbsIdx = i; }
  if (diff > TOLERANCE) {
    mismatchCount++;
    if (mismatches.length < SHOW_FIRST) {
      mismatches.push({ i, cached: cached[i], ref: ref[i], diff });
    }
  }
}

const meanAbsDiff = sumAbsDiff / probLength;

console.log(`Max  |diff| : ${maxAbsDiff.toExponential(6)}  at index ${maxAbsIdx}`);
console.log(`Mean |diff| : ${meanAbsDiff.toExponential(6)}`);
console.log(`Elements exceeding tolerance: ${mismatchCount} / ${probLength}`);
console.log('');

if (mismatchCount > 0) {
  console.log(`First ${Math.min(SHOW_FIRST, mismatches.length)} mismatch(es):`);
  for (const m of mismatches) {
    console.log(`  [${m.i}]  cached=${m.cached}  ref=${m.ref}  diff=${m.diff.toExponential(4)}`);
  }
  console.log('');
  console.log('RESULT: MISMATCH');
  process.exit(1);
} else {
  console.log('RESULT: OK — all elements within tolerance');
}
