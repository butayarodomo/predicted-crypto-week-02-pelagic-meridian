// Adaptive risk manager & MPPM(gamma=10) tail-protection shield.
// Enforces daily loss breaker, max drawdown breaker, daily profit ratchet,
// ATR stop-loss / take-profit / trailing stop, and liquidation buffer protection.

import type { BotState, PositionSnapshot, StrategyConfig, TrackedPositionMeta } from '../types.ts';

export interface RiskDecision {
  riskScale: number; // 0 = halt/flatten, 0.5 = half size, 1.0 = full target
  flattenAll: boolean;
  haltReason: string | null;
  dailyReturnPct: number;
  drawdownPct: number;
  actions: string[];
}

export interface ExitCheckResult {
  shouldExit: boolean;
  reason: string | null;
  updatedMeta: TrackedPositionMeta;
}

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
    actions.push(`utc_day_rollover(${utcDay},open=$${currentEquity.toFixed(2)})`);
  }

  if (currentEquity > state.peakEquity) state.peakEquity = currentEquity;
  if (currentEquity > state.dailyPeakEquity) state.dailyPeakEquity = currentEquity;

  const dailyReturnPct = state.dailyOpenEquity > 0 ? (currentEquity - state.dailyOpenEquity) / state.dailyOpenEquity : 0;
  const drawdownPct = state.peakEquity > 0 ? (currentEquity - state.peakEquity) / state.peakEquity : 0;

  // Global emergency kill switch (max drawdown): flatten & enter conservative recovery halt
  // Wait until next UTC day before any re-entry is allowed, capped at reduced risk
  if (state.globalKillSwitch || drawdownPct <= cfg.maxDrawdownHardPct) {
    state.globalKillSwitch = true;
    return {
      riskScale: 0,
      flattenAll: true,
      haltReason: `MAX_DRAWDOWN_KILL_SWITCH(${(drawdownPct * 100).toFixed(2)}%)`,
      dailyReturnPct,
      drawdownPct,
      actions: [...actions, 'trigger_global_kill_switch'],
    };
  }

  // Daily hard loss circuit breaker (-2% UTC day)
  if (state.dailyLossHalted || dailyReturnPct <= cfg.dailyHardLossPct) {
    state.dailyLossHalted = true;
    return {
      riskScale: 0,
      flattenAll: true,
      haltReason: `DAILY_LOSS_BREAKER(${(dailyReturnPct * 100).toFixed(2)}%)`,
      dailyReturnPct,
      drawdownPct,
      actions: [...actions, 'trigger_daily_loss_breaker'],
    };
  }

  // Daily profit lock to protect positive UTC split inside MPPM(gamma=10)
  const dayPeakRet = state.dailyOpenEquity > 0 ? (state.dailyPeakEquity - state.dailyOpenEquity) / state.dailyOpenEquity : 0;
  if (dayPeakRet >= cfg.dailyProfitLockPct || state.dailyLocked) {
    state.dailyLocked = true;
    return {
      riskScale: 0,
      flattenAll: true,
      haltReason: `DAILY_PROFIT_LOCK(${(dailyReturnPct * 100).toFixed(2)}%)`,
      dailyReturnPct,
      drawdownPct,
      actions: [...actions, 'lock_daily_mppm_gain'],
    };
  }

  // Daily profit ratchet: if peak hit +2.2% and pulls back to +1.5%, bank the day
  if (dayPeakRet >= cfg.dailyProfitRatchetStartPct && dailyReturnPct <= cfg.dailyProfitRatchetFloorPct) {
    state.dailyLocked = true;
    return {
      riskScale: 0,
      flattenAll: true,
      haltReason: `DAILY_PROFIT_RATCHET_PROTECTED(${(dailyReturnPct * 100).toFixed(2)}%)`,
      dailyReturnPct,
      drawdownPct,
      actions: [...actions, 'ratchet_protect_daily_gain'],
    };
  }

  // Soft throttling regimes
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
  if (dayPeakRet >= cfg.dailyProfitRatchetStartPct) {
    // Tighten risk down while riding winner
    riskScale = Math.min(riskScale, 0.65);
    actions.push('ratchet_half_throttle');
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
    actions,
  };
}

/** Check position stop-loss, take-profit, trailing stop, and liquidation buffer. */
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
  const atrAbs = Math.max(entry * 0.005, entry * (meta.atrPctAtEntry || 0.015));

  // Liquidation buffer guard (never allow mark price within 12% of liquidation price)
  const liqPrice = pos.liquidation_price ? Number(pos.liquidation_price) : null;
  if (liqPrice && Number.isFinite(liqPrice) && liqPrice > 0 && markPrice > 0) {
    const dist = Math.abs(markPrice - liqPrice) / markPrice;
    if (dist < 0.12) {
      return { shouldExit: true, reason: `liquidation_buffer_guard(${(dist * 100).toFixed(1)}%)`, updatedMeta: updated };
    }
  }

  if (isLong) {
    if (markPrice > updated.highWatermark) updated.highWatermark = markPrice;
    const gain = markPrice - entry;
    const trailAct = tightenTrailing ? atrAbs * 0.7 : atrAbs * cfg.trailingActivationAtrMult;
    const trailDist = tightenTrailing ? atrAbs * 0.85 : atrAbs * cfg.trailingDistanceAtrMult;
    if (gain >= trailAct) {
      updated.trailingActive = true;
      const newStop = Math.max(updated.stopPrice, updated.highWatermark - trailDist);
      updated.stopPrice = newStop;
    }
    if (markPrice <= updated.stopPrice) {
      return { shouldExit: true, reason: updated.trailingActive ? 'trailing_stop_long' : 'stop_loss_long', updatedMeta: updated };
    }
    if (markPrice >= updated.takeProfitPrice) {
      return { shouldExit: true, reason: 'take_profit_long', updatedMeta: updated };
    }
  } else {
    if (markPrice < updated.lowWatermark || updated.lowWatermark <= 0) updated.lowWatermark = markPrice;
    const gain = entry - markPrice;
    const trailAct = tightenTrailing ? atrAbs * 0.7 : atrAbs * cfg.trailingActivationAtrMult;
    const trailDist = tightenTrailing ? atrAbs * 0.85 : atrAbs * cfg.trailingDistanceAtrMult;
    if (gain >= trailAct) {
      updated.trailingActive = true;
      const newStop = Math.min(updated.stopPrice, updated.lowWatermark + trailDist);
      updated.stopPrice = newStop;
    }
    if (markPrice >= updated.stopPrice) {
      return { shouldExit: true, reason: updated.trailingActive ? 'trailing_stop_short' : 'stop_loss_short', updatedMeta: updated };
    }
    if (markPrice <= updated.takeProfitPrice) {
      return { shouldExit: true, reason: 'take_profit_short', updatedMeta: updated };
    }
  }

  // Hard percentage emergency stop regardless of ATR
  const retPct = isLong ? (markPrice - entry) / entry : (entry - markPrice) / entry;
  if (retPct <= -cfg.hardStopLossPct) {
    return { shouldExit: true, reason: `hard_stop(${(retPct * 100).toFixed(2)}%)`, updatedMeta: updated };
  }

  void nowMs;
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
): TrackedPositionMeta {
  const stopDist = Math.min(entryPrice * cfg.hardStopLossPct, entryPrice * Math.max(0.008, atrPct) * cfg.stopLossAtrMult);
  const tpDist = entryPrice * Math.max(0.015, atrPct) * cfg.takeProfitAtrMult;
  return {
    symbol,
    coin,
    side,
    entryPrice,
    entryTimeMs: nowMs,
    highWatermark: entryPrice,
    lowWatermark: entryPrice,
    stopPrice: side === 'long' ? entryPrice - stopDist : entryPrice + stopDist,
    takeProfitPrice: side === 'long' ? entryPrice + tpDist : entryPrice - tpDist,
    trailingActive: false,
    atrPctAtEntry: atrPct,
    lastSignalScore: signalScore,
    sourceReason,
  };
}
