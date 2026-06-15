import { LevelScoreStatus } from '../../shared/wv-job.types';

export interface LevelScore {
  level: number;
  totalRounds: number;
  observedTotal: number;
  status: LevelScoreStatus; // 'scored' | 'no-winvector' | 'invalid-distribution' | 'error'
  error?: string;           // reason this level was not scored (status !== 'scored')
  score: number;            // CDF value 0-1 (meaningful only when status === 'scored')
  isAnomaly: boolean;       // true when score < 0.01 or score >= 0.99 (manual-checking bins)
}

export interface MonitorResult {
  gameId: string;
  featureMode: number;
  startTime: Date;
  endTime: Date;
  totalRoundsAnalyzed: number;
  levelScores: LevelScore[];
  computedAt: Date;
}
