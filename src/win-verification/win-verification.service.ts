import { Injectable, Logger, Inject, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '@rgs/shared-modules/redis';
import { WV_REDIS_SERVICE } from '../shared/redis-config';
import { RoundsService } from '../rounds/rounds.service';
import { ILabeledLevel } from '../common/interfaces/round.interface';
import { DistributionService } from '../distribution/distribution.service';
import { FftService } from '../fft/fft.service';
import { GamesService } from '../games/games.service';
import { MonitorResult, LevelScore } from './dto/monitor-result.dto';
import { computeProbScore } from '../common/utils/math.utils';
import { InvalidDistributionError } from '../common/errors/invalid-distribution.error';
import { LevelScoreStatus } from '../shared/wv-job.types';

@Injectable()
export class WinVerificationService {
  private readonly logger = new Logger(WinVerificationService.name);

  constructor(
    private readonly roundsService: RoundsService,
    private readonly distributionService: DistributionService,
    private readonly fftService: FftService,
    private readonly gamesService: GamesService,
    @Inject(WV_REDIS_SERVICE) private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  async runMonitor(
    gameId: string,
    featureMode: number,
    startTime: Date,
    endTime: Date,
  ): Promise<MonitorResult> {
    const cacheKey = `monitor:${gameId}:${featureMode}:${startTime.getTime()}:${endTime.getTime()}`;
    const cached = await this.redis.getJSON<MonitorResult>(cacheKey);
    if (cached) return cached;

    const gameConfig = this.gamesService.getConfig(gameId);

    // Mirrors reference: runWeights uses gambleOffered:true, runLabel uses all rounds
    const [allRounds, gambleRounds] = await Promise.all([
      this.roundsService.getRoundsInWindow(gameId, featureMode, startTime, endTime),
      this.roundsService.getRoundsInWindow(gameId, featureMode, startTime, endTime, true),
    ]);

    this.logger.log(
      `Fetched ${allRounds.length} total rounds, ${gambleRounds.length} gamble rounds for ${gameId} fm=${featureMode}`,
    );

    const { weights } = this.roundsService.computeGambleWeights(gambleRounds, featureMode);

    // Fallback per client guidance: when no gamble rounds occurred (or the mode
    // doesn't offer gambling at all), treat every spin as a single bucket scored
    // against the lowest available level (Level1Dist for fm0/1/2/3, lvl2 for fm4,
    // lvl3 for fm5).
    let labeledMap: Map<number, ILabeledLevel>;
    if (!weights.length) {
      const fallbackLevel = await this.distributionService.getLowestAvailableLevel(gameId, featureMode);
      if (fallbackLevel === null) {
        this.logger.warn(`No win vector available for ${gameId} fm=${featureMode}; returning empty result`);
        return {
          gameId, featureMode, startTime, endTime,
          totalRoundsAnalyzed: 0,
          levelScores: [],
          computedAt: new Date(),
        };
      }
      const bucket = this.roundsService.aggregateAll(allRounds, featureMode, fallbackLevel);
      labeledMap = new Map([[fallbackLevel, bucket]]);
      this.logger.log(
        `No gamble rounds for ${gameId} fm=${featureMode}; falling back to lvl=${fallbackLevel} (${bucket.totalRounds} rounds)`,
      );
    } else {
      labeledMap = this.roundsService.labelRounds(allRounds, featureMode, weights);
    }

    const thresholdLow = this.config.get<number>('monitor.anomalyThresholdLow', 0.01);
    const thresholdHigh = this.config.get<number>('monitor.anomalyThresholdHigh', 0.99);

    const levelScores: LevelScore[] = [];
    let totalRounds = 0;

    for (const [level, labeled] of labeledMap.entries()) {
      if (labeled.totalRounds === 0) continue;
      totalRounds += labeled.totalRounds;

      const k = labeled.totalRounds;

      // Per-round RTP metric used for display
      const observedRtp =
        labeled.totalBetAmount > 0
          ? (labeled.totalWinAmount / labeled.totalBetAmount) * gameConfig.creditsPerBet
          : 0;

      // Score this level, recording WHY if it can't be scored instead of
      // collapsing to a neutral 0.5 (which would look identical to a healthy
      // mid-distribution level). Only `status === 'scored'` carries a real score.
      const distKey = `${gameId}:${featureMode}:${level}`;
      let status: LevelScoreStatus = 'scored';
      let error: string | undefined;
      let score = 0;
      let isAnomaly = false;

      try {
        const dist = await this.distributionService.getDistribution(gameId, featureMode, level);
        // Downsampling threshold: defaults to the distribution's own size (no
        // extra downsampling), overridable per game later (see getDownsampleLimit).
        const maxSize = this.gamesService.getDownsampleLimit(gameId, dist.prob.length);
        const convolvedDist = await this.fftService.convolveK(dist, k, distKey, maxSize);
        // Right-tail P(X >= observed): score≈0 → HIGH anomaly, score≈1 → LOW anomaly.
        score = computeProbScore(convolvedDist.prob, convolvedDist.support, labeled.totalNormalizedWin);
        // Per client spec: investigate when score is in the outer 1% tails.
        isAnomaly = score < thresholdLow || score >= thresholdHigh;
      } catch (err) {
        if (err instanceof NotFoundException) {
          status = 'no-winvector';
          error = `no win vector stored for ${distKey}`;
          this.logger.warn(`Level ${distKey} has no win vector — recording no-winvector`);
        } else if (err instanceof InvalidDistributionError) {
          status = 'invalid-distribution';
          error = err.reason;
          this.logger.error(`Level ${distKey} has an invalid distribution: ${err.reason}`);
        } else {
          status = 'error';
          error = (err as Error).message;
          this.logger.error(`Scoring failed for ${distKey}: ${error}`, (err as Error).stack);
        }
      }

      levelScores.push({
        level,
        totalRounds: labeled.totalRounds,
        observedTotal: parseFloat(observedRtp.toFixed(4)),
        status,
        error,
        score: parseFloat(score.toFixed(6)),
        isAnomaly,
      });
    }

    const result: MonitorResult = {
      gameId, featureMode, startTime, endTime,
      totalRoundsAnalyzed: totalRounds,
      levelScores,
      computedAt: new Date(),
    };

    await this.redis.setJSON(cacheKey, result, { ttlSeconds: 300 });
    return result;
  }
}
