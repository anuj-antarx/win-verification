import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { GameRound, GameRoundDocument } from './schemas/game-round.schema';
import { IGameRound, ILevelStats, IGambleWeight, ILabeledLevel } from '../common/interfaces/round.interface';
import { getWeightedIndex } from '../common/utils/math.utils';

@Injectable()
export class RoundsService {
  constructor(
    @InjectModel(GameRound.name)
    private readonly roundModel: Model<GameRoundDocument>,
  ) {}

  /**
   * Fetch rounds in a time window.
   * @param gambleOfferedOnly  When true adds { gambleOffered: true } to the query
   *                           (mirrors reference gambleWeights.js which only scans gamble rounds)
   */
  async getRoundsInWindow(
    gameId: string,
    featureMode: number,
    startTime: Date,
    endTime: Date,
    gambleOfferedOnly = false,
  ): Promise<IGameRound[]> {
    const query: Record<string, any> = {
      gameId,
      featureMode,
      updatedAt: { $gte: startTime, $lte: endTime },
    };

    if (gambleOfferedOnly) {
      query.gambleOffered = true;
    }

    return this.roundModel
      .find(query)
      .select('gameId featureMode gambleOffered updatedAt data.action data.game.featureMode data.game.refBetBase data.game.refWinAmount data.game.fsStatus')
      .lean()
      .exec() as unknown as IGameRound[];
  }

  /**
   * Compute gamble-level weights from gamble-offered rounds only.
   *
   * Algorithm (mirrors gambleWeights.js):
   * 1. Count COLLECTED / FAILED per level
   * 2. Start weight[level] = successfulRounds
   * 3. For each level (high → low): distribute its failedGambles proportionally
   *    across levels >= current level
   */
  computeGambleWeights(
    rounds: IGameRound[],
    featureMode: number,
  ): { levelStats: ILevelStats[]; weights: IGambleWeight[] } {
    const statsMap = new Map<number, { successful: number; failed: number }>();

    for (const round of rounds) {
      for (const item of round.data ?? []) {
        // Use Number() cast – matches reference: Number(item?.game?.featureMode) !== Number(featureMode)
        if (item.action !== 'finish' || Number(item?.game?.featureMode) !== Number(featureMode)) continue;

        const fsStatus: any[] = item.game?.fsStatus ?? [];
        if (!fsStatus.length) continue;

        const last = fsStatus[fsStatus.length - 1];
        const level: number = last?.level;
        const status: string = last?.status;
        if (!level) continue;

        if (!statsMap.has(level)) statsMap.set(level, { successful: 0, failed: 0 });
        const s = statsMap.get(level)!;
        if (status === 'COLLECTED') s.successful++;
        else if (status === 'FAILED') {
          if (!statsMap.has(level + 1)) statsMap.set(level + 1, { successful: 0, failed: 0 });
          statsMap.get(level + 1)!.failed++;
        }
      }
    }

    const sortedLevels = [...statsMap.keys()].sort((a, b) => a - b);
    const levelStats: ILevelStats[] = sortedLevels.map((level) => ({
      level,
      successfulRounds: statsMap.get(level)!.successful,
      failedGambles: statsMap.get(level)!.failed,
    }));

    const weights: IGambleWeight[] = levelStats.map((ls) => ({
      level: ls.level,
      weight: ls.successfulRounds,
    }));

    // Distribute failed rounds proportionally upward (high → low)
    for (let i = weights.length - 1; i >= 0; i--) {
      const failed = levelStats[i].failedGambles;
      if (!failed) continue;
      const relevant = weights.slice(i);
      const total = relevant.reduce((s, w) => s + w.weight, 0);
      if (total === 0) {
				weights[i].weight = failed;
			} else {
				for (let j = i; j < weights.length; j++) {
					weights[j].weight += (weights[j].weight / total) * failed;
				}
			}
    }

    return { levelStats, weights };
  }

  /**
   * Label all rounds into per-level buckets.
   *
   * Cat A – gambleOffered + COLLECTED  → assigned directly to that level
   * Cat B – gambleOffered + FAILED     → randomly assigned to a level strictly
   *                                       above the failed level (mirrors reference:
   *                                       gambleWeights.slice(gambleLevel), skips current)
   * Cat C – gambleOffered = false      → randomly assigned using full weight array
   */
  labelRounds(
    rounds: IGameRound[],
    featureMode: number,
    weights: IGambleWeight[],
  ): Map<number, ILabeledLevel> {
    const levelNums = weights.map((w) => w.level);
    const weightValues = weights.map((w) => w.weight);

    const result = new Map<number, ILabeledLevel>();
    for (const w of weights) {
      result.set(w.level, { level: w.level, totalRounds: 0, totalBetAmount: 0, totalWinAmount: 0, totalNormalizedWin: 0 });
    }

    for (const round of rounds) {
      for (const item of round.data ?? []) {
        if (item.action !== 'finish' || Number(item?.game?.featureMode) !== Number(featureMode)) continue;

        const refBetBase: number = item.game?.refBetBase ?? 0;
        const refWinAmount: number = item.game?.refWinAmount ?? 0;

        if (!round.gambleOffered) {
          // Cat C: assign randomly using full weights
          const idx = getWeightedIndex(weightValues);
          const bucket = result.get(levelNums[idx]);
          if (bucket) {
            bucket.totalRounds++;
            bucket.totalBetAmount += refBetBase;
            bucket.totalWinAmount += refWinAmount;
            bucket.totalNormalizedWin += refBetBase > 0 ? refWinAmount / refBetBase : 0;
          }
        } else {
          const fsStatus: any[] = item.game?.fsStatus ?? [];
          if (!fsStatus.length) continue;

          const last = fsStatus[fsStatus.length - 1];
          const gambleLevel: number = last?.level;
          const gambleStatus: string = last?.status;
          if (!gambleLevel) continue;

          if (gambleStatus === 'COLLECTED') {
            // Cat A: direct assignment
            const bucket = result.get(gambleLevel);
            if (bucket) {
              bucket.totalRounds++;
              bucket.totalBetAmount += refBetBase;
              bucket.totalWinAmount += refWinAmount;
              bucket.totalNormalizedWin += refBetBase > 0 ? refWinAmount / refBetBase : 0;
            }
          } else if (gambleStatus === 'FAILED') {
            // Cat B: only redistribute if not the last level (mirrors reference guard)
            const levelIdx = levelNums.indexOf(gambleLevel);
            if (levelIdx === -1 || levelIdx === levelNums.length - 1) continue;

            // slice from levelIdx+1 → skips current level (mirrors: gambleWeights.slice(gambleLevel))
            const slicedWeights = weightValues.slice(levelIdx + 1);
            const idx = getWeightedIndex(slicedWeights);
            const assignedLevel = levelNums[levelIdx + 1 + idx];
            const bucket = result.get(assignedLevel);
            if (bucket) {
              bucket.totalRounds++;
              bucket.totalBetAmount += refBetBase;
              bucket.totalWinAmount += refWinAmount;
              bucket.totalNormalizedWin += refBetBase > 0 ? refWinAmount / refBetBase : 0;
            }
          }
        }
      }
    }

    return result;
  }

  /**
   * Aggregate every "finish" item for the given featureMode into a single bucket.
   * Used as the fallback when an interval has no gamble rounds — per client,
   * such intervals should be scored against Level1Dist as if no labelling occurred.
   */
  aggregateAll(
    rounds: IGameRound[],
    featureMode: number,
    fallbackLevel: number,
  ): ILabeledLevel {
    const bucket: ILabeledLevel = {
      level: fallbackLevel,
      totalRounds: 0,
      totalBetAmount: 0,
      totalWinAmount: 0,
      totalNormalizedWin: 0,
    };
    for (const round of rounds) {
      for (const item of round.data ?? []) {
        if (item.action !== 'finish' || Number(item?.game?.featureMode) !== Number(featureMode)) continue;
        const refBetBase: number = item.game?.refBetBase ?? 0;
        const refWinAmount: number = item.game?.refWinAmount ?? 0;
        bucket.totalRounds++;
        bucket.totalBetAmount += refBetBase;
        bucket.totalWinAmount += refWinAmount;
        bucket.totalNormalizedWin += refBetBase > 0 ? refWinAmount / refBetBase : 0;
      }
    }
    return bucket;
  }
}
