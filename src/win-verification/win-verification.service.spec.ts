import { Test, TestingModule } from '@nestjs/testing';
import { WV_REDIS_SERVICE } from '../shared/redis-config';
import { ConfigService } from '@nestjs/config';
import { NotFoundException } from '@nestjs/common';
import { WinVerificationService } from './win-verification.service';
import { RoundsService } from '../rounds/rounds.service';
import { DistributionService } from '../distribution/distribution.service';
import { FftService } from '../fft/fft.service';
import { GamesService } from '../games/games.service';
import { IGambleWeight, ILabeledLevel } from '../common/interfaces/round.interface';
import { IDistribution } from '../common/interfaces/distribution.interface';
import { InvalidDistributionError } from '../common/errors/invalid-distribution.error';

const mockGameConfig = {
  gameId: 'bdg163094',
  name: 'BDG163094',
  variant: 94,
  featureModes: [0, 1, 2, 3, 4, 5],
  creditsPerBet: 10,
  allowedGambleModes: [0, 1, 3, 4, 5],
  gambleLevels: [1, 2, 3],
  maxDistSize: 50001,
};

const mockDist: IDistribution = { prob: [0.5, 0.3, 0.2], support: [0, 0.1, 0.2], resolution: 0.1 };
const mockConvolvedDist: IDistribution = {
  prob: [0.25, 0.3, 0.25, 0.12, 0.08],
  support: [0, 0.1, 0.2, 0.3, 0.4],
  resolution: 0.1,
};

function buildLabeledMap(entries: Array<[number, Partial<ILabeledLevel>]>): Map<number, ILabeledLevel> {
  const map = new Map<number, ILabeledLevel>();
  for (const [level, partial] of entries) {
    map.set(level, {
      level,
      totalRounds: 0,
      totalBetAmount: 0,
      totalWinAmount: 0,
      totalNormalizedWin: 0,
      ...partial,
    });
  }
  return map;
}

describe('WinVerificationService', () => {
  let service: WinVerificationService;
  let roundsService: jest.Mocked<RoundsService>;
  let distributionService: jest.Mocked<DistributionService>;
  let fftService: jest.Mocked<FftService>;
  let cache: jest.Mocked<any>;

  beforeEach(async () => {
    cache = {
      getJSON: jest.fn().mockResolvedValue(null),
      setJSON: jest.fn().mockResolvedValue(undefined),
      del: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WinVerificationService,
        {
          provide: RoundsService,
          useValue: {
            // getRoundsInWindow is called twice: once for all rounds, once for gamble-only
            getRoundsInWindow: jest.fn().mockResolvedValue([]),
            computeGambleWeights: jest.fn().mockReturnValue({ levelStats: [], weights: [] }),
            labelRounds: jest.fn().mockReturnValue(new Map()),
          },
        },
        {
          provide: DistributionService,
          useValue: {
            getDistribution: jest.fn().mockResolvedValue(mockDist),
            getLowestAvailableLevel: jest.fn().mockResolvedValue(null),
          },
        },
        {
          provide: FftService,
          useValue: { convolveK: jest.fn().mockResolvedValue(mockConvolvedDist) },
        },
        {
          provide: GamesService,
          useValue: {
            getConfig: jest.fn().mockReturnValue(mockGameConfig),
            getMaxDistSize: jest.fn().mockReturnValue(50001),
            // Default downsample threshold = the distribution's own size.
            getDownsampleLimit: jest.fn((_gameId: string, size: number) => size),
          },
        },
        { provide: WV_REDIS_SERVICE, useValue: cache },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn().mockImplementation((key: string, def?: any) => {
              const m: Record<string, any> = {
                'monitor.anomalyThresholdLow': 0.05,
                'monitor.anomalyThresholdHigh': 0.95,
                'monitor.windowMinutes': 15,
              };
              return m[key] ?? def;
            }),
          },
        },
      ],
    }).compile();

    service = module.get<WinVerificationService>(WinVerificationService);
    roundsService = module.get(RoundsService);
    distributionService = module.get(DistributionService);
    fftService = module.get(FftService);
  });

  const START = new Date('2024-01-01T00:00:00Z');
  const END = new Date('2024-01-01T01:00:00Z');

  // ---------------------------------------------------------------------------
  describe('cache behaviour', () => {
    it('returns cached result without hitting DB', async () => {
      const cached = { gameId: 'bdg163094', featureMode: 0, totalRoundsAnalyzed: 5, levelScores: [], computedAt: new Date(), startTime: START, endTime: END };
      cache.getJSON.mockResolvedValue(cached);
      const result = await service.runMonitor('bdg163094', 0, START, END);
      expect(result).toBe(cached);
      expect(roundsService.getRoundsInWindow).not.toHaveBeenCalled();
    });

    it('does NOT cache when no gamble weights found', async () => {
      await service.runMonitor('bdg163094', 0, START, END);
      expect(cache.setJSON).not.toHaveBeenCalled();
    });

    it('caches result when level scores are produced', async () => {
      const weights: IGambleWeight[] = [{ level: 1, weight: 5 }];
      (roundsService.computeGambleWeights as jest.Mock).mockReturnValue({ levelStats: [], weights });
      (roundsService.labelRounds as jest.Mock).mockReturnValue(
        buildLabeledMap([[1, { totalRounds: 5, totalBetAmount: 50, totalWinAmount: 250 }]]),
      );
      await service.runMonitor('bdg163094', 0, START, END);
      expect(cache.setJSON).toHaveBeenCalledWith(
        expect.stringContaining('monitor:bdg163094:0:'),
        expect.any(Object),
        { ttlSeconds: 300 },
      );
    });
  });

  // ---------------------------------------------------------------------------
  describe('two-query pattern', () => {
    it('fetches all rounds AND gamble-only rounds separately', async () => {
      await service.runMonitor('bdg163094', 0, START, END);
      // First call: all rounds (gambleOfferedOnly defaults to false/undefined)
      expect(roundsService.getRoundsInWindow).toHaveBeenCalledWith('bdg163094', 0, START, END);
      // Second call: gamble-only
      expect(roundsService.getRoundsInWindow).toHaveBeenCalledWith('bdg163094', 0, START, END, true);
      expect(roundsService.getRoundsInWindow).toHaveBeenCalledTimes(2);
    });

    it('passes gamble rounds to computeGambleWeights, all rounds to labelRounds', async () => {
      const allRounds = [{ gameId: 'bdg163094', featureMode: 0 }] as any;
      const gambleRounds = [{ gameId: 'bdg163094', featureMode: 0, gambleOffered: true }] as any;

      (roundsService.getRoundsInWindow as jest.Mock)
        .mockResolvedValueOnce(allRounds)    // first call → all rounds
        .mockResolvedValueOnce(gambleRounds); // second call → gamble rounds

      const weights: IGambleWeight[] = [{ level: 1, weight: 5 }];
      (roundsService.computeGambleWeights as jest.Mock).mockReturnValue({ levelStats: [], weights });
      (roundsService.labelRounds as jest.Mock).mockReturnValue(new Map());

      await service.runMonitor('bdg163094', 0, START, END);

      expect(roundsService.computeGambleWeights).toHaveBeenCalledWith(gambleRounds, 0);
      expect(roundsService.labelRounds).toHaveBeenCalledWith(allRounds, 0, weights);
    });
  });

  // ---------------------------------------------------------------------------
  describe('empty rounds', () => {
    it('returns empty result when no rounds found', async () => {
      const result = await service.runMonitor('bdg163094', 0, START, END);
      expect(result.totalRoundsAnalyzed).toBe(0);
      expect(result.levelScores).toEqual([]);
      expect(result.gameId).toBe('bdg163094');
    });
  });

  // ---------------------------------------------------------------------------
  describe('score computation', () => {
    beforeEach(() => {
      const weights: IGambleWeight[] = [{ level: 1, weight: 10 }];
      (roundsService.computeGambleWeights as jest.Mock).mockReturnValue({ levelStats: [], weights });
    });

    it('calls getDistribution and convolveK for each level', async () => {
      (roundsService.labelRounds as jest.Mock).mockReturnValue(
        buildLabeledMap([[1, { totalRounds: 10, totalBetAmount: 100, totalWinAmount: 500 }]]),
      );
      await service.runMonitor('bdg163094', 0, START, END);
      expect(distributionService.getDistribution).toHaveBeenCalledWith('bdg163094', 0, 1);
      // Downsample threshold defaults to the distribution's own size.
      expect(fftService.convolveK).toHaveBeenCalledWith(mockDist, 10, 'bdg163094:0:1', mockDist.prob.length);
    });

    it('observedTotal displayed per-round = (win/bet)*creditsPerBet', async () => {
      (roundsService.labelRounds as jest.Mock).mockReturnValue(
        buildLabeledMap([[1, { totalRounds: 10, totalBetAmount: 100, totalWinAmount: 500 }]]),
      );
      const result = await service.runMonitor('bdg163094', 0, START, END);
      // per-round: (500/100)*10 = 50
      expect(result.levelScores.find((s) => s.level === 1)!.observedTotal).toBeCloseTo(50, 2);
    });

    it('skips levels with zero rounds', async () => {
      (roundsService.labelRounds as jest.Mock).mockReturnValue(
        buildLabeledMap([[1, { totalRounds: 0, totalBetAmount: 0, totalWinAmount: 0 }]]),
      );
      const result = await service.runMonitor('bdg163094', 0, START, END);
      expect(result.levelScores.length).toBe(0);
    });

    it('sums totalRoundsAnalyzed across levels', async () => {
      const weights: IGambleWeight[] = [{ level: 1, weight: 5 }, { level: 2, weight: 3 }];
      (roundsService.computeGambleWeights as jest.Mock).mockReturnValue({ levelStats: [], weights });
      (roundsService.labelRounds as jest.Mock).mockReturnValue(
        buildLabeledMap([
          [1, { totalRounds: 5, totalBetAmount: 50, totalWinAmount: 200 }],
          [2, { totalRounds: 3, totalBetAmount: 30, totalWinAmount: 150 }],
        ]),
      );
      const result = await service.runMonitor('bdg163094', 0, START, END);
      expect(result.totalRoundsAnalyzed).toBe(8);
    });
  });

  // ---------------------------------------------------------------------------
  describe('anomaly detection', () => {
    beforeEach(() => {
      const weights: IGambleWeight[] = [{ level: 1, weight: 10 }];
      (roundsService.computeGambleWeights as jest.Mock).mockReturnValue({ levelStats: [], weights });
    });

    it('marks anomaly LOW when observed is well below distribution (score > 0.95)', async () => {
      const highDist: IDistribution = {
        prob: new Array(100).fill(0).map((_, i) => (i >= 90 ? 1 / 10 : 0)),
        support: new Array(100).fill(0).map((_, i) => i * 0.1),
        resolution: 0.1,
      };
      (fftService.convolveK as jest.Mock).mockResolvedValue(highDist);
      (roundsService.labelRounds as jest.Mock).mockReturnValue(
        buildLabeledMap([[1, { totalRounds: 5, totalBetAmount: 50, totalWinAmount: 0 }]]),
      );
      const result = await service.runMonitor('bdg163094', 0, START, END);
      const lvl = result.levelScores.find((s) => s.level === 1)!;
      expect(lvl.isAnomaly).toBe(true);
    });

    it('marks anomaly HIGH when observed is well above distribution (score < 0.05)', async () => {
      const lowDist: IDistribution = {
        prob: [1, 0, 0, 0, 0],
        support: [0, 0.1, 0.2, 0.3, 0.4],
        resolution: 0.1,
      };
      (fftService.convolveK as jest.Mock).mockResolvedValue(lowDist);
      // observed 1.0 sits beyond the distribution's support (max 0.4) → right
      // tail ≈ 0 → HIGH anomaly. The p-score reads totalNormalizedWin, not the
      // display RTP, so set it explicitly.
      (roundsService.labelRounds as jest.Mock).mockReturnValue(
        buildLabeledMap([[1, { totalRounds: 5, totalBetAmount: 50, totalWinAmount: 5000, totalNormalizedWin: 1.0 }]]),
      );
      const result = await service.runMonitor('bdg163094', 0, START, END);
      const lvl = result.levelScores.find((s) => s.level === 1)!;
      expect(lvl.score).toBeLessThan(0.05);
      expect(lvl.isAnomaly).toBe(true);
    });

    it('does not flag score of ~0.5 as anomaly', async () => {
      const uniformDist: IDistribution = {
        prob: new Array(200).fill(1 / 200),
        support: new Array(200).fill(0).map((_, i) => i * 0.1),
        resolution: 0.1,
      };
      (fftService.convolveK as jest.Mock).mockResolvedValue(uniformDist);
      // Median of a uniform support [0, 19.9] is 10.0 → right tail ≈ 0.5.
      (roundsService.labelRounds as jest.Mock).mockReturnValue(
        buildLabeledMap([[1, { totalRounds: 5, totalBetAmount: 50, totalWinAmount: 10, totalNormalizedWin: 10 }]]),
      );
      const result = await service.runMonitor('bdg163094', 0, START, END);
      const lvl = result.levelScores.find((s) => s.level === 1)!;
      expect(lvl.isAnomaly).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // No silent failures: a level that cannot be scored is recorded with an
  // explicit status + reason, NOT collapsed to a neutral 0.5 that would look
  // like a healthy mid-distribution level.
  describe('scoring failures are surfaced, not silenced', () => {
    beforeEach(() => {
      const weights: IGambleWeight[] = [{ level: 1, weight: 5 }];
      (roundsService.computeGambleWeights as jest.Mock).mockReturnValue({ levelStats: [], weights });
      (roundsService.labelRounds as jest.Mock).mockReturnValue(
        buildLabeledMap([[1, { totalRounds: 5, totalBetAmount: 50, totalWinAmount: 250 }]]),
      );
    });

    it('records status=error (not 0.5) when FftService throws', async () => {
      (fftService.convolveK as jest.Mock).mockRejectedValue(new Error('FFT failed'));
      const lvl = (await service.runMonitor('bdg163094', 0, START, END)).levelScores.find(
        (s) => s.level === 1,
      )!;
      expect(lvl.status).toBe('error');
      expect(lvl.error).toMatch(/FFT failed/);
      expect(lvl.isAnomaly).toBe(false);
      expect(lvl.score).not.toBe(0.5);
    });

    it('records status=no-winvector when DistributionService throws NotFoundException', async () => {
      (distributionService.getDistribution as jest.Mock).mockRejectedValue(
        new NotFoundException('Win vector not found'),
      );
      const lvl = (await service.runMonitor('bdg163094', 0, START, END)).levelScores.find(
        (s) => s.level === 1,
      )!;
      expect(lvl.status).toBe('no-winvector');
      expect(lvl.isAnomaly).toBe(false);
    });

    it('records status=invalid-distribution when the stored vector is unusable', async () => {
      (distributionService.getDistribution as jest.Mock).mockRejectedValue(
        new InvalidDistributionError('bdg163094:0:1', 'total weight is zero'),
      );
      const lvl = (await service.runMonitor('bdg163094', 0, START, END)).levelScores.find(
        (s) => s.level === 1,
      )!;
      expect(lvl.status).toBe('invalid-distribution');
      expect(lvl.error).toMatch(/zero/);
      expect(lvl.isAnomaly).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  describe('result shape', () => {
    it('includes all required fields', async () => {
      const result = await service.runMonitor('bdg163094', 0, START, END);
      expect(result.gameId).toBe('bdg163094');
      expect(result.featureMode).toBe(0);
      expect(result.startTime).toEqual(START);
      expect(result.endTime).toEqual(END);
      expect(result.computedAt).toBeInstanceOf(Date);
    });
  });
});
