import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { WV_REDIS_SERVICE } from '../shared/redis-config';
import { ConfigService } from '@nestjs/config';
import { NotFoundException } from '@nestjs/common';
import * as fs from 'fs';
import { DistributionService } from './distribution.service';
import { FftService } from '../fft/fft.service';
import { GamesService } from '../games/games.service';
import { WinVector } from './schemas/win-vector.schema';
import { InvalidDistributionError } from '../common/errors/invalid-distribution.error';

describe('DistributionService', () => {
  let service: DistributionService;
  let mockModel: any;
  let mockCache: any;
  let mockConfig: jest.Mocked<Pick<ConfigService, 'get'>>;
  let mockFft: jest.Mocked<Pick<FftService, 'evictDistribution'>>;

  // maxDistSize=3 so the length-3 test vectors are not padded (assertions hold).
  const mockGames = {
    getConfig: jest.fn().mockReturnValue({
      gameId: 'bdg163094',
      name: 'BDG163094',
      variant: 94,
      featureModes: [0, 1, 2, 3, 4, 5],
      creditsPerBet: 10,
      allowedGambleModes: [0, 1, 3, 4, 5],
      gambleLevels: [1, 2, 3],
      maxDistSize: 3,
    }),
    getMaxDistSize: jest.fn().mockReturnValue(3),
  };

  const mockWinVectorDoc = {
    gameId: 'bdg163094',
    featureMode: 0,
    gambleLevel: 1,
    prob: [100, 0, 0, 0, 0, 50, 0, 25, 25, 0, 50],
    resolution: 0.1,
  };

  beforeEach(async () => {
    mockModel = {
      findOne: jest.fn().mockReturnThis(),
      create: jest.fn().mockResolvedValue({}),
      findOneAndUpdate: jest.fn().mockResolvedValue({}),
      // seed-if-missing existence check in the folder loader — falsy = proceed.
      exists: jest.fn().mockResolvedValue(null),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn(),
    };

    mockModel.findOne.mockImplementation(() => ({
      lean: jest.fn().mockReturnValue(null),
    }));

    mockCache = {
      getJSON: jest.fn().mockResolvedValue(null),
      setJSON: jest.fn().mockResolvedValue(undefined),
      del: jest.fn().mockResolvedValue(undefined),
    };

    mockConfig = { get: jest.fn().mockReturnValue('') };
    mockFft = { evictDistribution: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DistributionService,
        { provide: getModelToken(WinVector.name), useValue: mockModel },
        { provide: WV_REDIS_SERVICE, useValue: mockCache },
        { provide: ConfigService, useValue: mockConfig },
        { provide: FftService, useValue: mockFft },
        { provide: GamesService, useValue: mockGames },
      ],
    }).compile();

    service = module.get<DistributionService>(DistributionService);
  });

  afterEach(() => jest.restoreAllMocks());

  // ---------------------------------------------------------------------------
  describe('getDistribution', () => {
    it('should return cached value if present', async () => {
      const cachedDist = { prob: [0.5, 0.5], support: [0, 0.1], resolution: 0.1 };
      mockCache.getJSON.mockResolvedValue(cachedDist);

      const result = await service.getDistribution('bdg163094', 0, 1);

      expect(result).toBe(cachedDist);
      expect(mockModel.findOne).not.toHaveBeenCalled();
    });

    it('should query model if cache miss and cache the result', async () => {
      mockCache.getJSON.mockResolvedValue(null);
      mockModel.findOne.mockReturnValue({ lean: jest.fn().mockReturnValue(mockWinVectorDoc) });

      const result = await service.getDistribution('bdg163094', 0, 1);

      expect(mockModel.findOne).toHaveBeenCalledWith({ gameId: 'bdg163094', featureMode: 0, gambleLevel: 1 });
      expect(mockCache.setJSON).toHaveBeenCalledWith(
        'dist:bdg163094:0:1',
        expect.objectContaining({ resolution: 0.1 }),
        expect.any(Object),
      );
      expect(result.prob).toBeDefined();
      expect(result.support).toBeDefined();
    });

    it('should normalize probabilities so they sum to 1', async () => {
      mockCache.getJSON.mockResolvedValue(null);
      mockModel.findOne.mockReturnValue({
        lean: jest.fn().mockReturnValue({ ...mockWinVectorDoc, prob: [2, 2, 6], resolution: 0.1 }),
      });

      const result = await service.getDistribution('bdg163094', 0, 1);
      expect(result.prob.reduce((a, b) => a + b, 0)).toBeCloseTo(1.0, 6);
    });

    it('should build correct support array (i * resolution)', async () => {
      mockCache.getJSON.mockResolvedValue(null);
      mockModel.findOne.mockReturnValue({
        lean: jest.fn().mockReturnValue({ ...mockWinVectorDoc, prob: [1, 1, 1], resolution: 0.1 }),
      });

      const result = await service.getDistribution('bdg163094', 0, 1);
      expect(result.support[0]).toBeCloseTo(0, 6);
      expect(result.support[1]).toBeCloseTo(0.1, 6);
      expect(result.support[2]).toBeCloseTo(0.2, 6);
    });

    it('should throw NotFoundException if no document found', async () => {
      mockCache.getJSON.mockResolvedValue(null);
      mockModel.findOne.mockReturnValue({ lean: jest.fn().mockReturnValue(null) });

      await expect(service.getDistribution('bdg163094', 0, 99)).rejects.toThrow(NotFoundException);
    });

    it('should use cache key format dist:gameId:featureMode:gambleLevel', async () => {
      mockCache.getJSON.mockResolvedValue(null);
      mockModel.findOne.mockReturnValue({ lean: jest.fn().mockReturnValue(mockWinVectorDoc) });

      await service.getDistribution('bdg163094', 2, 3);
      expect(mockCache.getJSON).toHaveBeenCalledWith('dist:bdg163094:2:3');
    });

    it('throws InvalidDistributionError (not a silent score) for an unusable stored vector', async () => {
      mockCache.getJSON.mockResolvedValue(null);
      mockModel.findOne.mockReturnValue({
        lean: jest.fn().mockReturnValue({ ...mockWinVectorDoc, prob: [0, 0, 0] }),
      });
      await expect(service.getDistribution('bdg163094', 0, 1)).rejects.toBeInstanceOf(
        InvalidDistributionError,
      );
    });
  });

  // ---------------------------------------------------------------------------
  describe('validity (on-demand)', () => {
    it('validateStored reports a valid vector with stats', async () => {
      mockModel.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          gameId: 'bdg163094',
          featureMode: 0,
          gambleLevel: 1,
          prob: [1, 2, 3],
          resolution: 0.1,
        }),
      });
      const r = await service.validateStored('bdg163094', 0, 1);
      expect(r.valid).toBe(true);
      expect(r.problems).toEqual([]);
      expect(r.stats.sum).toBe(6);
      expect(r.stats.length).toBe(3);
    });

    it('validateAllStored returns a verdict + stats per stored vector', async () => {
      mockModel.find = jest.fn().mockReturnValue({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            { gameId: 'g', featureMode: 0, gambleLevel: 1, prob: [5, 0, 5], resolution: 0.1 },
            { gameId: 'g', featureMode: 0, gambleLevel: 2, prob: [0, 0, 0], resolution: 0.1 },
          ]),
        }),
      });
      const res = await service.validateAllStored();
      expect(res[0].valid).toBe(true);
      expect(res[0].stats.sum).toBe(10);
      expect(res[1].valid).toBe(false);
      expect(res[1].problems.join()).toMatch(/zero/);
    });
  });

  // ---------------------------------------------------------------------------
  describe('upsertWinVector', () => {
    it('should call findOneAndUpdate with upsert option', async () => {
      await service.upsertWinVector('bdg163094', 0, 1, [100, 50, 25], 0.1);

      expect(mockModel.findOneAndUpdate).toHaveBeenCalledWith(
        { gameId: 'bdg163094', featureMode: 0, gambleLevel: 1 },
        { prob: [100, 50, 25], resolution: 0.1 },
        { upsert: true, new: true },
      );
    });

    it('should invalidate cache after upsert', async () => {
      await service.upsertWinVector('bdg163094', 0, 1, [100, 50, 25]);
      expect(mockCache.del).toHaveBeenCalledWith('dist:bdg163094:0:1');
    });

    it('should evict FFT power cache after upsert', async () => {
      await service.upsertWinVector('bdg163094', 0, 1, [100, 50, 25]);
      expect(mockFft.evictDistribution).toHaveBeenCalledWith('bdg163094:0:1');
    });

    it('should NOT evict cache when win vector data is unchanged', async () => {
      // Simulate the DB already containing the exact same data
      mockModel.findOne.mockReturnValue({
        lean: jest.fn().mockReturnValue({ prob: [100, 50, 25], resolution: 0.1 }),
      });
      await service.upsertWinVector('bdg163094', 0, 1, [100, 50, 25], 0.1);
      expect(mockCache.del).not.toHaveBeenCalled();
      expect(mockFft.evictDistribution).not.toHaveBeenCalled();
    });

    it('should evict cache when prob length changes', async () => {
      mockModel.findOne.mockReturnValue({
        lean: jest.fn().mockReturnValue({ prob: [100, 50], resolution: 0.1 }),
      });
      await service.upsertWinVector('bdg163094', 0, 1, [100, 50, 25], 0.1);
      expect(mockFft.evictDistribution).toHaveBeenCalledWith('bdg163094:0:1');
    });

    it('should evict cache when resolution changes', async () => {
      mockModel.findOne.mockReturnValue({
        lean: jest.fn().mockReturnValue({ prob: [100, 50, 25], resolution: 0.1 }),
      });
      await service.upsertWinVector('bdg163094', 0, 1, [100, 50, 25], 0.2);
      expect(mockFft.evictDistribution).toHaveBeenCalledWith('bdg163094:0:1');
    });

    it('should use default resolution 0.1 if not provided', async () => {
      await service.upsertWinVector('bdg163094', 0, 2, [50, 50]);
      expect(mockModel.findOneAndUpdate).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({ resolution: 0.1 }),
        expect.any(Object),
      );
    });
  });

  // ---------------------------------------------------------------------------
  describe('onModuleInit / file-based loading', () => {
    it('does nothing when WIN_VECTOR_DIR is not configured', async () => {
      mockConfig.get.mockReturnValue('');
      await service.onModuleInit();
      expect(mockModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('does nothing and warns when directory does not exist', async () => {
      mockConfig.get.mockReturnValue('/nonexistent/path');
      jest.spyOn(fs, 'readdirSync').mockImplementation(() => { throw new Error('ENOENT'); });

      await service.onModuleInit();

      expect(mockModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('upserts each JSON file found in the directory', async () => {
      mockConfig.get.mockReturnValue('./data/win-vectors');
      jest.spyOn(fs, 'readdirSync').mockReturnValue(['bdg163094_fm0_lvl1.json', 'other.txt'] as any);
      jest.spyOn(fs, 'readFileSync').mockReturnValue(
        JSON.stringify({ gameId: 'bdg163094', featureMode: 0, gambleLevel: 1, prob: [100, 50, 25], resolution: 0.1 }),
      );

      await service.onModuleInit();

      // Only the .json file should be processed (other.txt skipped)
      expect(mockModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
      expect(mockModel.findOneAndUpdate).toHaveBeenCalledWith(
        { gameId: 'bdg163094', featureMode: 0, gambleLevel: 1 },
        { prob: [100, 50, 25], resolution: 0.1 },
        { upsert: true, new: true },
      );
    });

    it('skips a file and continues if it contains invalid JSON', async () => {
      mockConfig.get.mockReturnValue('./data/win-vectors');
      jest.spyOn(fs, 'readdirSync').mockReturnValue(['bad.json', 'good.json'] as any);
      jest.spyOn(fs, 'readFileSync')
        .mockReturnValueOnce('{ invalid json }')
        .mockReturnValueOnce(
          JSON.stringify({ gameId: 'bdg163094', featureMode: 1, gambleLevel: 2, prob: [10, 5], resolution: 0.1 }),
        );

      await service.onModuleInit();

      // Only good.json upserted
      expect(mockModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
    });

    it('defaults resolution to 0.1 when omitted from file', async () => {
      mockConfig.get.mockReturnValue('./data/win-vectors');
      jest.spyOn(fs, 'readdirSync').mockReturnValue(['vec.json'] as any);
      jest.spyOn(fs, 'readFileSync').mockReturnValue(
        JSON.stringify({ gameId: 'bdg163094', featureMode: 0, gambleLevel: 1, prob: [1, 2, 3] }),
      );

      await service.onModuleInit();

      expect(mockModel.findOneAndUpdate).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({ resolution: 0.1 }),
        expect.any(Object),
      );
    });
  });
});
