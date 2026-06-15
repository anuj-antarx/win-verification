export interface IFsStatus {
  level: number;
  status: 'COLLECTED' | 'FAILED';
}

export interface IGameData {
  action: string;
  game: {
    featureMode: number;
    refBetBase: number;
    refWinAmount: number;
    fsStatus?: IFsStatus[];
  };
}

export interface IGameRound {
  gameId: string;
  featureMode: number;
  gambleOffered: boolean;
  updatedAt: Date;
  data: IGameData[];
}

export interface ILevelStats {
  level: number;
  successfulRounds: number;
  failedGambles: number;
}

export interface IGambleWeight {
  level: number;
  weight: number;
}

export interface ILabeledLevel {
  level: number;
  totalRounds: number;
  totalBetAmount: number;
  totalWinAmount: number;
  totalNormalizedWin: number; // sum(refWinAmount_i / refBetBase_i) — matches distribution support units
}
