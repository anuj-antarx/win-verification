import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe, NotFoundException } from '@nestjs/common';
import * as request from 'supertest';
import { getModelToken } from '@nestjs/mongoose';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { ConfigService } from '@nestjs/config';
import { WinVerificationController } from '../src/win-verification/win-verification.controller';
import { WinVerificationService } from '../src/win-verification/win-verification.service';
import { MonitorResult } from '../src/win-verification/dto/monitor-result.dto';

/**
 * E2E tests for the Win Verification HTTP endpoints.
 *
 * We bootstrap a minimal NestJS app containing only the controller + mocked service,
 * so we avoid any real MongoDB connections or native addon requirements.
 */
describe('WinVerification E2E', () => {
  let app: INestApplication;
  let monitorService: jest.Mocked<WinVerificationService>;

  const validMonitorResult: MonitorResult = {
    gameId: 'bdg163094',
    featureMode: 0,
    startTime: new Date('2024-01-01T00:00:00Z'),
    endTime: new Date('2024-01-01T00:15:00Z'),
    totalRoundsAnalyzed: 42,
    levelScores: [
      {
        level: 1,
        totalRounds: 42,
        observedTotal: 4.9999,
        score: 0.521000,
        isAnomaly: false,
      },
    ],
    computedAt: new Date(),
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      controllers: [WinVerificationController],
      providers: [
        {
          provide: WinVerificationService,
          useValue: {
            runMonitor: jest.fn(),
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string, defaultVal?: any) => {
              if (key === 'monitor.windowMinutes') return 15;
              return defaultVal;
            },
          },
        },
      ],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }),
    );
    await app.init();

    monitorService = moduleFixture.get(WinVerificationService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    (monitorService.runMonitor as jest.Mock).mockResolvedValue(validMonitorResult);
  });

  describe('GET /win-verification', () => {
    it('should return 200 with MonitorResult shape for valid params', async () => {
      const response = await request(app.getHttpServer())
        .get('/win-verification')
        .query({ gameId: 'bdg163094', featureMode: '0' })
        .expect(200);

      expect(response.body).toMatchObject({
        gameId: 'bdg163094',
        featureMode: 0,
        totalRoundsAnalyzed: 42,
        levelScores: expect.any(Array),
        computedAt: expect.any(String),
      });
    });

    it('should return 200 with levelScores array', async () => {
      const response = await request(app.getHttpServer())
        .get('/win-verification')
        .query({ gameId: 'bdg163094', featureMode: '0' })
        .expect(200);

      expect(Array.isArray(response.body.levelScores)).toBe(true);
      if (response.body.levelScores.length > 0) {
        const levelScore = response.body.levelScores[0];
        expect(levelScore).toHaveProperty('level');
        expect(levelScore).toHaveProperty('totalRounds');
        expect(levelScore).toHaveProperty('score');
        expect(levelScore).toHaveProperty('isAnomaly');
      }
    });

    it('should return 400 when gameId is missing', async () => {
      await request(app.getHttpServer())
        .get('/win-verification')
        .query({ featureMode: '0' })
        .expect(400);
    });

    it('should return 400 when featureMode is missing', async () => {
      await request(app.getHttpServer())
        .get('/win-verification')
        .query({ gameId: 'bdg163094' })
        .expect(400);
    });

    it('should return 400 when featureMode is out of range (>5)', async () => {
      await request(app.getHttpServer())
        .get('/win-verification')
        .query({ gameId: 'bdg163094', featureMode: '6' })
        .expect(400);
    });

    it('should return 400 when featureMode is negative', async () => {
      await request(app.getHttpServer())
        .get('/win-verification')
        .query({ gameId: 'bdg163094', featureMode: '-1' })
        .expect(400);
    });

    it('should return 400 when startTime >= endTime', async () => {
      await request(app.getHttpServer())
        .get('/win-verification')
        .query({
          gameId: 'bdg163094',
          featureMode: '0',
          startTime: '2024-01-01T02:00:00Z',
          endTime: '2024-01-01T01:00:00Z',
        })
        .expect(400);
    });

    it('should return 400 with no parameters at all', async () => {
      await request(app.getHttpServer()).get('/win-verification').expect(400);
    });

    it('should call runMonitor with parsed dates when startTime and endTime provided', async () => {
      await request(app.getHttpServer())
        .get('/win-verification')
        .query({
          gameId: 'bdg163094',
          featureMode: '0',
          startTime: '2024-01-01T00:00:00Z',
          endTime: '2024-01-01T01:00:00Z',
        })
        .expect(200);

      expect(monitorService.runMonitor).toHaveBeenCalledWith(
        'bdg163094',
        0,
        new Date('2024-01-01T00:00:00Z'),
        new Date('2024-01-01T01:00:00Z'),
      );
    });

    it('should propagate 404 from service when game is unknown', async () => {
      (monitorService.runMonitor as jest.Mock).mockRejectedValue(
        new NotFoundException('Game config not found for gameId=unknown'),
      );

      await request(app.getHttpServer())
        .get('/win-verification')
        .query({ gameId: 'unknown', featureMode: '0' })
        .expect(404);
    });

    it('should accept featureMode=5 (max valid value)', async () => {
      await request(app.getHttpServer())
        .get('/win-verification')
        .query({ gameId: 'bdg163094', featureMode: '5' })
        .expect(200);
    });

    it('should use default 15-minute window when no times provided', async () => {
      const beforeCall = Date.now();

      await request(app.getHttpServer())
        .get('/win-verification')
        .query({ gameId: 'bdg163094', featureMode: '0' })
        .expect(200);

      const afterCall = Date.now();
      const [, , startTime, endTime] = (monitorService.runMonitor as jest.Mock).mock.calls[0];

      expect(endTime.getTime()).toBeGreaterThanOrEqual(beforeCall);
      expect(endTime.getTime()).toBeLessThanOrEqual(afterCall);

      const diffMs = endTime.getTime() - startTime.getTime();
      // Should be 15 minutes ± 1 second tolerance
      expect(diffMs).toBeGreaterThanOrEqual(14 * 60 * 1000);
      expect(diffMs).toBeLessThanOrEqual(16 * 60 * 1000);
    });
  });
});
