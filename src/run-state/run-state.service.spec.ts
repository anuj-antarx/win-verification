import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { getModelToken } from '@nestjs/mongoose';
import { RunStateService, JobSuccessFields, JobFailureFields } from './run-state.service';
import { BatchRun } from './schemas/batch-run.schema';
import { JobRun } from './schemas/job-run.schema';
import { OnDemandRun } from './schemas/ondemand-run.schema';

/**
 * These tests prove the batch counters are idempotent under BullMQ
 * at-least-once redelivery: the `{ batchCounted: false }` claim must make the
 * batch `$inc` fire at most once per job, even if the job is processed twice.
 * Models are mocked, so no Mongo is required.
 */
describe('RunStateService — idempotent batch counting', () => {
  let service: RunStateService;
  let jobModel: { updateOne: jest.Mock; findOneAndUpdate: jest.Mock; findOne: jest.Mock };
  let batchModel: { findOneAndUpdate: jest.Mock; updateOne: jest.Mock };
  let onDemandModel: { create: jest.Mock; find: jest.Mock };

  const successFields = (anomalyCount = 0): JobSuccessFields => ({
    roundsQueried: 10,
    roundsProcessed: 10,
    levelScores: [],
    anomalyCount,
    startedAt: new Date(),
    completedAt: new Date(),
    durationMs: 5,
    roundsFetchDurationMs: 1,
    convolutionDurationMs: 3,
  });

  const failFields = (): JobFailureFields => ({
    error: 'boom',
    willRetry: false,
    attemptNumber: 3,
    maxAttempts: 3,
    completedAt: new Date(),
    durationMs: 5,
  });

  beforeEach(async () => {
    jobModel = { updateOne: jest.fn(), findOneAndUpdate: jest.fn(), findOne: jest.fn() };
    batchModel = { findOneAndUpdate: jest.fn(), updateOne: jest.fn() };
    onDemandModel = { create: jest.fn(), find: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RunStateService,
        { provide: getModelToken(BatchRun.name), useValue: batchModel },
        { provide: getModelToken(JobRun.name), useValue: jobModel },
        { provide: getModelToken(OnDemandRun.name), useValue: onDemandModel },
      ],
    }).compile();

    service = module.get(RunStateService);
  });

  it('completeJob increments the batch once, then skips the replay', async () => {
    // First delivery wins the claim; the redelivered duplicate matches nothing.
    jobModel.updateOne
      .mockResolvedValueOnce({ modifiedCount: 1 })
      .mockResolvedValueOnce({ modifiedCount: 0 });
    batchModel.findOneAndUpdate.mockResolvedValue({
      runId: 'r1',
      completedCount: 1,
      failedCount: 0,
      jobCount: 5,
    });

    await service.completeJob('r1', 'r1:bdg163094:0', successFields());
    await service.completeJob('r1', 'r1:bdg163094:0', successFields()); // replay

    expect(batchModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(batchModel.findOneAndUpdate).toHaveBeenCalledWith(
      { runId: 'r1' },
      { $inc: { completedCount: 1 } },
      { new: true },
    );
    // The claim filter is what makes it idempotent.
    expect(jobModel.updateOne.mock.calls[0][0]).toEqual({
      jobId: 'r1:bdg163094:0',
      batchCounted: false,
    });
  });

  it('completeJob adds anomalyCount to the batch only on the winning claim', async () => {
    jobModel.updateOne.mockResolvedValueOnce({ modifiedCount: 1 });
    batchModel.findOneAndUpdate.mockResolvedValue({
      runId: 'r1',
      completedCount: 1,
      failedCount: 0,
      jobCount: 5,
    });

    await service.completeJob('r1', 'r1:bdg163094:3', successFields(2));

    expect(batchModel.findOneAndUpdate).toHaveBeenCalledWith(
      { runId: 'r1' },
      { $inc: { completedCount: 1, anomalyCount: 2 } },
      { new: true },
    );
  });

  it('terminalises the batch as completed when the last job reports', async () => {
    jobModel.updateOne.mockResolvedValueOnce({ modifiedCount: 1 });
    batchModel.findOneAndUpdate.mockResolvedValue({
      runId: 'r1',
      completedCount: 5,
      failedCount: 0,
      jobCount: 5,
    });

    await service.completeJob('r1', 'r1:bdg163094:5', successFields());

    expect(batchModel.updateOne).toHaveBeenCalledWith(
      { runId: 'r1', status: { $nin: ['completed', 'partial', 'failed'] } },
      expect.objectContaining({ $set: expect.objectContaining({ status: 'completed' }) }),
    );
  });

  it('terminalises as partial when some jobs failed', async () => {
    jobModel.updateOne.mockResolvedValueOnce({ modifiedCount: 1 });
    batchModel.findOneAndUpdate.mockResolvedValue({
      runId: 'r1',
      completedCount: 4,
      failedCount: 1,
      jobCount: 5,
    });

    await service.completeJob('r1', 'r1:bdg163094:5', successFields());

    expect(batchModel.updateOne).toHaveBeenCalledWith(
      { runId: 'r1', status: { $nin: ['completed', 'partial', 'failed'] } },
      expect.objectContaining({ $set: expect.objectContaining({ status: 'partial' }) }),
    );
  });

  it('does not terminalise while jobs remain outstanding', async () => {
    jobModel.updateOne.mockResolvedValueOnce({ modifiedCount: 1 });
    batchModel.findOneAndUpdate.mockResolvedValue({
      runId: 'r1',
      completedCount: 2,
      failedCount: 0,
      jobCount: 5,
    });

    await service.completeJob('r1', 'r1:bdg163094:1', successFields());

    expect(batchModel.updateOne).not.toHaveBeenCalled();
  });

  it('failJobTerminal increments failedCount once, then skips the replay', async () => {
    jobModel.updateOne
      .mockResolvedValueOnce({ modifiedCount: 1 })
      .mockResolvedValueOnce({ modifiedCount: 0 });
    batchModel.findOneAndUpdate.mockResolvedValue({
      runId: 'r1',
      completedCount: 0,
      failedCount: 1,
      jobCount: 5,
    });

    await service.failJobTerminal('r1', 'r1:bdg163094:0', failFields());
    await service.failJobTerminal('r1', 'r1:bdg163094:0', failFields()); // replay

    expect(batchModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(batchModel.findOneAndUpdate).toHaveBeenCalledWith(
      { runId: 'r1' },
      { $inc: { failedCount: 1 } },
      { new: true },
    );
  });

  it('markJobRetrying never touches batch counters', async () => {
    jobModel.updateOne.mockResolvedValue({ modifiedCount: 1 });

    await service.markJobRetrying('r1:bdg163094:0', { ...failFields(), willRetry: true });

    expect(batchModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(jobModel.updateOne).toHaveBeenCalledWith(
      { jobId: 'r1:bdg163094:0', batchCounted: false },
      expect.objectContaining({ $set: expect.objectContaining({ status: 'retrying' }) }),
    );
  });

  // The operator-driven retry is the one concurrency-sensitive write that
  // REVERSES a batch counter, so it must be claimed exactly like the forward
  // path: the latch flip and the failedCount decrement happen at most once.
  describe('resetJobForRetry race safety', () => {
    const claimedJob = {
      jobId: 'r1:bdg163094:0',
      runId: 'r1',
      gameId: 'bdg163094',
      featureMode: 0,
      windowStart: new Date('2026-06-10T00:00:00Z'),
      windowEnd: new Date('2026-06-10T00:15:00Z'),
      windowMinutes: 15,
      triggerType: 'manual',
    };

    it('claims a terminal failure atomically, decrements failedCount once, reopens the batch', async () => {
      jobModel.findOneAndUpdate.mockResolvedValue(claimedJob);
      batchModel.updateOne.mockResolvedValue({});

      const job = await service.resetJobForRetry('r1:bdg163094:0');

      expect(job.runId).toBe('r1');
      // The claim filter is what makes concurrent retries safe: only a counted
      // terminal failure matches, and batchCounted flips in the SAME update.
      expect(jobModel.findOneAndUpdate).toHaveBeenCalledWith(
        { jobId: 'r1:bdg163094:0', status: 'failed', batchCounted: true },
        expect.objectContaining({
          $set: expect.objectContaining({ status: 'pending', batchCounted: false }),
        }),
        { new: false },
      );
      expect(batchModel.updateOne).toHaveBeenCalledTimes(1);
      expect(batchModel.updateOne).toHaveBeenCalledWith(
        { runId: 'r1' },
        expect.objectContaining({ $inc: { failedCount: -1 }, $set: { status: 'enqueued' } }),
      );
    });

    it('rejects a second concurrent retry without double-decrementing', async () => {
      // First retry won the claim and flipped the latch; the second matches
      // nothing, so it must NOT touch the batch counters.
      jobModel.findOneAndUpdate.mockResolvedValue(null);
      jobModel.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue({ jobId: 'r1:bdg163094:0', status: 'pending' }),
      });

      await expect(service.resetJobForRetry('r1:bdg163094:0')).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(batchModel.updateOne).not.toHaveBeenCalled();
    });

    it('throws NotFound when the job does not exist', async () => {
      jobModel.findOneAndUpdate.mockResolvedValue(null);
      jobModel.findOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });

      await expect(service.resetJobForRetry('nope')).rejects.toBeInstanceOf(NotFoundException);
      expect(batchModel.updateOne).not.toHaveBeenCalled();
    });
  });

  describe('on-demand runs', () => {
    const baseRun = {
      gameId: 'bdg163094',
      featureMode: 0,
      windowStart: new Date('2026-02-01T00:00:00Z'),
      windowEnd: new Date('2026-02-01T01:00:00Z'),
      totalRoundsAnalyzed: 100,
      triggeredBy: 'http',
      durationMs: 42,
      computedAt: new Date(),
    };

    it('createOnDemandRun derives anomalyCount from the level scores', async () => {
      onDemandModel.create.mockResolvedValue({ toObject: () => ({ ok: true }) });

      await service.createOnDemandRun({
        ...baseRun,
        levelScores: [
          { level: 1, totalRounds: 50, observedTotal: 1, status: 'scored', score: 0.5, isAnomaly: false },
          { level: 2, totalRounds: 50, observedTotal: 9, status: 'scored', score: 0.99, isAnomaly: true },
        ],
      });

      expect(onDemandModel.create).toHaveBeenCalledTimes(1);
      expect(onDemandModel.create.mock.calls[0][0].anomalyCount).toBe(1);
    });

    it('listOnDemandRuns sorts by computedAt desc and applies the limit', async () => {
      const exec = jest.fn().mockResolvedValue([{ gameId: 'g' }]);
      const lean = jest.fn().mockReturnValue({ exec });
      const limit = jest.fn().mockReturnValue({ lean });
      const sort = jest.fn().mockReturnValue({ limit });
      onDemandModel.find.mockReturnValue({ sort });

      const out = await service.listOnDemandRuns(7);

      expect(sort).toHaveBeenCalledWith({ computedAt: -1 });
      expect(limit).toHaveBeenCalledWith(7);
      expect(out).toEqual([{ gameId: 'g' }]);
    });
  });
});
