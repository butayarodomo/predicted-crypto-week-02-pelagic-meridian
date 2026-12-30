// Sleeve B — Intraday 5m/15m Micro-Trade Engine across all 11 Hyperliquid perpetuals.
// Strictly non-overlapping with Sleeve A core symbols, fee-gated (>4x 9 bps round-trip Hyperliquid fee),
// with causal setups (trend pullback, breakout burst, snap reversion) and disciplined breakeven+trail exits.

import { computeMicroIndicators } from '../signals/indicators.ts';
import type {
  AssetMarketSnapshot,
  IndicatorSnapshot,
  MicroIndicatorSnapshot,
  MicroSignal,
  MicroTradeConfig,
  PositionSnapshot,
  RegimeState,
  TrackedPositionMeta,
} from '../types.ts';

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export interface MicroExitResult {
  shouldExit: boolean;
  reason: string | null;
  updatedMeta: TrackedPositionMeta;
}

/** Scan all eligible non-core perpetuals for causal 5m/15m micro-trade setups. */
export function scanMicroSignals(params: {
  snapshots: Map<string, AssetMarketSnapshot>;
  indicators1h: Record<string, IndicatorSnapshot>;
  regime: RegimeState;
  microCfg: MicroTradeConfig;
  excludedCoins: Set<string>;
  cooldownCoins: Set<string>;
  equity: number;
  maxSingleOrderPct: number;
  availableMicroGrossPct: number;
}): MicroSignal[] {
  const {
    snapshots,
    indicators1h,
    regime,
    microCfg,
    excludedCoins,
    cooldownCoins,
    equity,
    maxSingleOrderPct,
    availableMicroGrossPct,
  } = params;

  if (!microCfg.enabled || regime.kind === 'SHOCK' || equity <= 0 || availableMicroGrossPct <= 0.05) {
    return [];
  }

  const candidates: MicroSignal[] = [];

  for (const [coin, snap] of snapshots.entries()) {
    if (excludedCoins.has(coin) || cooldownCoins.has(coin) || coin === 'PAXG') continue;
    const perp = snap.perp;
    const ind1h = indicators1h[coin];
    if (!perp || snap.stale || !ind1h || snap.candles5m.length < 25) continue;

    // Liquidity, spread, and volatility gates (avoid fee drag on sleepy books)
    if (perp.dayVolumeUsd < 5_000_000) continue;
    if (perp.spreadBps > microCfg.maxSpreadBps) continue;

    const m = computeMicroIndicators(snap.candles5m, 2.0);
    if (!m || m.atr5mPct < microCfg.minAtr5mPct) continue;

    const expectedMovePct = Math.max(microCfg.minTpPct, microCfg.tpAtrMult * m.atr5mPct);
    const expectedMoveBps = expectedMovePct * 10000;
    if (expectedMoveBps < microCfg.minExpectedEdgeBps) continue;

    const imb = perp.bookImbalance;
    let chosen: { side: 'long' | 'short'; setup: MicroSignal['setup']; score: number; reasons: string[] } | null = null;

    // Setup 1: Trend Pullback Reclaim (aligned with 1h trend)
    const upTrend1h = ind1h.emaFast > ind1h.emaMid && ind1h.adx14 >= 18;
    const downTrend1h = ind1h.emaFast < ind1h.emaMid && ind1h.adx14 >= 18;
    if (
      upTrend1h &&
      (m.rsi9 <= 40 || m.bbZScore <= -0.9) &&
      m.isGreenCandle &&
      (m.price > m.ema5 || m.roc5m1 > 0.0005) &&
      imb >= -0.05
    ) {
      const score = clamp(0.62 + (40 - Math.min(40, m.rsi9)) / 60 + Math.max(0, imb) * 0.25, 0.55, 0.98);
      chosen = {
        side: 'long',
        setup: 'micro_trend_pullback',
        score,
        reasons: [`pb_long(rsi9=${m.rsi9.toFixed(0)},z=${m.bbZScore.toFixed(2)},imb=${imb.toFixed(2)})`],
      };
    } else if (
      downTrend1h &&
      (m.rsi9 >= 60 || m.bbZScore >= 0.9) &&
      m.isRedCandle &&
      (m.price < m.ema5 || m.roc5m1 < -0.0005) &&
      imb <= 0.05
    ) {
      const score = clamp(0.62 + (Math.max(60, m.rsi9) - 60) / 60 + Math.max(0, -imb) * 0.25, 0.55, 0.98);
      chosen = {
        side: 'short',
        setup: 'micro_trend_pullback',
        score,
        reasons: [`pb_short(rsi9=${m.rsi9.toFixed(0)},z=${m.bbZScore.toFixed(2)},imb=${imb.toFixed(2)})`],
      };
    }

    // Setup 2: Breakout Burst (5m close outside prior 12-bar range with volume & order-book tilt)
    if (!chosen) {
      if (m.price > m.high12 && m.volumeZ >= 1.2 && ind1h.roc15m4 > 0.002 && imb > 0.05 && m.rsi9 < 76) {
        const score = clamp(0.58 + Math.min(0.25, (m.volumeZ - 1.0) * 0.1) + Math.min(0.15, imb * 0.4), 0.55, 0.96);
        chosen = {
          side: 'long',
          setup: 'micro_breakout_burst',
          score,
          reasons: [`brk_long(volZ=${m.volumeZ.toFixed(1)},r15=${(ind1h.roc15m4 * 100).toFixed(2)}%,imb=${imb.toFixed(2)})`],
        };
      } else if (m.price < m.low12 && m.volumeZ >= 1.2 && ind1h.roc15m4 < -0.002 && imb < -0.05 && m.rsi9 > 24) {
        const score = clamp(0.58 + Math.min(0.25, (m.volumeZ - 1.0) * 0.1) + Math.min(0.15, -imb * 0.4), 0.55, 0.96);
        chosen = {
          side: 'short',
          setup: 'micro_breakout_burst',
          score,
          reasons: [`brk_short(volZ=${m.volumeZ.toFixed(1)},r15=${(ind1h.roc15m4 * 100).toFixed(2)}%,imb=${imb.toFixed(2)})`],
        };
      }
    }

    // Setup 3: Snap Reversion (extreme 5m spike/flush rejection wick)
    if (!chosen) {
      if (m.rsi9 >= 78 && m.bbZScore >= 2.1 && m.upperWickRatio >= 0.30 && imb <= 0.05) {
        const score = clamp(0.60 + (m.bbZScore - 2.0) * 0.18 + m.upperWickRatio * 0.2, 0.55, 0.95);
        chosen = {
          side: 'short',
          setup: 'micro_snap_reversion',
          score,
          reasons: [`snap_short(rsi9=${m.rsi9.toFixed(0)},z=${m.bbZScore.toFixed(2)},uWick=${(m.upperWickRatio * 100).toFixed(0)}%)`],
        };
      } else if (m.rsi9 <= 22 && m.bbZScore <= -2.1 && m.lowerWickRatio >= 0.30 && imb >= -0.05) {
        const score = clamp(0.60 + (-m.bbZScore - 2.0) * 0.18 + m.lowerWickRatio * 0.2, 0.55, 0.95);
        chosen = {
          side: 'long',
          setup: 'micro_snap_reversion',
          score,
          reasons: [`snap_long(rsi9=${m.rsi9.toFixed(0)},z=${m.bbZScore.toFixed(2)},lWick=${(m.lowerWickRatio * 100).toFixed(0)}%)`],
        };
      }
    }

    if (!chosen) continue;

    // Risk-reward discipline: enforce tpPct / slPct >= 1.35
    let slPct = Math.max(microCfg.minSlPct, microCfg.slAtrMult * m.atr5mPct);
    let tpPct = Math.max(microCfg.minTpPct, microCfg.tpAtrMult * m.atr5mPct);
    if (tpPct / slPct < 1.35) {
      tpPct = slPct * 1.35;
    }

    const clipW = Math.min(microCfg.clipEquityPct, maxSingleOrderPct, availableMicroGrossPct, 0.22);
    if (clipW < 0.05) continue;

    candidates.push({
      coin,
      symbol: perp.symbol,
      side: chosen.side,
      setup: chosen.setup,
      score: chosen.score,
      atr5mPct: m.atr5mPct,
      expectedMovePct: tpPct,
      targetWeight: clipW,
      stopPct: slPct,
      tpPct,
      reasons: chosen.reasons,
    });
  }

  candidates.sort((a, b) => b.score * b.expectedMovePct - a.score * a.expectedMovePct);
  return candidates;
}

/** Initialize metadata for a freshly entered micro-trade position. */
export function initMicroPositionMeta(
  signal: MicroSignal,
  fillPrice: number,
  nowMs: number,
  microCfg: MicroTradeConfig,
): TrackedPositionMeta {
  const stopDist = fillPrice * signal.stopPct;
  const tpDist = fillPrice * signal.tpPct;
  return {
    symbol: signal.symbol,
    coin: signal.coin,
    side: signal.side,
    sleeve: 'micro',
    entryPrice: fillPrice,
    entryTimeMs: nowMs,
    highWatermark: fillPrice,
    lowWatermark: fillPrice,
    stopPrice: signal.side === 'long' ? fillPrice - stopDist : fillPrice + stopDist,
    takeProfitPrice: signal.side === 'long' ? fillPrice + tpDist : fillPrice - tpDist,
    trailingActive: false,
    breakevenLocked: false,
    atrPctAtEntry: signal.atr5mPct,
    lastSignalScore: signal.score,
    sourceReason: `${signal.setup}:${signal.reasons.join('|')}`,
    maxHoldMs: microCfg.maxHoldMinutes * 60_000,
  };
}

/** Evaluate exits for an active Sleeve B micro-trade (TP, SL, breakeven+trail, EMA5 exhaustion, time stop). */
export function evaluateMicroExit(
  pos: PositionSnapshot,
  meta: TrackedPositionMeta,
  markPrice: number,
  microInd: MicroIndicatorSnapshot | null,
  nowMs: number,
  microCfg: MicroTradeConfig,
): MicroExitResult {
  const updated: TrackedPositionMeta = { ...meta };
  const isLong = meta.side === 'long';
  const entry = meta.entryPrice > 0 ? meta.entryPrice : Number(pos.avg_cost || markPrice);
  const atrAbs = Math.max(entry * 0.0018, entry * (microInd?.atr5mPct ?? meta.atrPctAtEntry ?? 0.0025));

  // Liquidation distance guard (16%)
  const liqPrice = pos.liquidation_price ? Number(pos.liquidation_price) : null;
  if (liqPrice && Number.isFinite(liqPrice) && liqPrice > 0 && markPrice > 0) {
    const dist = Math.abs(markPrice - liqPrice) / markPrice;
    if (dist < 0.16) {
      return { shouldExit: true, reason: `micro_liquidation_buffer(${(dist * 100).toFixed(1)}%)`, updatedMeta: updated };
    }
  }

  const pnlPct = isLong ? (markPrice - entry) / entry : (entry - markPrice) / entry;
  const maxHoldMs = meta.maxHoldMs ?? microCfg.maxHoldMinutes * 60_000;

  if (isLong) {
    if (markPrice > updated.highWatermark) updated.highWatermark = markPrice;
    if (pnlPct >= microCfg.trailActivatePct) {
      updated.trailingActive = true;
      updated.breakevenLocked = true;
      const beFloor = entry * 1.0012; // +12 bps covers 9 bps round-trip Hyperliquid taker fee + small gain
      const trailFloor = updated.highWatermark - atrAbs * microCfg.trailAtrMult;
      updated.stopPrice = Math.max(updated.stopPrice, beFloor, trailFloor);
    }
    if (markPrice >= updated.takeProfitPrice) {
      return { shouldExit: true, reason: `micro_take_profit(${(pnlPct * 100).toFixed(2)}%)`, updatedMeta: updated };
    }
    if (markPrice <= updated.stopPrice) {
      return {
        shouldExit: true,
        reason: updated.trailingActive
          ? `micro_trailing_stop(${(pnlPct * 100).toFixed(2)}%)`
          : `micro_stop_loss(${(pnlPct * 100).toFixed(2)}%)`,
        updatedMeta: updated,
      };
    }
    // 5m momentum exhaustion exit once green enough
    if (pnlPct >= 0.0045 && microInd && markPrice < microInd.ema5 && microInd.isRedCandle) {
      return { shouldExit: true, reason: `micro_ema5_exhaustion(${(pnlPct * 100).toFixed(2)}%)`, updatedMeta: updated };
    }
  } else {
    if (markPrice < updated.lowWatermark || updated.lowWatermark <= 0) updated.lowWatermark = markPrice;
    if (pnlPct >= microCfg.trailActivatePct) {
      updated.trailingActive = true;
      updated.breakevenLocked = true;
      const beCeil = entry * 0.9988; // +12 bps covers 9 bps round-trip fee
      const trailCeil = updated.lowWatermark + atrAbs * microCfg.trailAtrMult;
      updated.stopPrice = Math.min(updated.stopPrice, beCeil, trailCeil);
    }
    if (markPrice <= updated.takeProfitPrice) {
      return { shouldExit: true, reason: `micro_take_profit(${(pnlPct * 100).toFixed(2)}%)`, updatedMeta: updated };
    }
    if (markPrice >= updated.stopPrice) {
      return {
        shouldExit: true,
        reason: updated.trailingActive
          ? `micro_trailing_stop(${(pnlPct * 100).toFixed(2)}%)`
          : `micro_stop_loss(${(pnlPct * 100).toFixed(2)}%)`,
        updatedMeta: updated,
      };
    }
    if (pnlPct >= 0.0045 && microInd && markPrice > microInd.ema5 && microInd.isGreenCandle) {
      return { shouldExit: true, reason: `micro_ema5_exhaustion(${(pnlPct * 100).toFixed(2)}%)`, updatedMeta: updated };
    }
  }

  // Max hold time stop
  if (nowMs - meta.entryTimeMs >= maxHoldMs) {
    return { shouldExit: true, reason: `micro_time_stop(${(pnlPct * 100).toFixed(2)}%)`, updatedMeta: updated };
  }

  return { shouldExit: false, reason: null, updatedMeta: updated };
}
