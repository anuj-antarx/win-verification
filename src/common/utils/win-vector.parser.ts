/**
 * Win-vector parsing, validation, and summary helpers.
 *
 * The client emits the same vector in three interchangeable encodings (see
 * `data/win-vectors/client-formats/`). Production ingestion accepts only the
 * sparse `multiplier;weight` form (format 3), but the dense (format 1) and
 * parallel-array (format 2) parsers exist so the test-suite can prove all three
 * decode to an identical dense integer vector — three independent encodings
 * agreeing is our correctness oracle when no external ground truth exists.
 *
 * Every vector is stored as RAW INTEGER weights. Integers up to 2^53-1 round-trip
 * losslessly through MongoDB's BSON double, and the raw counts preserve the
 * sample-size signal that normalising away would destroy. Normalisation happens
 * lazily on read (DistributionService.getDistribution).
 */

/**
 * Largest integer weight that survives MongoDB's BSON double without precision
 * loss. The observed client max is ~76M, comfortably under this bound.
 */
export const MAX_SAFE_WEIGHT = Number.MAX_SAFE_INTEGER; // 2^53 - 1

/** Summary statistics for a dense integer win vector. */
export interface WinVectorStats {
  /** Σ of all weights (total sample count). */
  sum: number;
  /** Number of bins with a non-zero weight. */
  nonZero: number;
  /** Multiplier of the highest non-zero bin (largest single-spin win modelled). */
  maxWin: number;
  /** Normalised mean win = Σ(multiplier × weight) / Σ(weight). */
  mean: number;
  /** Number of bins (vector length). */
  length: number;
  /** Bin step size (multiplier per index). */
  resolution: number;
}

/**
 * Map a multiplier to its dense bin index for a given resolution, asserting the
 * multiplier lands exactly on a bin. e.g. resolution 0.1, multiplier 0.5 → 5.
 * @throws Error if the multiplier is not a clean multiple of the resolution.
 */
export function multiplierToIndex(multiplier: number, resolution: number): number {
  if (resolution <= 0) throw new Error(`resolution must be > 0 (got ${resolution})`);
  const raw = multiplier / resolution;
  const index = Math.round(raw);
  // Floating point: 0.7/0.1 = 6.999…; allow a small tolerance, then assert the
  // rounded index reproduces the multiplier so we never silently misbin.
  if (Math.abs(raw - index) > 1e-6) {
    throw new Error(
      `multiplier ${multiplier} is not a clean multiple of resolution ${resolution}`,
    );
  }
  if (index < 0) throw new Error(`multiplier ${multiplier} maps to negative index`);
  return index;
}

/**
 * Parse the sparse `multiplier;weight` format (format 3) into a dense integer
 * weight array of length `maxIndex + 1`.
 *
 * Each non-blank line is `"<multiplier>;<weight>,"` (the trailing comma is
 * optional). Blank lines are ignored. This parser is strict — it throws with a
 * precise reason on any malformed line, duplicate index, or non-integer/negative
 * weight, so a bad upload fails loudly rather than ingesting corrupt data.
 *
 * @throws Error with a 1-based line number and reason on the first problem.
 */
export function parseSparseFormat3(text: string, resolution: number): number[] {
  const sparse = new Map<number, number>();
  let maxIndex = 0;

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim().replace(/,$/, '');
    if (line === '') continue;

    const parts = line.split(';');
    if (parts.length !== 2) {
      throw new Error(`line ${i + 1}: expected "multiplier;weight", got "${lines[i]}"`);
    }
    const multiplier = Number(parts[0]);
    const weight = Number(parts[1]);
    if (!Number.isFinite(multiplier)) {
      throw new Error(`line ${i + 1}: multiplier "${parts[0]}" is not a finite number`);
    }
    if (!Number.isFinite(weight)) {
      throw new Error(`line ${i + 1}: weight "${parts[1]}" is not a finite number`);
    }
    if (!Number.isInteger(weight) || weight < 0) {
      throw new Error(`line ${i + 1}: weight ${weight} must be a non-negative integer`);
    }
    if (weight > MAX_SAFE_WEIGHT) {
      throw new Error(`line ${i + 1}: weight ${weight} exceeds MAX_SAFE_WEIGHT ${MAX_SAFE_WEIGHT}`);
    }

    let index: number;
    try {
      index = multiplierToIndex(multiplier, resolution);
    } catch (e) {
      throw new Error(`line ${i + 1}: ${(e as Error).message}`);
    }
    if (sparse.has(index)) {
      throw new Error(`line ${i + 1}: duplicate multiplier ${multiplier} (index ${index})`);
    }

    sparse.set(index, weight);
    if (index > maxIndex) maxIndex = index;
  }

  if (sparse.size === 0) throw new Error('no win-vector entries found');

  const prob = new Array<number>(maxIndex + 1).fill(0);
  for (const [index, weight] of sparse) prob[index] = weight;
  return prob;
}

/**
 * Parse the dense array format (format 1): a JSON-style `[a, b, c, …]` list of
 * integer weights, one per bin (zeros included). Test/diagnostic only.
 */
export function parseDenseFormat1(text: string): number[] {
  const trimmed = text.trim();
  const inner = trimmed.replace(/^\[/, '').replace(/\]$/, '');
  return inner
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '')
    .map((s, i) => {
      const n = Number(s);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error(`value at position ${i} ("${s}") must be a non-negative integer`);
      }
      return n;
    });
}

/**
 * Parse the parallel-array format (format 2): a `[weights…]` block and a
 * `[indices…]` block (separated by a `----` line) where `weights[j]` belongs at
 * `indices[j]`. Decodes to a dense integer array. Test/diagnostic only.
 */
export function parseParallelFormat2(text: string): number[] {
  // Drop the trailing dashed separator (and anything after it), then split on
  // the array-opening `[`. The client's brackets are frequently left unclosed,
  // so we cannot rely on a `[...]` match — the first chunk is the weights array,
  // the second the indices array.
  const body = text.split(/-{3,}/)[0];
  const chunks = body
    .split('[')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  if (chunks.length < 2) {
    throw new Error('expected two bracketed arrays (weights and indices)');
  }
  const nums = (chunk: string): number[] =>
    chunk
      .replace(/\]$/, '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '')
      .map((s) => Number(s));

  const weights = nums(chunks[0]);
  const indices = nums(chunks[1]);
  if (weights.length !== indices.length) {
    throw new Error(
      `weights length ${weights.length} != indices length ${indices.length}`,
    );
  }

  const maxIndex = indices.reduce((m, i) => Math.max(m, i), 0);
  const prob = new Array<number>(maxIndex + 1).fill(0);
  for (let j = 0; j < weights.length; j++) {
    const idx = indices[j];
    const w = weights[j];
    if (!Number.isInteger(idx) || idx < 0) {
      throw new Error(`index at position ${j} (${idx}) must be a non-negative integer`);
    }
    if (!Number.isInteger(w) || w < 0) {
      throw new Error(`weight at position ${j} (${w}) must be a non-negative integer`);
    }
    prob[idx] = w;
  }
  return prob;
}

/**
 * Stage-1 structural validation of a raw integer weight vector. Returns a list
 * of human-readable problems; an empty list means the vector is valid. Used by
 * both ingestion (reject the upload) and the on-demand validity endpoint
 * (report against the stored vector).
 */
export function validateRawWeights(prob: number[]): string[] {
  const problems: string[] = [];
  if (!Array.isArray(prob) || prob.length === 0) {
    return ['vector is empty'];
  }

  let sum = 0;
  let firstBad = -1;
  let nonInteger = -1;
  let negative = -1;
  let overMax = -1;
  for (let i = 0; i < prob.length; i++) {
    const v = prob[i];
    if (!Number.isFinite(v)) {
      if (firstBad < 0) firstBad = i;
      continue;
    }
    if (v < 0 && negative < 0) negative = i;
    if (!Number.isInteger(v) && nonInteger < 0) nonInteger = i;
    if (v > MAX_SAFE_WEIGHT && overMax < 0) overMax = i;
    sum += v;
  }

  if (firstBad >= 0) problems.push(`non-finite weight at index ${firstBad}`);
  if (negative >= 0) problems.push(`negative weight at index ${negative} (${prob[negative]})`);
  if (nonInteger >= 0) {
    problems.push(`non-integer weight at index ${nonInteger} (${prob[nonInteger]})`);
  }
  if (overMax >= 0) {
    problems.push(`weight at index ${overMax} (${prob[overMax]}) exceeds MAX_SAFE_WEIGHT`);
  }
  if (sum <= 0) problems.push('total weight is zero — cannot normalise');

  return problems;
}

/**
 * Stage-1+2 STORAGE validation, format-agnostic. Unlike {@link validateRawWeights}
 * this does NOT require integers, because a stored vector may legitimately be
 * raw integer counts (format-3 ingestion) OR pre-normalised floats (the legacy
 * `WIN_VECTOR_DIR` seed files). The invariant that must hold for either is that
 * the vector is usable as a probability distribution once normalised on read:
 * every weight finite and non-negative, and a positive total so it can be
 * scaled to sum 1. Returns a list of problems; empty means usable.
 */
export function validateDistribution(prob: number[]): string[] {
  const problems: string[] = [];
  if (!Array.isArray(prob) || prob.length === 0) {
    return ['vector is empty'];
  }

  let sum = 0;
  let nonFinite = -1;
  let negative = -1;
  for (let i = 0; i < prob.length; i++) {
    const v = prob[i];
    if (!Number.isFinite(v)) {
      if (nonFinite < 0) nonFinite = i;
      continue;
    }
    if (v < 0 && negative < 0) negative = i;
    sum += v;
  }

  if (nonFinite >= 0) problems.push(`non-finite weight at index ${nonFinite}`);
  if (negative >= 0) problems.push(`negative weight at index ${negative} (${prob[negative]})`);
  if (sum <= 0) problems.push('total weight is zero — cannot normalise');
  return problems;
}

/** Compute summary statistics for a dense integer win vector. */
export function summarizeWinVector(prob: number[], resolution: number): WinVectorStats {
  let sum = 0;
  let nonZero = 0;
  let maxWinIndex = 0;
  let weightedIndexSum = 0;
  for (let i = 0; i < prob.length; i++) {
    const w = prob[i];
    if (w !== 0) {
      nonZero++;
      maxWinIndex = i;
    }
    sum += w;
    weightedIndexSum += i * w;
  }
  const mean = sum > 0 ? (weightedIndexSum / sum) * resolution : 0;
  return {
    sum,
    nonZero,
    maxWin: maxWinIndex * resolution,
    mean,
    length: prob.length,
    resolution,
  };
}

/** Drop trailing zero bins (for length-agnostic comparison of equivalent vectors). */
export function trimTrailingZeros(prob: number[]): number[] {
  let end = prob.length;
  while (end > 0 && prob[end - 1] === 0) end--;
  return prob.slice(0, end);
}
