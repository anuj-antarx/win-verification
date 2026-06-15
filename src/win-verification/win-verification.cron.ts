import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { WinVerificationService } from './win-verification.service';
import { GamesService } from '../games/games.service';
import { ProducerService } from '../producer/producer.service';
import { CronControlService } from './cron-control.service';

@Injectable()
export class WinVerificationCron {
  private readonly logger = new Logger(WinVerificationCron.name);

  constructor(
    private readonly monitorService: WinVerificationService,
    private readonly gamesService: GamesService,
    private readonly config: ConfigService,
    private readonly producerService: ProducerService,
    private readonly cronControl: CronControlService,
  ) {}

  @Cron('*/15 * * * *', { name: 'win-verification' })
  async runScheduledMonitor() {
    // Feature gate: scheduled monitoring is disabled by default (MONITOR_CRON_ENABLED).
    // The job stays registered so it can be flipped on without redeploying logic,
    // but it no-ops while off — the first release ships manual-only (On-Demand).
    if (!this.config.get<boolean>('monitor.cronEnabled', false)) {
      return;
    }

    const windowMinutes = this.config.get<number>('monitor.windowMinutes', 15);

    // Pause gate: an operator can halt scheduled work via POST /win-verification/cron/pause
    // without redeploying. A Redis read failure must not silently stop monitoring,
    // so we treat an errored check as "not paused" and proceed.
    const paused = await this.cronControl.isPaused().catch((err) => {
      this.logger.warn(`Pause check failed, proceeding: ${(err as Error).message}`);
      return false;
    });
    if (paused) {
      this.logger.log('Scheduled monitor is paused — skipping this tick');
      return;
    }

    const endTime = new Date();
    const startTime = new Date(endTime.getTime() - windowMinutes * 60 * 1000);

    const gameIds = this.gamesService.getAllGameIds();
    this.logger.log(`Running scheduled Win verification for ${gameIds.length} games`);

    for (const gameId of gameIds) {
      const cfg = this.gamesService.getConfig(gameId);
      for (const featureMode of cfg.featureModes) {
        if (!this.gamesService.isGambleAllowed(gameId, featureMode)) continue;
        try {
          const result = await this.monitorService.runMonitor(
            gameId,
            featureMode,
            startTime,
            endTime,
          );
          const anomalies = result.levelScores.filter((s) => s.isAnomaly);
          if (anomalies.length) {
            this.logger.warn(
              `ANOMALY DETECTED: ${gameId} fm=${featureMode} levels=${anomalies.map((a) => a.level).join(',')}`,
            );
          } else {
            this.logger.log(
              `OK: ${gameId} fm=${featureMode} rounds=${result.totalRoundsAnalyzed}`,
            );
          }
        } catch (err) {
          this.logger.error(`Monitor failed for ${gameId} fm=${featureMode}: ${err.message}`);
        }
      }
    }

    // Parallel path: after the in-process sweep, enqueue the same window for the
    // BullMQ worker pool. Wrapped so a queue/Redis failure can never break the
    // existing synchronous cron result above.
    try {
      const { runId, jobCount } = await this.producerService.enqueueRun({
        triggerType: 'scheduled',
        enqueuedBy: 'cron',
        windowMinutes,
      });
      this.logger.log(`Enqueued scheduled run ${runId} (${jobCount} job(s))`);
    } catch (err) {
      this.logger.error(`Failed to enqueue scheduled run: ${(err as Error).message}`);
    }
  }
}
