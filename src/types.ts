// Shared domain types for Pelagic Meridian Crypto v2 (Node 22 native TypeScript, zero deps).

export type RegimeKind = 'TRENDING_UP' | 'TRENDING_DOWN' | 'RANGING' | 'HIGH_VOL' | 'SHOCK';

export type VenueKind = 'HYPERLIQUID' | 'KRAKEN';
export type InstrumentType = 'perp' | 'spot';
export type SleeveKind = 'core' | 'micro';
export type MicroSetupKind = 'micro_trend_pullback' | 'micro_breakout_burst' | 'micro_snap_reversion';

export interface Candle {
  timestamp: number; // ms epoch open time
  closeTime: number; // ms epoch close time
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number; // base units
  quoteVolume: number; // USD approximate
}

export interface LiveTicker {
  coin: string;
  symbol: string; // predicted.gg symbol
  venue: VenueKind;
  instrumentType: InstrumentType;
  price: number;
  bid: number;
  ask: number;
  spreadBps: number;
  markPrice: number;
  fundingRatePerHour: number; // decimal, e.g., 0.0000125 = 0.00125%/h
  openInterestUsd: number;
  premium: number;
  dayVolumeUsd: number;
  lastMinuteVolumeUsd: number;
  topBookUsd: number;
  totalShownBookUsd: number;
  bidDepthUsd: number;
  askDepthUsd: number;
  bookImbalance: number; // -1..+1 based on top-5 L2 bid vs ask depth
  timestampMs: number;
}

export interface AssetMarketSnapshot {
  coin: string;
  perp: LiveTicker | null;
  spot: LiveTicker | null;
  candles1h: Candle[];
  candles15m: Candle[];
  candles5m: Candle[];
  fundingHistory: { time: number; rate: number; premium: number }[];
  source: string;
  fetchedAtMs: number;
  stale: boolean;
  divergencePct: number;
}

export interface IndicatorSnapshot {
  price: number;
  emaFast: number;
  emaMid: number;
  emaSlow: number;
  sma20: number;
  rsi14: number;
  stochK: number;
  bbUpper: number;
  bbMid: number;
  bbLower: number;
  bbBandwidth: number;
  bbBandwidthPctile: number;
  bbZScore: number;
  atr14: number;
  atrPct: number;
  adx14: number;
  plusDi: number;
  minusDi: number;
  roc4h: number;
  roc6h: number;
  roc12h: number;
  roc24h: number;
  roc72h: number;
  roc15m4: number;
  volumeZ: number;
  realizedVolPct: number;
  realizedVolPctile: number;
  upperWickRatio: number;
  lowerWickRatio: number;
  breakoutHigh20: boolean;
  breakoutLow20: boolean;
  prevBarRangeAtr: number;
  relativeStrength12h: number;
  relativeStrength24h: number;
}

export interface MicroIndicatorSnapshot {
  price: number;
  ema5: number;
  ema13: number;
  ema21: number;
  rsi9: number;
  bbMid: number;
  bbUpper: number;
  bbLower: number;
  bbZScore: number;
  bbBandwidthPctile: number;
  atr5m: number;
  atr5mPct: number;
  volumeZ: number;
  high12: number;
  low12: number;
  roc5m1: number;
  roc5m3: number;
  roc5m6: number;
  vwapSession: number;
  upperWickRatio: number;
  lowerWickRatio: number;
  isGreenCandle: boolean;
  isRedCandle: boolean;
}

export interface RegimeState {
  kind: RegimeKind;
  btcAdx: number;
  ethAdx: number;
  breadthUpPct: number;
  medianVolPctile: number;
  shockDetected: boolean;
  shockReason: string | null;
  confidence: number;
}

export interface StrategySignal {
  coin: string;
  direction: 'long' | 'short' | 'flat';
  compositeScore: number; // -1..+1
  confidence: number; // 0..1
  momentumScore: number;
  meanReversionScore: number;
  breakoutScore: number;
  carryScore: number;
  preferredSymbol: string;
  preferredVenue: VenueKind;
  preferredType: InstrumentType;
  atrPct: number;
  spreadBps: number;
  fundingRatePerHour: number;
  expectedEdgeBps: number;
  reasons: string[];
  eligible: boolean;
  rejectReason?: string;
}

export interface MicroSignal {
  coin: string;
  symbol: string;
  side: 'long' | 'short';
  setup: MicroSetupKind;
  score: number; // 0..1 conviction strength
  atr5mPct: number;
  expectedMovePct: number;
  targetWeight: number; // fraction of equity (<= maxSingleOrderPct)
  stopPct: number;
  tpPct: number;
  reasons: string[];
}

export interface TargetAllocation {
  coin: string;
  symbol: string;
  venue: VenueKind;
  instrumentType: InstrumentType;
  side: 'long' | 'short';
  targetWeight: number; // fraction of equity (can exceed 0.25; executed via SliceExecutor)
  targetNotionalUsd: number;
  estimatedPrice: number;
  riskUsd: number;
  signalScore: number;
  reasons: string[];
}

export interface PortfolioPlan {
  targets: TargetAllocation[];
  totalTargetWeight: number;
  expectedCashWeight: number;
  cashReason: string;
  regime: RegimeState;
  timestampMs: number;
}

export interface SliceConfig {
  maxSliceEquityPct: number;
  maxBookShare: number;
  minSliceIntervalMs: number;
  closeMaxSliceUsd: number;
  closeSliceIntervalMs: number;
}

export interface MicroTradeConfig {
  enabled: boolean;
  maxConcurrent: number;
  clipEquityPct: number;
  maxGrossPct: number;
  minAtr5mPct: number;
  maxSpreadBps: number;
  minExpectedEdgeBps: number;
  tpAtrMult: number;
  slAtrMult: number;
  minTpPct: number;
  minSlPct: number;
  trailActivatePct: number;
  trailAtrMult: number;
  maxHoldMinutes: number;
  cooldownMinutes: number;
  stopCooldownMinutes: number;
  dailyLossCapPct: number;
}

export interface StrategyConfig {
  competitionSlug: string;
  raceStartUtc: string;
  raceEndUtc: string;
  entryFreezeUtc: string;
  minWindowFills: number;
  minTaggedShare: number;
  loopIntervalMs: number;
  fastRiskIntervalMs: number;
  staleQuoteMaxMs: number;
  crossVenueDivergenceMaxPct: number;
  universe: {
    perps: string[];
    spot: string[];
    spotToKrakenPair: Record<string, string>;
    defensiveSpotSymbol: string;
    minDayVolumeUsd: number;
    maxSpreadBps: number;
  };
  capital: {
    targetUtilizationMin: number;
    targetUtilizationMax: number;
    maxGrossExposure: number;
    maxTotalCombinedGross?: number;
    maxSinglePositionPct: number;
    maxSingleOrderPct: number;
    volumeCapShare: number;
    minOrderNotionalUsd: number;
    maxOpenPositions: number;
    maxOpenOrders: number;
    marginReservePct: number;
    perpMaxFundingAnnualizedCost: number;
    preferSpotWhenFundingBpsPerHourAbove: number;
  };
  risk: {
    riskPerPositionPct: number;
    maxCombinedOpenRiskPct: number;
    dailySoftLossPct: number;
    dailyHardLossPct: number;
    maxDrawdownSoftPct: number;
    maxDrawdownHardPct: number;
    stopLossAtrMult: number;
    takeProfitAtrMult: number;
    trailingActivationAtrMult: number;
    trailingDistanceAtrMult: number;
    hardStopLossPct: number;
    dailyProfitRatchetStartPct: number;
    dailyProfitRatchetFloorPct: number;
    dailyProfitLockPct: number;
    minHoldMinutes: number;
    cooldownMinutesAfterStop: number;
  };
  regime: {
    trendAdxThreshold: number;
    strongTrendAdxThreshold: number;
    highVolPercentile: number;
    shockBarAtrMult: number;
    shockReturnPct15m: number;
    shockCooldownMinutes: number;
  };
  strategy: {
    minCompositeScore: number;
    exitScoreThreshold: number;
    rebalanceDeltaThresholdPct: number;
    momentumWeight: number;
    meanReversionWeight: number;
    breakoutWeight: number;
    carryWeight: number;
    rsiOversold: number;
    rsiOverbought: number;
    bbStdDev: number;
    squeezeBandwidthPercentile: number;
    allowPerpShorts: boolean;
    defensivePaxgAllocationPct: number;
    bootstrapMinFillsTarget: number;
  };
  slice: SliceConfig;
  micro: MicroTradeConfig;
}

export interface InstrumentSpec {
  symbol: string;
  asset_class: string;
  instrument_type: string;
  venue: string;
  min_qty: string;
  qty_increment: string;
  price_increment: string;
  status: string;
  tradable: boolean;
  close_only?: boolean;
}

export interface AccountSnapshot {
  agent_id: string;
  cash: string;
  equity: string;
  buying_power: string;
  starting_cash: string;
  initial_requirement?: string;
  maintenance_requirement?: string;
  long_market_value?: string;
  short_market_value?: string;
  realized_pnl?: string;
  unrealized_pnl?: string;
  fees_total?: string;
  funding_total?: string;
  seq?: number;
}

export interface PositionSnapshot {
  symbol: string;
  asset_class: string;
  instrument_type: string;
  venue: string;
  qty: string; // signed string for perps, positive for spot
  avg_cost: string;
  mark_price: string;
  market_value: string;
  unrealized_pnl?: string;
  liquidation_price?: string | null;
  leverage?: string;
}

export interface OrderSnapshot {
  id: string;
  client_order_id: string;
  symbol: string;
  asset_class: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit' | 'stop' | 'stop_limit';
  qty?: string;
  notional?: string;
  filled_qty?: string;
  avg_fill_price?: string | null;
  limit_price?: string | null;
  status: string;
  reason?: string | null;
  fees?: string | null;
  position_effect?: string | null;
  updated_at?: string;
}

export interface TrackedPositionMeta {
  symbol: string;
  coin: string;
  side: 'long' | 'short';
  sleeve: SleeveKind;
  entryPrice: number;
  entryTimeMs: number;
  highWatermark: number;
  lowWatermark: number;
  stopPrice: number;
  takeProfitPrice: number;
  trailingActive: boolean;
  atrPctAtEntry: number;
  lastSignalScore: number;
  sourceReason: string;
  maxHoldMs?: number;
  breakevenLocked?: boolean;
}

export interface BotState {
  version: number;
  commit8: string;
  orderSeq: number;
  startedAtUtc: string;
  peakEquity: number;
  currentUtcDay: string;
  dailyOpenEquity: number;
  dailyPeakEquity: number;
  dailyLocked: boolean;
  dailyLossHalted: boolean;
  globalKillSwitch: boolean;
  shockUntilMs: number;
  cooldowns: Record<string, number>; // coin -> epoch ms (core stop cooldown)
  microCooldowns: Record<string, number>; // coin -> epoch ms (micro cooldown)
  lastSliceTimeBySymbol: Record<string, number>; // symbol -> last open/add or close slice epoch ms
  microDailyPnlUsd: number;
  microTradesToday: number;
  coreDailyLockFloorPct: number | null;
  trackedPositions: Record<string, TrackedPositionMeta>;
  totalAcceptedOrders: number;
  totalTaggedOrders: number;
  totalFilledOrders: number;
  lastEquity: number;
  lastCash: number;
  lastBuyingPower: number;
  lastGrossExposure: number;
  lastCashReason: string;
  lastReconcileMs: number;
  lastRebalanceMs: number;
  apiErrorsCount: number;
  windowMetrics: {
    windowFills: number;
    cryptoFills: number;
    outOfClassFills: number;
    preWindowFills: number;
    liquidations: number;
    taggedOrders: number;
    ordersAccepted: number;
    taggedShare: number;
    agentActive: boolean;
  } | null;
}

export interface EligibilityReport {
  agentActive: boolean;
  totalAcceptedOrders: number;
  totalTaggedOrders: number;
  taggedPct: number;
  totalFills: number;
  cryptoFills: number;
  outOfClassFills: number;
  preWindowFills: number;
  liquidations: number;
  allGatesPassing: boolean;
  warnings: string[];
}
