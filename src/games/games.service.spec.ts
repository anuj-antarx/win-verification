import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { NotFoundException } from '@nestjs/common';
import { GamesService } from './games.service';
import { GameConfig } from './schemas/game-config.schema';

// The DB-backed GamesService loads its cache from Mongo on init; mock the model
// so these (synchronous-accessor) tests run without a database.
const CONFIG: GameConfig = {
  gameId: 'bdg163094',
  name: 'BDG163094',
  variant: 94,
  featureModes: [0, 1, 2, 3, 4, 5],
  creditsPerBet: 10,
  allowedGambleModes: [0, 1, 3, 4, 5],
  gambleLevels: [1, 2, 3],
  maxDistSize: 50001,
};

describe('GamesService', () => {
  let service: GamesService;

  beforeEach(async () => {
    const model = {
      find: jest.fn().mockReturnValue({
        lean: () => ({ exec: () => Promise.resolve([CONFIG]) }),
      }),
      estimatedDocumentCount: jest.fn().mockResolvedValue(1),
      updateOne: jest.fn().mockResolvedValue({}),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GamesService,
        { provide: getModelToken(GameConfig.name), useValue: model },
      ],
    }).compile();

    service = module.get<GamesService>(GamesService);
    await service.onModuleInit(); // seed (no-op) + load cache from the mock
  });

  describe('getConfig', () => {
    it('should return config for bdg163094 with correct creditsPerBet', () => {
      const config = service.getConfig('bdg163094');
      expect(config.gameId).toBe('bdg163094');
      expect(config.creditsPerBet).toBe(10);
      expect(config.variant).toBe(94);
      expect(config.featureModes).toEqual([0, 1, 2, 3, 4, 5]);
      expect(config.allowedGambleModes).toEqual([0, 1, 3, 4, 5]);
      expect(config.gambleLevels).toEqual([1, 2, 3]);
      expect(config.maxDistSize).toBe(50001);
    });

    it('should throw NotFoundException for unknown gameId', () => {
      expect(() => service.getConfig('unknown')).toThrow(NotFoundException);
    });

    it('should throw NotFoundException with descriptive message', () => {
      expect(() => service.getConfig('xyz999')).toThrow(
        'Game config not found for gameId=xyz999',
      );
    });
  });

  describe('getAllGameIds', () => {
    it('should return array containing bdg163094', () => {
      const ids = service.getAllGameIds();
      expect(ids).toContain('bdg163094');
      expect(ids.length).toBeGreaterThan(0);
    });

    it('should return an array with at least one element', () => {
      expect(service.getAllGameIds().length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('isValidFeatureMode', () => {
    it('should return true for featureMode=0 in bdg163094', () => {
      expect(service.isValidFeatureMode('bdg163094', 0)).toBe(true);
    });

    it('should return true for featureMode=5 in bdg163094', () => {
      expect(service.isValidFeatureMode('bdg163094', 5)).toBe(true);
    });

    it('should return false for featureMode=6 in bdg163094', () => {
      expect(service.isValidFeatureMode('bdg163094', 6)).toBe(false);
    });

    it('should return false for unknown gameId', () => {
      expect(service.isValidFeatureMode('unknown', 0)).toBe(false);
    });
  });

  describe('isGambleAllowed', () => {
    it('should return true for featureMode=1 in bdg163094', () => {
      expect(service.isGambleAllowed('bdg163094', 1)).toBe(true);
    });

    it('should return false for featureMode=2 in bdg163094 (not in allowedGambleModes)', () => {
      expect(service.isGambleAllowed('bdg163094', 2)).toBe(false);
    });

    it('should return true for featureMode=0', () => {
      expect(service.isGambleAllowed('bdg163094', 0)).toBe(true);
    });

    it('should return false for unknown gameId', () => {
      expect(service.isGambleAllowed('unknown', 0)).toBe(false);
    });
  });

  describe('getMaxDistSize', () => {
    it('returns the configured maxDistSize', () => {
      expect(service.getMaxDistSize('bdg163094')).toBe(50001);
    });
  });
});
