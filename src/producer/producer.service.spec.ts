import { Test, TestingModule } from '@nestjs/testing';
import { ProducerService } from './producer.service';
import { WV_QUEUE } from '../shared/bullmq.constants';
import { GamesService } from '../games/games.service';
import { RunStateService } from '../run-state/run-state.service';

/**
 * Focus: the runId derivation that gives SCHEDULED runs cross-run idempotency
 * (one run per window slot) while keeping MANUAL runs unique. Two scheduled
 * fires for the same window — e.g. the in-process @Cron and the k8s CronJob —
 * must collapse to one runId so the window is not double-scored.
 */
describe('ProducerService — runId dedup', () => {
  let service: ProducerService;
  let queue: { addBulk: jest.Mock };

  const WINDOW = 15; // minutes
  const WINDOW_MS = WINDOW * 60 * 1000;

  beforeEach(async () => {
    queue = { addBulk: jest.fn().mockResolvedValue(undefined) };

    const games = {
      getAllGameIds: () => ['gameA'],
      getConfig: () => ({ featureModes: [0] }),
      isGambleAllowed: () => true,
    };
    const runState = {
      createBatchEnqueuing: jest.fn().mockResolvedValue(undefined),
      markBatchEnqueued: jest.fn().mockResolvedValue(undefined),
      markBatchFailed: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProducerService,
        { provide: WV_QUEUE, useValue: queue },
        { provide: GamesService, useValue: games },
        { provide: RunStateService, useValue: runState },
      ],
    }).compile();

    service = module.get(ProducerService);
  });

  afterEach(() => jest.restoreAllMocks());

  const enqueue = (trigger: 'scheduled' | 'manual') =>
    service.enqueueRun({
      triggerType: trigger,
      enqueuedBy: trigger === 'scheduled' ? 'cron' : 'http',
      windowMinutes: WINDOW,
    });

  it('two scheduled runs in the SAME window slot share one runId', async () => {
    const base = 1_700_000_000_000; // arbitrary epoch ms
    const slotStart = Math.floor(base / WINDOW_MS) * WINDOW_MS;

    jest.spyOn(Date, 'now').mockReturnValue(slotStart + 1000);
    const a = await enqueue('scheduled');
    jest.spyOn(Date, 'now').mockReturnValue(slotStart + WINDOW_MS - 1); // still same slot
    const b = await enqueue('scheduled');

    expect(a.runId).toBe(b.runId);
    // Same runId ⇒ identical deterministic jobIds ⇒ BullMQ dedupes the re-add.
    const jobIdsA = queue.addBulk.mock.calls[0][0].map((j: any) => j.opts.jobId);
    const jobIdsB = queue.addBulk.mock.calls[1][0].map((j: any) => j.opts.jobId);
    expect(jobIdsB).toEqual(jobIdsA);
  });

  it('scheduled runs in DIFFERENT slots get different runIds', async () => {
    const slot = Math.floor(1_700_000_000_000 / WINDOW_MS) * WINDOW_MS;
    jest.spyOn(Date, 'now').mockReturnValue(slot + 1000);
    const a = await enqueue('scheduled');
    jest.spyOn(Date, 'now').mockReturnValue(slot + WINDOW_MS + 1000); // next slot
    const b = await enqueue('scheduled');

    expect(a.runId).not.toBe(b.runId);
  });

  it('manual runs in the same slot stay UNIQUE (operator can force re-run)', async () => {
    const slot = Math.floor(1_700_000_000_000 / WINDOW_MS) * WINDOW_MS;
    jest.spyOn(Date, 'now').mockReturnValue(slot + 1000);
    const a = await enqueue('manual');
    jest.spyOn(Date, 'now').mockReturnValue(slot + 2000); // same slot, later ms
    const b = await enqueue('manual');

    expect(a.runId).not.toBe(b.runId);
  });
});
