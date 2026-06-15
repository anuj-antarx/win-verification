import {
  Controller,
  Get,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  Query,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { WinVerificationService } from './win-verification.service';
import { MonitorQueryDto } from './dto/monitor-query.dto';
import { RunOnDemandDto } from './dto/run-ondemand.dto';
import { MonitorResult } from './dto/monitor-result.dto';
import { ConfigService } from '@nestjs/config';
import { ProducerService } from '../producer/producer.service';
import { RunStateService } from '../run-state/run-state.service';
import { CronControlService, CronStatus } from './cron-control.service';

@Controller('win-verification')
export class WinVerificationController {
  private readonly logger = new Logger(WinVerificationController.name);

  constructor(
    private readonly monitorService: WinVerificationService,
    private readonly config: ConfigService,
    private readonly producerService: ProducerService,
    private readonly runState: RunStateService,
    private readonly cronControl: CronControlService,
  ) {}

  @Get()
  async monitor(@Query() query: MonitorQueryDto) {
    const windowMinutes = this.config.get<number>('monitor.windowMinutes', 15);
    const endTime = query.endTime ? new Date(query.endTime) : new Date();
    // const endTime = new Date('2026-04-01T00:00:00.000+00:00');
    const startTime = query.startTime
      ? new Date(query.startTime)
      : new Date(endTime.getTime() - windowMinutes * 60 * 1000);
      // ? new Date('2026-02-01T00:00:00.000+00:00')
      // : new Date('2026-02-01T00:00:00.000+00:00');

    if (startTime >= endTime) {
      throw new BadRequestException('startTime must be before endTime');
    }

    return this.monitorService.runMonitor(query.gameId, query.featureMode, startTime, endTime);
  }

  /**
   * Score one (gameId, featureMode) over an explicit window SYNCHRONOUSLY and
   * persist the result to `wv_ondemand_runs` so it appears in the unified Runs
   * history. This is the logged counterpart of GET /win-verification (which stays a
   * pure, side-effect-free read). The window is required — a logged run must
   * record exactly what it scored.
   *
   * @returns the full MonitorResult (same shape as GET /win-verification).
   */
  @Post('run')
  async runAndLog(@Body() body: RunOnDemandDto): Promise<MonitorResult> {
    const startTime = new Date(body.startTime);
    const endTime = new Date(body.endTime);
    if (startTime >= endTime) {
      throw new BadRequestException('startTime must be before endTime');
    }

    const startedAt = Date.now();
    const result = await this.monitorService.runMonitor(
      body.gameId,
      body.featureMode,
      startTime,
      endTime,
    );

    // Persist a snapshot. A logging failure must NOT fail the scoring response —
    // the score is the primary product; the audit row is best-effort.
    try {
      await this.runState.createOnDemandRun({
        gameId: result.gameId,
        featureMode: result.featureMode,
        windowStart: startTime,
        windowEnd: endTime,
        totalRoundsAnalyzed: result.totalRoundsAnalyzed,
        levelScores: result.levelScores,
        triggeredBy: 'http',
        durationMs: Date.now() - startedAt,
        computedAt: result.computedAt,
      });
    } catch (e) {
      // Don't fail the scoring response over an audit write — but surface it.
      this.logger.warn(
        `On-demand run scored but not logged (${body.gameId} fm=${body.featureMode}): ${(e as Error).message}`,
      );
    }

    return result;
  }

  /**
   * Manually enqueue a monitoring run onto the BullMQ worker pool. Returns
   * immediately after enqueue — the worker processes jobs asynchronously and
   * persists results to `wv_job_runs` / `wv_batch_runs`.
   *
   * @returns the new `runId`, the number of jobs enqueued, and the enqueue time.
   */
  @Post('trigger')
  @HttpCode(HttpStatus.ACCEPTED)
  async trigger(): Promise<{ runId: string; jobCount: number; enqueuedAt: string }> {
    const windowMinutes = this.config.get<number>('monitor.windowMinutes', 15);
    const { runId, jobCount } = await this.producerService.enqueueRun({
      triggerType: 'manual',
      enqueuedBy: 'http',
      windowMinutes,
    });
    return { runId, jobCount, enqueuedAt: new Date().toISOString() };
  }

  /**
   * Pause the scheduled cron sweep (does not affect in-flight or queued jobs).
   *
   * @returns the new pause state and the time it took effect.
   */
  @Post('cron/pause')
  @HttpCode(HttpStatus.OK)
  async pauseCron(): Promise<{ paused: true; at: string }> {
    const at = await this.cronControl.pause();
    return { paused: true, at };
  }

  /**
   * Resume the scheduled cron sweep.
   *
   * @returns the new pause state and the time it took effect.
   */
  @Post('cron/resume')
  @HttpCode(HttpStatus.OK)
  async resumeCron(): Promise<{ paused: false; at: string }> {
    const at = await this.cronControl.resume();
    return { paused: false, at };
  }

  /**
   * Report whether the cron is paused and the live queue depth.
   */
  @Get('cron/status')
  async cronStatus(): Promise<CronStatus> {
    return this.cronControl.status();
  }

  /**
   * The global anomaly classification bounds (from env). A score < `low` or
   * >= `high` is flagged as an anomaly. Read-only — exposed so the UI can show
   * the reference values beside the scores. Not currently runtime-configurable.
   */
  @Get('anomaly-bounds')
  anomalyBounds(): { low: number; high: number } {
    return {
      low: this.config.get<number>('monitor.anomalyThresholdLow', 0.01),
      high: this.config.get<number>('monitor.anomalyThresholdHigh', 0.99),
    };
  }
}
