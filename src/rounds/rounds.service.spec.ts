import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { RoundsService } from './rounds.service';
import { GameRound } from './schemas/game-round.schema';
import { IGameRound, IGambleWeight } from '../common/interfaces/round.interface';

function makeRound(
  gambleOffered: boolean,
  level: number,
  status: 'COLLECTED' | 'FAILED',
  betAmount = 10,
  winAmount = 50,
  featureMode = 0,
): IGameRound {
  return {
    gameId: 'bdg163094',
    featureMode,
    gambleOffered,
    updatedAt: new Date(),
    data: [
      {
        action: 'finish',
        game: {
          featureMode,
          refBetBase: betAmount,
          refWinAmount: winAmount,
          fsStatus: [{ level, status }],
        },
      },
    ],
  };
}

describe('RoundsService', () => {
  let service: RoundsService;
  let mockModel: any;

  beforeEach(async () => {
    mockModel = {
      find: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([]),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RoundsService,
        { provide: getModelToken(GameRound.name), useValue: mockModel },
      ],
    }).compile();

    service = module.get<RoundsService>(RoundsService);
  });

  // ---------------------------------------------------------------------------
  // getRoundsInWindow
  // ---------------------------------------------------------------------------
  describe('getRoundsInWindow', () => {
    it('should include featureMode and updatedAt in query', async () => {
      const start = new Date('2024-01-01');
      const end = new Date('2024-01-02');
      mockModel.exec.mockResolvedValue([]);

      await service.getRoundsInWindow('bdg163094', 0, start, end);

      expect(mockModel.find).toHaveBeenCalledWith({
        gameId: 'bdg163094',
        featureMode: 0,
        updatedAt: { $gte: start, $lte: end },
      });
    });

    it('should add gambleOffered:true when gambleOfferedOnly=true', async () => {
      const start = new Date('2024-01-01');
      const end = new Date('2024-01-02');
      mockModel.exec.mockResolvedValue([]);

      await service.getRoundsInWindow('bdg163094', 0, start, end, true);

      expect(mockModel.find).toHaveBeenCalledWith({
        gameId: 'bdg163094',
        featureMode: 0,
        gambleOffered: true,
        updatedAt: { $gte: start, $lte: end },
      });
    });

    it('should return empty array when no rounds found', async () => {
      mockModel.exec.mockResolvedValue([]);
      const result = await service.getRoundsInWindow('bdg163094', 0, new Date(), new Date());
      expect(result).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // computeGambleWeights
  // ---------------------------------------------------------------------------
  describe('computeGambleWeights', () => {
    it('should return empty arrays for empty rounds', () => {
      const { levelStats, weights } = service.computeGambleWeights([], 0);
      expect(levelStats).toEqual([]);
      expect(weights).toEqual([]);
    });

    it('should count successful rounds per level', () => {
      const rounds = [
        makeRound(true, 1, 'COLLECTED'),
        makeRound(true, 1, 'COLLECTED'),
        makeRound(true, 2, 'COLLECTED'),
      ];
      const { levelStats } = service.computeGambleWeights(rounds, 0);
      expect(levelStats.find((l) => l.level === 1)!.successfulRounds).toBe(2);
      expect(levelStats.find((l) => l.level === 2)!.successfulRounds).toBe(1);
    });

    it('should count failed gambles against the level the player tried to reach (level+1)', () => {
      // A FAILED gamble at level L is a failed attempt to climb to L+1, so the
      // failure is recorded against L+1 (see computeGambleWeights).
      const rounds = [
        makeRound(true, 1, 'COLLECTED'),
        makeRound(true, 1, 'FAILED'), // failed climb 1→2  → level 2 failure
        makeRound(true, 2, 'FAILED'), // failed climb 2→3  → level 3 failure
      ];
      const { levelStats } = service.computeGambleWeights(rounds, 0);
      expect(levelStats.find((l) => l.level === 1)?.failedGambles ?? 0).toBe(0);
      expect(levelStats.find((l) => l.level === 2)!.failedGambles).toBe(1);
      expect(levelStats.find((l) => l.level === 3)!.failedGambles).toBe(1);
    });

    it('should set initial weights from successfulRounds when no failures', () => {
      const rounds = [
        makeRound(true, 1, 'COLLECTED'),
        makeRound(true, 2, 'COLLECTED'),
        makeRound(true, 2, 'COLLECTED'),
      ];
      const { weights } = service.computeGambleWeights(rounds, 0);
      expect(weights.find((w) => w.level === 1)!.weight).toBe(1);
      expect(weights.find((w) => w.level === 2)!.weight).toBe(2);
    });

    it('should distribute failed rounds proportionally across the target level and above', () => {
      // 2 FAILED climbs from level 1 record 2 failures against level 2; those 2
      // are then spread proportionally over the current weights at level 2 and
      // above (level 2 weight 3, level 3 weight 1 → total 4):
      //   level 2 += (3/4)*2 = 1.5 → 4.5
      //   level 3 += (1/4)*2 = 0.5 → 1.5
      const rounds = [
        makeRound(true, 1, 'COLLECTED'),
        makeRound(true, 1, 'COLLECTED'),
        makeRound(true, 1, 'FAILED'),
        makeRound(true, 1, 'FAILED'),
        makeRound(true, 2, 'COLLECTED'),
        makeRound(true, 2, 'COLLECTED'),
        makeRound(true, 2, 'COLLECTED'),
        makeRound(true, 3, 'COLLECTED'),
      ];
      const { weights } = service.computeGambleWeights(rounds, 0);
      expect(weights.find((w) => w.level === 1)!.weight).toBe(2); // unchanged
      expect(weights.find((w) => w.level === 2)!.weight).toBeCloseTo(4.5, 4);
      expect(weights.find((w) => w.level === 3)!.weight).toBeCloseTo(1.5, 4);
    });

    it('should handle single level with no failed gambles', () => {
      const rounds = [makeRound(true, 1, 'COLLECTED'), makeRound(true, 1, 'COLLECTED')];
      const { levelStats, weights } = service.computeGambleWeights(rounds, 0);
      expect(levelStats.length).toBe(1);
      expect(weights[0].weight).toBe(2);
    });

    it('should ignore rounds with mismatched featureMode', () => {
      const rounds = [makeRound(true, 1, 'COLLECTED', 10, 50, 1)]; // featureMode=1
      const { levelStats } = service.computeGambleWeights(rounds, 0);
      expect(levelStats.length).toBe(0);
    });

    it('should ignore non-finish actions', () => {
      const round: IGameRound = {
        gameId: 'bdg163094',
        featureMode: 0,
        gambleOffered: true,
        updatedAt: new Date(),
        data: [
          {
            action: 'start',
            game: { featureMode: 0, refBetBase: 10, refWinAmount: 0, fsStatus: [{ level: 1, status: 'COLLECTED' }] },
          },
        ],
      };
      const { levelStats } = service.computeGambleWeights([round], 0);
      expect(levelStats.length).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // labelRounds
  // ---------------------------------------------------------------------------
  describe('labelRounds', () => {
    const weights: IGambleWeight[] = [
      { level: 1, weight: 6 },
      { level: 2, weight: 3 },
      { level: 3, weight: 1 },
    ];

    it('Cat A: COLLECTED at level 1 assigned directly to level 1', () => {
      const result = service.labelRounds([makeRound(true, 1, 'COLLECTED', 10, 50)], 0, weights);
      expect(result.get(1)!.totalRounds).toBe(1);
      expect(result.get(1)!.totalBetAmount).toBe(10);
      expect(result.get(1)!.totalWinAmount).toBe(50);
    });

    it('Cat A: COLLECTED at level 2 assigned directly to level 2', () => {
      const result = service.labelRounds([makeRound(true, 2, 'COLLECTED', 10, 100)], 0, weights);
      expect(result.get(2)!.totalRounds).toBe(1);
    });

    it('Cat B: FAILED at level 1 is assigned to a level strictly above 1', () => {
      // With random=0, getWeightedIndex([3,1]) → idx=0 → assignedLevel = levelNums[1+0] = level 2
      const spy = jest.spyOn(Math, 'random').mockReturnValue(0);
      const result = service.labelRounds([makeRound(true, 1, 'FAILED', 10, 0)], 0, weights);
      expect(result.get(1)!.totalRounds).toBe(0); // NOT assigned to level 1
      expect(result.get(2)!.totalRounds).toBe(1); // assigned to level 2
      spy.mockRestore();
    });

    it('Cat B: FAILED at level 1 with random≈1 assigns to level 3 (highest)', () => {
      const spy = jest.spyOn(Math, 'random').mockReturnValue(0.9999);
      const result = service.labelRounds([makeRound(true, 1, 'FAILED', 10, 0)], 0, weights);
      expect(result.get(3)!.totalRounds).toBe(1);
      spy.mockRestore();
    });

    it('Cat B: FAILED at last level (3) is silently ignored', () => {
      const result = service.labelRounds([makeRound(true, 3, 'FAILED', 10, 0)], 0, weights);
      const total = [1, 2, 3].reduce((s, l) => s + result.get(l)!.totalRounds, 0);
      expect(total).toBe(0);
    });

    it('Cat C: no gamble offered assigns to some level using full weights', () => {
      const spy = jest.spyOn(Math, 'random').mockReturnValue(0);
      const round: IGameRound = {
        gameId: 'bdg163094',
        featureMode: 0,
        gambleOffered: false,
        updatedAt: new Date(),
        data: [{ action: 'finish', game: { featureMode: 0, refBetBase: 10, refWinAmount: 20 } }],
      };
      const result = service.labelRounds([round], 0, weights);
      const total = [1, 2, 3].reduce((s, l) => s + result.get(l)!.totalRounds, 0);
      expect(total).toBe(1);
      spy.mockRestore();
    });

    it('should accumulate bet and win amounts correctly for Cat A', () => {
      const rounds = [
        makeRound(true, 1, 'COLLECTED', 10, 50),
        makeRound(true, 1, 'COLLECTED', 20, 100),
      ];
      const result = service.labelRounds(rounds, 0, weights);
      expect(result.get(1)!.totalBetAmount).toBe(30);
      expect(result.get(1)!.totalWinAmount).toBe(150);
      expect(result.get(1)!.totalRounds).toBe(2);
    });

    it('should have an entry for every weight level', () => {
      const result = service.labelRounds([], 0, weights);
      expect(result.has(1)).toBe(true);
      expect(result.has(2)).toBe(true);
      expect(result.has(3)).toBe(true);
    });

    it('should return all zeros for empty rounds', () => {
      const result = service.labelRounds([], 0, weights);
      for (const [, bucket] of result) {
        expect(bucket.totalRounds).toBe(0);
        expect(bucket.totalBetAmount).toBe(0);
        expect(bucket.totalWinAmount).toBe(0);
      }
    });
  });
});
