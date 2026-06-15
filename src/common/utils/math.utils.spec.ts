import {
  getPowersOfTwo,
  getWeightedIndex,
  normalize,
  computeProbScore,
} from './math.utils';

describe('math.utils', () => {
  describe('getPowersOfTwo', () => {
    it('decomposes K into descending powers of two', () => {
      expect(getPowersOfTwo(13)).toEqual([8, 4, 1]);
      expect(getPowersOfTwo(1)).toEqual([1]);
      expect(getPowersOfTwo(16)).toEqual([16]);
      expect(getPowersOfTwo(0)).toEqual([]);
    });
  });

  describe('normalize', () => {
    it('scales a vector to sum 1', () => {
      const n = normalize([2, 2, 6]);
      expect(n).toEqual([0.2, 0.2, 0.6]);
      expect(n.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
    });
    it('returns all zeros for an all-zero input (no divide-by-zero)', () => {
      expect(normalize([0, 0, 0])).toEqual([0, 0, 0]);
    });
  });

  describe('getWeightedIndex', () => {
    const spy = jest.spyOn(Math, 'random');
    afterEach(() => spy.mockReset());
    afterAll(() => spy.mockRestore());

    it('selects the bucket the random draw lands in', () => {
      // weights [1,3,6] (total 10). rand = 0.05*10 = 0.5 → bucket 0.
      spy.mockReturnValue(0.05);
      expect(getWeightedIndex([1, 3, 6])).toBe(0);
      // rand = 0.2*10 = 2.0 → past bucket0(1), into bucket1.
      spy.mockReturnValue(0.2);
      expect(getWeightedIndex([1, 3, 6])).toBe(1);
      // rand = 0.95*10 = 9.5 → into bucket2.
      spy.mockReturnValue(0.95);
      expect(getWeightedIndex([1, 3, 6])).toBe(2);
    });

    it('skips zero-weight buckets', () => {
      spy.mockReturnValue(0.0);
      expect(getWeightedIndex([0, 0, 5])).toBe(2);
    });
  });

  // computeProbScore is the scoring core. These are CLOSED-FORM cases — no
  // convolution needed — so the right-tail P(X >= observed) is hand-computable
  // and the score direction is pinned exactly.
  describe('computeProbScore — analytic golden cases', () => {
    // Two-point: equal mass at support 0 and 1.
    const twoPointProb = [0.5, 0.5];
    const twoPointSupport = [0, 1];

    it('two-point: tail at the minimum is 1.0', () => {
      expect(computeProbScore(twoPointProb, twoPointSupport, 0)).toBeCloseTo(1.0, 12);
    });
    it('two-point: tail at the upper atom is 0.5', () => {
      expect(computeProbScore(twoPointProb, twoPointSupport, 1)).toBeCloseTo(0.5, 12);
    });
    it('two-point: tail beyond all support is 0', () => {
      expect(computeProbScore(twoPointProb, twoPointSupport, 1.5)).toBeCloseTo(0.0, 12);
    });

    // Fair six-sided die: uniform mass over support 1..6.
    const dieProb = new Array(6).fill(1 / 6);
    const dieSupport = [1, 2, 3, 4, 5, 6];

    it('fair die: P(X >= 4) = 3/6 = 0.5', () => {
      expect(computeProbScore(dieProb, dieSupport, 4)).toBeCloseTo(0.5, 12);
    });
    it('fair die: P(X >= 6) = 1/6', () => {
      expect(computeProbScore(dieProb, dieSupport, 6)).toBeCloseTo(1 / 6, 12);
    });
    it('fair die: P(X >= 1) = 1.0 (whole mass)', () => {
      expect(computeProbScore(dieProb, dieSupport, 1)).toBeCloseTo(1.0, 12);
    });
  });

  // The headline interpretation the dashboard relies on: an observed total far
  // ABOVE the distribution scores ~0 (high anomaly), far BELOW scores ~1 (low
  // anomaly), and near the median scores ~0.5 (not flagged).
  describe('computeProbScore — score direction', () => {
    const prob = new Array(101).fill(1 / 101);
    const support = prob.map((_, i) => i * 0.1); // 0.0 .. 10.0

    it('observed below the support scores high (~1)', () => {
      expect(computeProbScore(prob, support, -1)).toBeCloseTo(1.0, 12);
    });
    it('observed at the median scores ~0.5', () => {
      expect(computeProbScore(prob, support, 5.0)).toBeGreaterThan(0.45);
      expect(computeProbScore(prob, support, 5.0)).toBeLessThan(0.55);
    });
    it('observed above the support scores low (~0)', () => {
      expect(computeProbScore(prob, support, 100)).toBeCloseTo(0.0, 12);
    });
    it('score is monotonically non-increasing as observed rises', () => {
      const a = computeProbScore(prob, support, 2.0);
      const b = computeProbScore(prob, support, 5.0);
      const c = computeProbScore(prob, support, 8.0);
      expect(a).toBeGreaterThanOrEqual(b);
      expect(b).toBeGreaterThanOrEqual(c);
    });
  });
});
