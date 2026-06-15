#!/usr/bin/env node
/**
 * Relative-error verification of FFT cache vs reference distribution.
 *
 * Reports errors as |cached - ref| / ref  so large and small values are
 * compared on equal footing.  Indexes are grouped by order of magnitude of
 * the reference value so you can see whether the relative error is
 * consistent across the value range.
 *
 * Usage:
 *   node scripts/verify-fft-relative.js <binFile> <refFile> [minValue]
 *
 *   minValue  Skip bins where ref < minValue (default: 1e-30, effectively
 *             all non-zero ref values).  Use e.g. 1e-12 to focus only on
 *             signal-level bins.
 *
 * Example:
 *   node scripts/verify-fft-relative.js \
 *     data/fft-cache/bdg163094/0/1/32768.bin \
 *     data/win-vectors/RegularLevel1_32768Dist.output
 */

const fs = require('fs');

const [,, binFile, refFile, minValueArg] = process.argv;
if (!binFile || !refFile) {
  console.error('Usage: node scripts/verify-fft-relative.js <binFile> <refFile> [minValue]');
  process.exit(1);
}
const MIN_VALUE = minValueArg != null ? parseFloat(minValueArg) : 1e-30;

// ---------------------------------------------------------------------------
// Read bin
// ---------------------------------------------------------------------------
let binBuf;
try { binBuf = fs.readFileSync(binFile); }
catch (e) { console.error(`Cannot read bin: ${e.message}`); process.exit(1); }

const resolution = binBuf.readDoubleLE(0);
const probLength = binBuf.readUInt32LE(8);
const cached = new Array(probLength);
for (let i = 0; i < probLength; i++) cached[i] = binBuf.readDoubleLE(12 + i * 8);

// ---------------------------------------------------------------------------
// Read ref
// ---------------------------------------------------------------------------
let ref;
try {
  const raw = fs.readFileSync(refFile);
  // Handle UTF-16 LE (BOM: FF FE) — common when files originate from Windows tools
  const text = (raw[0] === 0xFF && raw[1] === 0xFE)
    ? raw.slice(2).toString('utf16le')
    : raw.toString('utf8');
  ref = JSON.parse(text);
} catch (e) { console.error(`Cannot read ref: ${e.message}`); process.exit(1); }

if (probLength !== ref.length) {
  console.error(`LENGTH MISMATCH: cached=${probLength}  ref=${ref.length}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Compute relative errors, grouped by order of magnitude of ref value
// ---------------------------------------------------------------------------
// Buckets: each covers one decade, keyed by floor(log10(ref))
const buckets = new Map(); // exponent → { count, maxRelErr, maxRelIdx, sumRelErr, maxAbsErr }

let skippedZero = 0;
let skippedMinValue = 0;

for (let i = 0; i < probLength; i++) {
  const r = ref[i];
  const c = cached[i];

  if (r === 0 && c === 0) { skippedZero++; continue; }
  if (r < MIN_VALUE)       { skippedMinValue++; continue; }

  const absDiff  = Math.abs(c - r);
  const relError = absDiff / r;
  const exp      = Math.floor(Math.log10(r));

  if (!buckets.has(exp)) {
    buckets.set(exp, { count: 0, maxRelErr: 0, maxRelIdx: -1, sumRelErr: 0, maxAbsErr: 0 });
  }
  const b = buckets.get(exp);
  b.count++;
  b.sumRelErr += relError;
  if (relError > b.maxRelErr) { b.maxRelErr = relError; b.maxRelIdx = i; }
  if (absDiff  > b.maxAbsErr)   b.maxAbsErr = absDiff;
}

// ---------------------------------------------------------------------------
// Print
// ---------------------------------------------------------------------------
console.log(`Bin file : ${binFile}`);
console.log(`Ref file : ${refFile}`);
console.log(`Resolution (bin): ${resolution}`);
console.log(`Array length    : ${probLength}`);
console.log(`Min value filter: ${MIN_VALUE}`);
console.log(`Skipped (both=0): ${skippedZero}`);
console.log(`Skipped (ref<min): ${skippedMinValue}`);
console.log('');
console.log('Relative errors by order of magnitude of reference value');
console.log('─'.repeat(80));
console.log(
  'Ref magnitude'.padEnd(18),
  'Indexes'.padStart(6),
  'Max rel-err'.padStart(14),
  'Mean rel-err'.padStart(14),
  'Max abs-err'.padStart(14),
  'Worst idx'.padStart(10),
);
console.log('─'.repeat(80));

const sortedExps = [...buckets.keys()].sort((a, b) => b - a); // descending (largest first)
for (const exp of sortedExps) {
  const b = buckets.get(exp);
  const label = `~1e${exp >= 0 ? '+' : ''}${exp}`;
  console.log(
    label.padEnd(18),
    String(b.count).padStart(6),
    b.maxRelErr.toExponential(3).padStart(14),
    (b.sumRelErr / b.count).toExponential(3).padStart(14),
    b.maxAbsErr.toExponential(3).padStart(14),
    String(b.maxRelIdx).padStart(10),
  );
}
console.log('─'.repeat(80));
