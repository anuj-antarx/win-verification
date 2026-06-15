/**
 * Returns the powers of 2 that sum to n (descending order).
 * e.g. 13 → [8, 4, 1]
 */
export function getPowersOfTwo(n: number): number[] {
  const result: number[] = [];
  let power = 1;
  while (n > 0) {
    if (n & 1) result.push(power);
    n >>= 1;
    power <<= 1;
  }
  return result.reverse();
}

/**
 * Weighted random index selection.
 */
export function getWeightedIndex(weights: number[]): number {
  const total = weights.reduce((a, b) => a + b, 0);
  let rand = Math.random() * total;
  for (let i = 0; i < weights.length; i++) {
    if (rand < weights[i]) return i;
    rand -= weights[i];
  }
  return weights.length - 1;
}

/**
 * Normalize an array so values sum to 1.
 */
export function normalize(arr: number[]): number[] {
  const sum = arr.reduce((a, b) => a + b, 0);
  if (sum === 0) return arr.map(() => 0);
  return arr.map((v) => v / sum);
}

/**
 * Compute the right-tail probability: P(X >= observedSum).
 *
 * Finds the first index where support[i] >= observedSum via binary search
 * (equivalent to std::lower_bound), then sums prob from that index onwards.
 *
 * Interpretation of the returned score:
 *   score ≈ 0  → observed is anomalously HIGH (almost nothing scores this high)
 *   score ≈ 1  → observed is anomalously LOW  (almost everything scores this high or higher)
 *   score ≈ 0.5 → observed is near the centre of the distribution
 *
 * @param prob     normalised probability array
 * @param support  support array (monotonically increasing, same length as prob)
 * @param observedSum  total observed value across K rounds
 */
export function computeProbScore(prob: number[], support: number[], observedSum: number): number {
  // Binary search: first index where support[i] >= observedSum
  let lo = 0;
  let hi = support.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (support[mid] < observedSum) lo = mid + 1;
    else hi = mid;
  }
  // lo === support.length means observed is beyond all support → right tail = 0
  let probScore = 0;
  for (let i = lo; i < prob.length; i++) {
    probScore += prob[i];
  }
  return Math.max(0, Math.min(1, probScore));
}
