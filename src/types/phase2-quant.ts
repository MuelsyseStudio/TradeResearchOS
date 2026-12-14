export type SourceLayer = 'live_frozen' | 'rebuilt';
export type NullableNumber = number | null;
export interface FactorMember {
  memberId:string; candidateFactor:string; baselineFactors:string[]; forwardDays:number; status:string;
  validDates:number; avgCrossSection:NullableNumber; rawRankIcMean:NullableNumber; residualRankIcMean:NullableNumber;
  topKOverlap:NullableNumber; topKOverlapRatio:NullableNumber; overlapRate?:NullableNumber; hacLags:number; hacStdError:NullableNumber;
  tStat:NullableNumber; rawPValue:NullableNumber; adjustedQValue:NullableNumber; rejected:boolean; dropReason:string|null;
  purgedBoundarySampleCount:number;
  portfolioComparison?: {incrementalNetReturnPct:number; turnoverDelta:number; maxDrawdownDeltaPct:number};
}
export interface FactorFamily {familyId:string; algorithmVersion:string; alpha:number; familyMembers:FactorMember[]}
export interface PilotResult {development:FactorFamily; holdout:FactorFamily|null; conclusion:string}
export interface FrozenBatch {
  freezeBatchId:string; sourceLayer:SourceLayer; signalDate:string; ruleVersion:string; universeId:string;
  totalUniverseCount:number; rankedCount:number; validPriceCount:number; anomalies:{code:string}[];
}
export interface FrozenMaturity {
  horizonDays:number; actualMatchCount:number; expectedMatchCount:number; matchCoverageRatio:NullableNumber;
  signalCloseBasis:{fullPoolRankIc:NullableNumber; top30ExcessReturnPct:NullableNumber; top30EqualWeightReturnPct:NullableNumber};
  nextOpenTradableBasis:{fullPoolRankIc:NullableNumber; top30ExcessReturnPct:NullableNumber;
    top30TradableNetReturnPct:NullableNumber; unfillableCount:number; exitExecutable?:boolean;
    exitBlockedCount?:number; tPlus1LockedCount?:number; valuationMode?:string;
    markToMarketTop30ReturnPct?:NullableNumber; executableExitTop30ReturnPct?:NullableNumber;
    trades?:{ symbol:string; filled:boolean; reason?:string|null; exitExecutable?:boolean;
      exitBlockedReason?:string|null; valuationBasis?:string; markToMarketNetReturnPct?:NullableNumber;
      executableExitReturnPct?:NullableNumber }[]};
}
export interface FrozenDetail extends FrozenBatch {
  maturityAnomalies?:{code:string}[]; maturities:FrozenMaturity[]; members:{symbol:string; name:string; fullPoolRank:number|null; excludedReasons:string[]}[];
}
export interface WalkColumn {
  label:string; disclosure?:string; warningText?:string; warning?:boolean; status?:string;
  metrics?:{totalReturnPct?:number; sharpeRatio?:number; maxDrawdownPct?:number};
}
export interface WalkColumns {inFoldSelected:WalkColumn; fixedBaseline:WalkColumn; exPostCrossFold:WalkColumn}
