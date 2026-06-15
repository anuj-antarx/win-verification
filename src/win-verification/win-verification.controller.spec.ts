import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WinVerificationController } from './win-verification.controller';
import { WinVerificationService } from './win-verification.service';
import { ProducerService } from '../producer/producer.service';
import { RunStateService } from '../run-state/run-state.service';
import { CronControlService } from './cron-control.service';
import { MonitorResult } from './dto/monitor-result.dto';

const mockMonitorResult: MonitorResult = {
  gameId: 'bdg163094',
  featureMode: 0,
  startTime: new Date('2024-01-01T00:00:00Z'),
  endTime: new Date('2024-01-01T01:00:00Z'),
  totalRoundsAnalyzed: 100,
  levelScores: [
    {
      level: 1,
      totalRounds: 100,
      observedTotal: 5.1234,
      status: 'scored',
      score: 0.52,
      isAnomaly: false,
    },
  ],
  computedAt: new Date(),
};

describe('WinVerificationController', () => {
  let controller: WinVerificationController;
  let monitorService: jest.Mocked<WinVerificationService>;
  let configService: jest.Mocked<ConfigService>;
  let producerService: jest.Mocked<ProducerService>;
  let runState: jest.Mocked<RunStateService>;
  let cronControl: jest.Mocked<CronControlService>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [WinVerificationController],
      providers: [
        {
          provide: WinVerificationService,
          useValue: {
            runMonitor: jest.fn().mockResolvedValue(mockMonitorResult),
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn().mockImplementation((key: string, defaultVal?: any) => {
              if (key === 'monitor.windowMinutes') return 15;
              return defaultVal;
            }),
          },
        },
        {
          provide: ProducerService,
          useValue: {
            enqueueRun: jest
              .fn()
              .mockResolvedValue({ runId: 'run-m-123', jobCount: 9 }),
          },
        },
        {
          provide: RunStateService,
          useValue: {
            createOnDemandRun: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: CronControlService,
          useValue: {
            pause: jest.fn().mockResolvedValue('2026-06-02T00:00:00.000Z'),
            resume: jest.fn().mockResolvedValue('2026-06-02T00:00:00.000Z'),
            status: jest.fn().mockResolvedValue({
              paused: false,
              queueDepth: { waiting: 0, active: 0, delayed: 0, failed: 0 },
            }),
          },
        },
      ],
    }).compile();

    controller = module.get<WinVerificationController>(WinVerificationController);
    monitorService = module.get(WinVerificationService);
    configService = module.get(ConfigService);
    producerService = module.get(ProducerService);
    runState = module.get(RunStateService);
    cronControl = module.get(CronControlService);
  });

  describe('POST /win-verification/run', () => {
    const body = {
      gameId: 'bdg163094',
      featureMode: 0,
      startTime: '2026-02-01T00:00:00.000Z',
      endTime: '2026-02-01T01:00:00.000Z',
    };

    it('scores the window and logs an on-demand run', async () => {
      const result = await controller.runAndLog(body as any);

      expect(monitorService.runMonitor).toHaveBeenCalledWith('bdg163094', 0, expect.any(Date), expect.any(Date));
      expect(runState.createOnDemandRun).toHaveBeenCalledTimes(1);
      expect(runState.createOnDemandRun.mock.calls[0][0]).toMatchObject({
        gameId: 'bdg163094',
        featureMode: 0,
        triggeredBy: 'http',
      });
      expect(result).toBe(mockMonitorResult);
    });

    it('rejects when startTime is not before endTime', async () => {
      await expect(
        controller.runAndLog({ ...body, startTime: body.endTime, endTime: body.startTime } as any),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(monitorService.runMonitor).not.toHaveBeenCalled();
    });

    it('still returns the score when logging fails (best-effort audit)', async () => {
      runState.createOnDemandRun.mockRejectedValueOnce(new Error('mongo down'));
      const result = await controller.runAndLog(body as any);
      expect(result).toBe(mockMonitorResult);
    });
  });

  describe('GET /win-verification', () => {
    it('should call monitorService.runMonitor with correct params', async () => {
      const query = { gameId: 'bdg163094', featureMode: 0 };
      const result = await controller.monitor(query as any);

      expect(monitorService.runMonitor).toHaveBeenCalledWith(
        'bdg163094',
        0,
        expect.any(Date),
        expect.any(Date),
      );
      expect(result).toBe(mockMonitorResult);
    });

    it('should use default time window when no startTime/endTime provided', async () => {
      const beforeCall = Date.now();
      await controller.monitor({ gameId: 'bdg163094', featureMode: 0 } as any);
      const afterCall = Date.now();

      const [, , startTime, endTime] = (monitorService.runMonitor as jest.Mock).mock.calls[0];
      expect(endTime.getTime()).toBeGreaterThanOrEqual(beforeCall);
      expect(endTime.getTime()).toBeLessThanOrEqual(afterCall);
      expect(endTime.getTime() - startTime.getTime()).toBeCloseTo(15 * 60 * 1000, -3);
    });

    it('should use provided startTime and endTime when given', async () => {
      const query = {
        gameId: 'bdg163094',
        featureMode: 0,
        startTime: '2024-01-01T00:00:00Z',
        endTime: '2024-01-01T01:00:00Z',
      };
      await controller.monitor(query as any);

      const [, , startTime, endTime] = (monitorService.runMonitor as jest.Mock).mock.calls[0];
      expect(startTime).toEqual(new Date('2024-01-01T00:00:00Z'));
      expect(endTime).toEqual(new Date('2024-01-01T01:00:00Z'));
    });

    it('should throw BadRequestException when startTime >= endTime', async () => {
      const query = {
        gameId: 'bdg163094',
        featureMode: 0,
        startTime: '2024-01-01T02:00:00Z',
        endTime: '2024-01-01T01:00:00Z',
      };
      await expect(controller.monitor(query as any)).rejects.toThrow(BadRequestException);
      await expect(controller.monitor(query as any)).rejects.toThrow(
        'startTime must be before endTime',
      );
    });

    it('should throw BadRequestException when startTime == endTime', async () => {
      const query = {
        gameId: 'bdg163094',
        featureMode: 0,
        startTime: '2024-01-01T01:00:00Z',
        endTime: '2024-01-01T01:00:00Z',
      };
      await expect(controller.monitor(query as any)).rejects.toThrow(BadRequestException);
    });

    it('should pass featureMode as number to runMonitor', async () => {
      await controller.monitor({ gameId: 'bdg163094', featureMode: 3 } as any);

      const [, featureMode] = (monitorService.runMonitor as jest.Mock).mock.calls[0];
      expect(featureMode).toBe(3);
    });

    it('should return the result from monitorService as-is', async () => {
      const result = await controller.monitor({ gameId: 'bdg163094', featureMode: 0 } as any);
      expect(result).toStrictEqual(mockMonitorResult);
    });
  });

  describe('POST /win-verification/trigger', () => {
    it('enqueues a manual/http run and returns runId + jobCount', async () => {
      const res = await controller.trigger();
      expect(producerService.enqueueRun).toHaveBeenCalledWith({
        triggerType: 'manual',
        enqueuedBy: 'http',
        windowMinutes: 15,
      });
      expect(res.runId).toBe('run-m-123');
      expect(res.jobCount).toBe(9);
      expect(typeof res.enqueuedAt).toBe('string');
    });
  });

  describe('cron control endpoints', () => {
    it('pause sets paused:true with a timestamp', async () => {
      const res = await controller.pauseCron();
      expect(cronControl.pause).toHaveBeenCalled();
      expect(res).toEqual({ paused: true, at: '2026-06-02T00:00:00.000Z' });
    });

    it('resume sets paused:false with a timestamp', async () => {
      const res = await controller.resumeCron();
      expect(cronControl.resume).toHaveBeenCalled();
      expect(res).toEqual({ paused: false, at: '2026-06-02T00:00:00.000Z' });
    });

    it('status returns pause state and queue depth', async () => {
      const res = await controller.cronStatus();
      expect(cronControl.status).toHaveBeenCalled();
      expect(res.paused).toBe(false);
      expect(res.queueDepth).toEqual({ waiting: 0, active: 0, delayed: 0, failed: 0 });
    });
  });
});
