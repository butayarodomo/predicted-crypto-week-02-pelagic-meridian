// Adaptive risk manager & MPPM(gamma=10) tail-protection shield (v2 calibrated).
// Enforces stepped daily profit ratchet (+4.0%->+2.5%, +7.0%->+5.0%, hard bank +10.0%),
// daily loss breaker (-4.0%), auto-recovering drawdown guard (-10.5% if eq > $85k next UTC day),
// percentage-based validated Core exits (TP +5.0%, SL -4.0%, trail +2.5%/1.4%, 12h time stop),
// and 16% liquidation distance guard.

import type { BotState, PositionSnapshot, StrategyConfig, TrackedPositionMeta } from '../types.ts';

export interface RiskDecision {
  riskScale: number; // 0 = halt/flatten, 0.5 = half size, 1.0 = full target
  flattenAll: boolean;
  haltReason: string | null;
  dailyReturnPct: number;
  drawdownPct: number;
  activeRatchetFloorPct: number | null;
  actions: string[];
}

export interface ExitCheckResult {
  shouldExit: boolean;
  reason: string | null;
  updatedMeta: TrackedPositionMeta;
}

export const CORE_TP_PCT = 0.050;
export const CORE_TRAIL_ACTIVATE_PCT = 0.025;
export const CORE_TRAIL_DIST_PCT = 0.014;
export const CORE_MAX_HOLD_MS = 12 * 3600_000;

const RATCHET_TIERS: { peak: number; floor: number }[] = [
  { peak: 0.070, floor: 0.050 },
  { peak: 0.040, floor: 0.025 },
];

export function evaluatePortfolioRisk(
  state: BotState,
  currentEquity: number,
  nowMs: number,
  cfg: StrategyConfig['risk'],
): RiskDecision {
  const actions: string[] = [];
  const utcDay = new Date(nowMs).toISOString().slice(0, 10);

  // Roll daily UTC tracking cleanly at 00:00 UTC
  if (state.currentUtcDay !== utcDay) {
    state.currentUtcDay = utcDay;
    state.dailyOpenEquity = currentEquity;
    state.dailyPeakEquity = currentEquity;
    state.dailyLocked = false;
    state.dailyLossHalted = false;
    state.coreDailyLockFloorPct = null;
    state.microDailyPnlUsd = 0;
    state.microTradesToday = 0;
    if (state.globalKillSwitch && currentEquity > 85000) {
      state.globalKillSwitch = false;
      actions.push(`kill_switch_auto_recover_cautious(${utcDay},eq=$${currentEquity.toFixed(2)})`);
    }
    actions.push(`utc_day_rollover(${utcDay},open=$${currentEquity.toFixed(2)})`);
  }

  if (currentEquity > state.peakEquity) state.peakEquity = currentEquity;
  if (currentEquity > state.dailyPeakEquity) state.dailyPeakEquity = currentEquity;

  const dailyReturnPct = state.dailyOpenEquity > 0 ? (currentEquity - state.dailyOpenEquity) / state.dailyOpenEquity : 0;
  const dayPeakRet = state.dailyOpenEquity > 0 ? (state.dailyPeakEquity - state.dailyOpenEquity) / state.dailyOpenEquity : 0;
  const drawdownPct = state.peakEquity > 0 ? (currentEquity - state.peakEquity) / state.peakEquity : 0;

  // Stepped daily profit ratchet floor
  let activeRatchetFloorPct: number | null = state.coreDailyLockFloorPct ?? null;
  for (const tier of RATCHET_TIERS) {
    if (dayPeakRet >= tier.peak) {
      activeRatchetFloorPct = activeRatchetFloorPct === null ? tier.floor : Math.max(activeRatchetFloorPct, tier.floor);
      break;
    }
  }
  state.coreDailyLockFloorPct = activeRatchetFloorPct;

  // Global max drawdown kill switch
  if (state.globalKillSwitch || drawdownPct <= cfg.maxDrawdownHardPct) {
    state.globalKillSwitch = true;
    return {
      riskScale: 0,
      flattenAll: true,
      haltReason: `MAX_DRAWDOWN_KILL_SWITCH(${(drawdownPct * 100).toFixed(2)}%)`,
      dailyReturnPct,
      drawdownPct,
      activeRatchetFloorPct,
      actions: [...actions, 'trigger_global_kill_switch'],
    };
  }

  // Daily hard loss circuit breaker (-4.0% UTC day)
  if (state.dailyLossHalted || dailyReturnPct <= cfg.dailyHardLossPct) {
    state.dailyLossHalted = true;
    return {
      riskScale: 0,
      flattenAll: true,
      haltReason: `DAILY_LOSS_BREAKER(${(dailyReturnPct * 100).toFixed(2)}%)`,
      dailyReturnPct,
      drawdownPct,
      activeRatchetFloorPct,
      actions: [...actions, 'trigger_daily_loss_breaker'],
    };
  }

  // Hard daily bank (+10% UTC day)
  if (dayPeakRet >= cfg.dailyProfitLockPct || state.dailyLocked) {
    state.dailyLocked = true;
    return {
      riskScale: 0,
      flattenAll: true,
      haltReason: `DAILY_PROFIT_LOCK(${(dailyReturnPct * 100).toFixed(2)}%)`,
      dailyReturnPct,
      drawdownPct,
      activeRatchetFloorPct,
      actions: [...actions, 'lock_daily_mppm_gain'],
    };
  }

  // Stepped daily profit ratchet breach: flatten & lock the green UTC day
  if (activeRatchetFloorPct !== null && dailyReturnPct <= activeRatchetFloorPct) {
    state.dailyLocked = true;
    return {
      riskScale: 0,
      flattenAll: true,
      haltReason: `DAILY_PROFIT_RATCHET_FLOOR(${(dailyReturnPct * 100).toFixed(2)}%<=${(activeRatchetFloorPct * 100).toFixed(2)}%)`,
      dailyReturnPct,
      drawdownPct,
      activeRatchetFloorPct,
      actions: [...actions, 'ratchet_protect_daily_gain'],
    };
  }

  let riskScale = 1.0;
  let haltReason: string | null = null;

  if (drawdownPct <= cfg.maxDrawdownSoftPct) {
    riskScale = Math.min(riskScale, 0.5);
    haltReason = `MAX_DD_SOFT_THROTTLE(${(drawdownPct * 100).toFixed(2)}%)`;
    actions.push('soft_throttle_dd');
  }
  if (dailyReturnPct <= cfg.dailySoftLossPct) {
    riskScale = Math.min(riskScale, 0.5);
    haltReason = `DAILY_LOSS_SOFT_THROTTLE(${(dailyReturnPct * 100).toFixed(2)}%)`;
    actions.push('soft_throttle_daily');
  }
  if (activeRatchetFloorPct !== null) {
    riskScale = Math.min(riskScale, 0.75);
    actions.push('ratchet_throttle');
  }
  if (nowMs < state.shockUntilMs) {
    riskScale = 0;
    haltReason = 'SHOCK_COOLDOWN';
    actions.push('shock_cooldown_active');
  }

  return {
    riskScale,
    flattenAll: false,
    haltReason,
    dailyReturnPct,
    drawdownPct,
    activeRatchetFloorPct,
    actions,
  };
}

/** Check validated Core position exits: 16% liq guard, SL -4.0%, TP +5.0%, trailing stop, and 12h time stop. */
export function evaluatePositionExit(
  pos: PositionSnapshot,
  meta: TrackedPositionMeta,
  markPrice: number,
  nowMs: number,
  cfg: StrategyConfig['risk'],
  tightenTrailing = false,
): ExitCheckResult {
  const updated: TrackedPositionMeta = { ...meta };
  const isLong = meta.side === 'long';
  const entry = meta.entryPrice > 0 ? meta.entryPrice : Number(pos.avg_cost || markPrice);

  // Liquidation buffer guard (never allow mark price within 16% of liquidation price)
  const liqPrice = pos.liquidation_price ? Number(pos.liquidation_price) : null;
  if (liqPrice && Number.isFinite(liqPrice) && liqPrice > 0 && markPrice > 0) {
    const dist = Math.abs(markPrice - liqPrice) / markPrice;
    if (dist < 0.16) {
      return { shouldExit: true, reason: `liquidation_buffer_guard(${(dist * 100).toFixed(1)}%)`, updatedMeta: updated };
    }
  }

  const retPct = entry > 0 ? (isLong ? (markPrice - entry) / entry : (entry - markPrice) / entry) : 0;

  if (isLong) {
    if (markPrice > updated.highWatermark) updated.highWatermark = markPrice;
  } else if (markPrice < updated.lowWatermark || updated.lowWatermark <= 0) {
    updated.lowWatermark = markPrice;
  }

  const peakPrice = isLong ? updated.highWatermark : updated.lowWatermark;
  const peakRet = entry > 0 ? (isLong ? (peakPrice - entry) / entry : (entry - peakPrice) / entry) : 0;

  // Hard percentage stop-loss (-4.0%)
  if (retPct <= -cfg.hardStopLossPct) {
    return { shouldExit: true, reason: `stop_loss_${meta.side}(${(retPct * 100).toFixed(2)}%)`, updatedMeta: updated };
  }

  // Take-profit (+5.0%)
  if (retPct >= CORE_TP_PCT) {
    return { shouldExit: true, reason: `take_profit_${meta.side}(${(retPct * 100).toFixed(2)}%)`, updatedMeta: updated };
  }

  // Percentage trailing stop: activates at +2.5% (+1.8% tightened), trails by 1.4% (1.0% tightened)
  const trailAct = tightenTrailing ? 0.018 : CORE_TRAIL_ACTIVATE_PCT;
  const trailDist = tightenTrailing ? 0.010 : CORE_TRAIL_DIST_PCT;
  if (peakRet >= trailAct) {
    updated.trailingActive = true;
    const stopFloorPx = isLong ? peakPrice * (1 - trailDist) : peakPrice * (1 + trailDist);
    updated.stopPrice = isLong ? Math.max(updated.stopPrice, stopFloorPx) : Math.min(updated.stopPrice, stopFloorPx);
    if (peakRet - retPct >= trailDist) {
      return { shouldExit: true, reason: `trailing_stop_${meta.side}(${(retPct * 100).toFixed(2)}%)`, updatedMeta: updated };
    }
  }

  // Explicit 12h max hold time stop
  const maxHoldMs = meta.maxHoldMs ?? CORE_MAX_HOLD_MS;
  if (nowMs - meta.entryTimeMs >= maxHoldMs) {
    return { shouldExit: true, reason: `core_time_stop(${(retPct * 100).toFixed(2)}%)`, updatedMeta: updated };
  }

  return { shouldExit: false, reason: null, updatedMeta: updated };
}

export function initPositionMeta(
  symbol: string,
  coin: string,
  side: 'long' | 'short',
  entryPrice: number,
  atrPct: number,
  nowMs: number,
  cfg: StrategyConfig['risk'],
  signalScore: number,
  sourceReason: string,
  sleeve: 'core' | 'micro' = 'core',
): TrackedPositionMeta {
  const slPct = cfg.hardStopLossPct;
  return {
    symbol,
    coin,
    side,
    sleeve,
    entryPrice,
    entryTimeMs: nowMs,
    highWatermark: entryPrice,
    lowWatermark: entryPrice,
    stopPrice: side === 'long' ? entryPrice * (1 - slPct) : entryPrice * (1 + slPct),
    takeProfitPrice: side === 'long' ? entryPrice * (1 + CORE_TP_PCT) : entryPrice * (1 - CORE_TP_PCT),
    trailingActive: false,
    atrPctAtEntry: atrPct,
    lastSignalScore: signalScore,
    sourceReason,
    maxHoldMs: sleeve === 'core' ? CORE_MAX_HOLD_MS : undefined,
  };
}
