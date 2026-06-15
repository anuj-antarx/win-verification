import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { DistributionController } from './distribution.controller';
import { DistributionService } from './distribution.service';
import { FftService } from '../fft/fft.service';
import { IDistribution } from '../common/interfaces/distribution.interface';

const mockDist: IDistribution = {
  prob: [0.5, 0.3, 0.2],
  support: [0, 0.1, 0.2],
  resolution: 0.1,
};

const mockCacheStats = { 'bdg163094:0:1': [1, 2, 4, 8] };

describe('DistributionController', () => {
  let controller: DistributionController;
  let service: jest.Mocked<DistributionService>;
  let fftService: jest.Mocked<FftService>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [DistributionController],
      providers: [
        {
          provide: DistributionService,
          useValue: {
            upsertWinVector: jest.fn().mockResolvedValue(undefined),
            getDistribution: jest.fn().mockResolvedValue(mockDist),
          },
        },
        {
          provide: FftService,
          useValue: {
            getPowerCacheStats: jest.fn().mockResolvedValue(mockCacheStats),
            evictDistribution: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    controller = module.get<DistributionController>(DistributionController);
    service = module.get(DistributionService);
    fftService = module.get(FftService);
  });

  // ---------------------------------------------------------------------------
  describe('POST /win-vectors (upsert)', () => {
    it('calls upsertWinVector with correct args', async () => {
      await controller.upsert({ gameId: 'bdg163094', featureMode: 0, gambleLevel: 1, prob: [100, 50], resolution: 0.1 });

      expect(service.upsertWinVector).toHaveBeenCalledWith('bdg163094', 0, 1, [100, 50], 0.1);
    });

    it('returns void (204 No Content)', async () => {
      const result = await controller.upsert({ gameId: 'bdg163094', featureMode: 0, gambleLevel: 1, prob: [1] });
      expect(result).toBeUndefined();
    });

    it('passes undefined resolution when omitted (service uses default)', async () => {
      await controller.upsert({ gameId: 'bdg163094', featureMode: 0, gambleLevel: 2, prob: [1, 2, 3] });
      expect(service.upsertWinVector).toHaveBeenCalledWith('bdg163094', 0, 2, [1, 2, 3], undefined);
    });
  });

  // ---------------------------------------------------------------------------
  describe('GET /win-vectors/:gameId/:featureMode/:level', () => {
    it('returns the distribution from service', async () => {
      const result = await controller.getDistribution('bdg163094', 0, 1);
      expect(result).toBe(mockDist);
      expect(service.getDistribution).toHaveBeenCalledWith('bdg163094', 0, 1);
    });

    it('propagates NotFoundException from service', async () => {
      (service.getDistribution as jest.Mock).mockRejectedValue(new NotFoundException());
      await expect(controller.getDistribution('bdg163094', 0, 99)).rejects.toThrow(NotFoundException);
    });
  });

  // ---------------------------------------------------------------------------
  describe('GET /win-vectors/cache-stats', () => {
    it('returns power cache stats from FftService', async () => {
      const result = await controller.getPowerCacheStats();
      expect(result).toBe(mockCacheStats);
      expect(fftService.getPowerCacheStats).toHaveBeenCalled();
    });
  });

  describe('DELETE /win-vectors/cache/:gameId/:featureMode/:level', () => {
    it('evicts the cache for the assembled distKey', async () => {
      await controller.evictCache('bdg163094', 0, 1);
      expect(fftService.evictDistribution).toHaveBeenCalledWith('bdg163094:0:1');
    });
  });
});
