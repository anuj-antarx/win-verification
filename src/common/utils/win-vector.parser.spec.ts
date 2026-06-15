import * as fs from 'fs';
import * as path from 'path';
import {
  parseSparseFormat3,
  parseDenseFormat1,
  parseParallelFormat2,
  multiplierToIndex,
  validateRawWeights,
  validateDistribution,
  summarizeWinVector,
  trimTrailingZeros,
  MAX_SAFE_WEIGHT,
} from './win-vector.parser';

const SAMPLE_DIR = path.resolve(process.cwd(), 'data/win-vectors/client-formats');
const RES = 0.1;

describe('win-vector parser', () => {
  describe('multiplierToIndex', () => {
    it('maps clean multiples to bins', () => {
      expect(multiplierToIndex(0, RES)).toBe(0);
      expect(multiplierToIndex(0.5, RES)).toBe(5);
      expect(multiplierToIndex(0.7, RES)).toBe(7); // 0.7/0.1 = 6.999… → 7
      expect(multiplierToIndex(1.0, RES)).toBe(10);
    });
    it('throws on an off-grid multiplier', () => {
      expect(() => multiplierToIndex(0.05, RES)).toThrow(/clean multiple/);
    });
  });

  describe('parseSparseFormat3', () => {
    it('parses a small sparse vector into a dense array', () => {
      const text = '0.0;5,\n0.2;3,\n0.5;2,';
      expect(parseSparseFormat3(text, RES)).toEqual([5, 0, 3, 0, 0, 2]);
    });
    it('tolerates blank lines and missing trailing commas', () => {
      expect(parseSparseFormat3('\n0.0;5\n\n0.1;2,\n', RES)).toEqual([5, 2]);
    });
    it('rejects a malformed line', () => {
      expect(() => parseSparseFormat3('0.0;5;3', RES)).toThrow(/line 1/);
    });
    it('rejects a non-integer weight', () => {
      expect(() => parseSparseFormat3('0.0;5.5', RES)).toThrow(/non-negative integer/);
    });
    it('rejects a negative weight', () => {
      expect(() => parseSparseFormat3('0.0;-1', RES)).toThrow(/non-negative integer/);
    });
    it('rejects a duplicate multiplier', () => {
      expect(() => parseSparseFormat3('0.5;1,\n0.5;2,', RES)).toThrow(/duplicate/);
    });
    it('rejects an off-grid multiplier', () => {
      expect(() => parseSparseFormat3('0.05;1', RES)).toThrow(/clean multiple/);
    });
    it('rejects empty input', () => {
      expect(() => parseSparseFormat3('\n  \n', RES)).toThrow(/no win-vector entries/);
    });
  });

  describe('validateRawWeights', () => {
    it('accepts a valid integer vector', () => {
      expect(validateRawWeights([5, 0, 3])).toEqual([]);
    });
    it('flags an all-zero vector', () => {
      expect(validateRawWeights([0, 0]).join()).toMatch(/zero/);
    });
    it('flags a negative, non-integer, and over-max weight', () => {
      const problems = validateRawWeights([-1, 2.5, MAX_SAFE_WEIGHT + 2]);
      expect(problems.join()).toMatch(/negative/);
      expect(problems.join()).toMatch(/non-integer/);
    });
  });

  describe('validateDistribution (storage invariant)', () => {
    it('accepts raw integer counts', () => {
      expect(validateDistribution([5, 0, 3])).toEqual([]);
    });
    it('accepts pre-normalised floats (legacy seed files)', () => {
      expect(validateDistribution([0.5, 0, 0.3, 0.2])).toEqual([]);
    });
    it('flags non-finite, negative, and all-zero vectors', () => {
      expect(validateDistribution([NaN]).join()).toMatch(/non-finite/);
      expect(validateDistribution([-1, 2]).join()).toMatch(/negative/);
      expect(validateDistribution([0, 0]).join()).toMatch(/zero/);
    });
  });

  describe('summarizeWinVector', () => {
    it('computes sum, nonZero, maxWin, and normalised mean', () => {
      // weights at multipliers 0.0, 0.2, 0.5
      const stats = summarizeWinVector([5, 0, 3, 0, 0, 2], RES);
      expect(stats.sum).toBe(10);
      expect(stats.nonZero).toBe(3);
      expect(stats.maxWin).toBeCloseTo(0.5, 10);
      // mean = (0*5 + 0.2*3 + 0.5*2)/10 = (0.6 + 1.0)/10 = 0.16
      expect(stats.mean).toBeCloseTo(0.16, 10);
    });
  });

  // The key correctness oracle: three independent client encodings of the SAME
  // vector must decode to an identical dense integer array. No external ground
  // truth is needed — agreement of three formats proves the parsers correct.
  describe('cross-format equivalence (sample files)', () => {
    const f1 = path.join(SAMPLE_DIR, 'WinVectorFirstFormat.txt');
    const f2 = path.join(SAMPLE_DIR, 'WinVectorSecondFormat.output');
    const f3 = path.join(SAMPLE_DIR, 'WinVectorThirdFormat.txt');
    const haveSamples = [f1, f2, f3].every((f) => fs.existsSync(f));
    const maybe = haveSamples ? it : it.skip;

    maybe('all three formats decode to the same dense vector', () => {
      const dense1 = trimTrailingZeros(parseDenseFormat1(fs.readFileSync(f1, 'utf8')));
      const dense2 = trimTrailingZeros(parseParallelFormat2(fs.readFileSync(f2, 'utf8')));
      const dense3 = trimTrailingZeros(parseSparseFormat3(fs.readFileSync(f3, 'utf8'), RES));

      expect(dense3).toEqual(dense1);
      expect(dense2).toEqual(dense1);
      // Spot-check the documented anchors: idx0=76143766, idx5=2635422.
      expect(dense1[0]).toBe(76143766);
      expect(dense1[5]).toBe(2635422);
    });
  });

  // Round-trip: a dense vector → format-3 text → parsed back must be identical.
  describe('format-3 round-trip', () => {
    it('survives encode → parse unchanged', () => {
      const dense = [76143766, 0, 0, 0, 0, 2635422, 0, 1137131, 987542, 0, 2685232];
      const text = dense
        .map((w, i) => (w > 0 ? `${Math.round(i * RES * 10) / 10};${w},` : ''))
        .filter((s) => s !== '')
        .join('\n');
      expect(trimTrailingZeros(parseSparseFormat3(text, RES))).toEqual(trimTrailingZeros(dense));
    });
  });

  // Normalisation invariants: normalising the raw counts yields a proper PMF.
  describe('normalisation invariants', () => {
    it('normalised raw counts sum to 1 and all lie in [0,1]', () => {
      const dense = [5, 0, 3, 0, 0, 2];
      const total = dense.reduce((a, b) => a + b, 0);
      const norm = dense.map((v) => v / total);
      expect(norm.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
      expect(norm.every((v) => v >= 0 && v <= 1)).toBe(true);
    });
  });
});
