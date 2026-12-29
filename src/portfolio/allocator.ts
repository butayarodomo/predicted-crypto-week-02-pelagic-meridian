// Full-capital beta-neutral 3L / 3S portfolio constructor (~96% gross utilization within platform caps).
// Allocates equal 16% legs across the 3 strongest long-reversion laggards and 3 strongest short-reversion spikes
// (48% long + 48% short = 96% gross, safely under predicted.gg's 25% order cap and 10% volume_cap).

import type {
  AssetMarketSnapshot,
  PortfolioPlan,
  RegimeState,
  StrategyConfig,
  StrategySignal,
  TargetAllocation,
} from '../types.ts';

export interface AllocatorInput {
  equity: number;
  signals: StrategySignal[];
  snapshots: Map<string, AssetMarketSnapshot>;
  regime: RegimeState;
  cfg: StrategyConfig;
  riskScale: number;
  haltReason?: string | null;
  cooldownCoins?: Set<string>;
}

export function buildPortfolioPlan(input: AllocatorInput): PortfolioPlan {
  const { equity, signals, snapshots, regime, cfg, riskScale, haltReason, cooldownCoins } = input;
  const now = Date.now();

  if (riskScale <= 0 || equity <= 0) {
    return {
      targets: [],
      totalTargetWeight: 0,
      expectedCashWeight: 1,
      cashReason: haltReason || 'RISK_ENGINE_HALT',
      regime,
      timestampMs: now,
    };
  }

  // Shock regime: rotate defensively to PAXG-USD spot or cash
  if (regime.kind === 'SHOCK') {
    const paxgSnap = snapshots.get(cfg.universe.defensiveSpotSymbol.replace(/-USD$/, ''));
    const targets: TargetAllocation[] = [];
    if (paxgSnap?.spot && !paxgSnap.stale && cfg.strategy.defensivePaxgAllocationPct > 0) {
      const w = Math.min(cfg.capital.maxSinglePositionPct, cfg.strategy.defensivePaxgAllocationPct * riskScale);
      targets.push({
        coin: paxgSnap.coin,
        symbol: paxgSnap.spot.symbol,
        venue: 'KRAKEN',
        instrumentType: 'spot',
        side: 'long',
        targetWeight: w,
        targetNotionalUsd: equity * w,
        estimatedPrice: paxgSnap.spot.price,
        riskUsd: equity * w * cfg.risk.hardStopLossPct,
        signalScore: 0.2,
        reasons: ['shock_defensive_gold_hedge'],
      });
    }
    const used = targets.reduce((a, t) => a + t.targetWeight, 0);
    return {
      targets,
      totalTargetWeight: used,
      expectedCashWeight: Math.max(0, 1 - used),
      cashReason: `SHOCK_REGIME(${regime.shockReason ?? 'extreme_move'})`,
      regime,
      timestampMs: now,
    };
  }

  // Eligible perp-tradable universe excluding defensive PAXG and cooldown coins
  const eligible = signals
    .filter((s) => s.eligible && !(cooldownCoins?.has(s.coin)) && s.coin !== 'PAXG' && snapshots.get(s.coin)?.perp)
    .sort((a, b) => b.compositeScore - a.compositeScore); // highest reversion score (biggest laggard) first

  const kPerSide = Math.max(1, Math.min(Math.floor(cfg.capital.maxOpenPositions / 2), Math.floor(eligible.length / 2)));
  if (kPerSide === 0) {
    return {
      targets: [],
      totalTargetWeight: 0,
      expectedCashWeight: 1,
      cashReason: haltReason || 'INSUFFICIENT_ELIGIBLE_COINS_FOR_BALANCED_BASKET',
      regime,
      timestampMs: now,
    };
  }

  const selectedLongs = eligible.slice(0, kPerSide);
  const selectedShorts = eligible.slice(-kPerSide).reverse();

  // Balanced gross utilization: 96% target (48% long / 48% short = 16% per leg for 3L/3S)
  const effectiveGross =
    Math.min(cfg.capital.maxGrossExposure, cfg.capital.targetUtilizationMax - cfg.capital.marginReservePct) * riskScale;
  const perLegW = Math.min(cfg.capital.maxSinglePositionPct * riskScale, effectiveGross / (2 * kPerSide));

  const buildLeg = (items: StrategySignal[], side: 'long' | 'short'): TargetAllocation[] => {
    const out: TargetAllocation[] = [];
    for (const s of items) {
      const snap = snapshots.get(s.coin);
      if (!snap) continue;
      // Shorts always on Hyperliquid Perp; Longs respect smart funding router (Spot if funding costly, else Perp)
      const instType: 'spot' | 'perp' = side === 'short' ? 'perp' : s.preferredType === 'spot' && snap.spot ? 'spot' : 'perp';
      const ticker = instType === 'spot' ? snap.spot : snap.perp;
      if (!ticker || ticker.price <= 0) continue;

      const relevantBook = instType === 'perp' ? ticker.totalShownBookUsd : ticker.topBookUsd;
      const volCapW = (Math.max(ticker.lastMinuteVolumeUsd, relevantBook) * cfg.capital.volumeCapShare) / equity;
      const finalW = volCapW > 0 ? Math.min(perLegW, volCapW) : perLegW;
      const notional = equity * finalW;
      if (notional < cfg.capital.minOrderNotionalUsd) continue;

      out.push({
        coin: s.coin,
        symbol: instType === 'spot' ? snap.spot!.symbol : snap.perp!.symbol,
        venue: instType === 'spot' ? 'KRAKEN' : 'HYPERLIQUID',
        instrumentType: instType,
        side,
        targetWeight: finalW,
        targetNotionalUsd: notional,
        estimatedPrice: ticker.price,
        riskUsd: notional * cfg.risk.hardStopLossPct,
        signalScore: s.compositeScore,
        reasons: s.reasons.length > 0 ? s.reasons : [side === 'long' ? 'cs12h_long_leg' : 'cs12h_short_leg'],
      });
    }
    return out;
  };

  // Deep-book full-capital allocation: prefer top reversion longs & shorts, falling back across the
  // eligible universe when thin-book coins are volume-capped so we reach ~85-96% beta-balanced utilization.
  const longPool = eligible.slice(0, Math.min(kPerSide + 2, Math.ceil(eligible.length / 2) + 1));
  const usedInLong = new Set(longPool.slice(0, kPerSide).map((s) => s.coin));
  const shortPool = eligible
    .filter((s) => !usedInLong.has(s.coin))
    .reverse()
    .slice(0, Math.min(kPerSide + 2, eligible.length));
  void selectedLongs;
  void selectedShorts;

  const pickedCoins = new Set<string>();
  const fillLegWithFallback = (pool: StrategySignal[], legTargetW: number, side: 'long' | 'short', maxSlots: number): TargetAllocation[] => {
    const out: TargetAllocation[] = [];
    let remaining = legTargetW;
    const hardSlotCap = Math.min(5, maxSlots + 2);
    for (let idx = 0; idx < pool.length; idx++) {
      if (out.length >= hardSlotCap || remaining < cfg.capital.minOrderNotionalUsd / equity) break;
      const s = pool[idx];
      if (pickedCoins.has(s.coin)) continue;
      const snap = snapshots.get(s.coin);
      if (!snap) continue;
      const instType: 'spot' | 'perp' = side === 'short' ? 'perp' : s.preferredType === 'spot' && snap.spot ? 'spot' : 'perp';
      const ticker = instType === 'spot' ? snap.spot : snap.perp;
      if (!ticker || ticker.price <= 0) continue;
      const relevantBook = instType === 'perp' ? ticker.totalShownBookUsd : ticker.topBookUsd;
      const volCapW = (Math.max(ticker.lastMinuteVolumeUsd, relevantBook) * cfg.capital.volumeCapShare) / equity;
      const slotsLeft = Math.max(1, maxSlots - out.length);
      const desiredW = Math.min(cfg.capital.maxSinglePositionPct * riskScale, remaining / slotsLeft);
      const finalW = volCapW > 0 ? Math.min(desiredW, volCapW) : desiredW;
      if (finalW * equity < cfg.capital.minOrderNotionalUsd) continue;
      pickedCoins.add(s.coin);
      out.push({
        coin: s.coin,
        symbol: instType === 'spot' ? snap.spot!.symbol : snap.perp!.symbol,
        venue: instType === 'spot' ? 'KRAKEN' : 'HYPERLIQUID',
        instrumentType: instType,
        side,
        targetWeight: finalW,
        targetNotionalUsd: equity * finalW,
        estimatedPrice: ticker.price,
        riskUsd: equity * finalW * cfg.risk.hardStopLossPct,
        signalScore: s.compositeScore,
        reasons: s.reasons.length > 0 ? s.reasons : [side === 'long' ? 'cs12h_long_leg' : 'cs12h_short_leg'],
      });
      remaining -= finalW;
      if (out.length >= maxSlots && remaining < 0.08) break;
    }
    return out;
  };

  void buildLeg;
  const targets = [
    ...fillLegWithFallback(longPool, effectiveGross * 0.5, 'long', kPerSide),
    ...fillLegWithFallback(shortPool, effectiveGross * 0.5, 'short', kPerSide),
  ];
  let totalW = targets.reduce((a, t) => a + t.targetWeight, 0);
  if (totalW > cfg.capital.maxGrossExposure) {
    const scale = cfg.capital.maxGrossExposure / totalW;
    for (const t of targets) {
      t.targetWeight *= scale;
      t.targetNotionalUsd *= scale;
      t.riskUsd *= scale;
    }
    totalW = targets.reduce((a, t) => a + t.targetWeight, 0);
  }

  let cashReason = 'FULLY_DEPLOYED_BETA_NEUTRAL';
  if (totalW < cfg.capital.targetUtilizationMin) {
    if (haltReason) cashReason = haltReason;
    else if (riskScale < 1) cashReason = `RISK_THROTTLED(${(riskScale * 100).toFixed(0)}%)`;
    else cashReason = 'PLATFORM_CAP_AND_MARGIN_RESERVE';
  }

  return {
    targets,
    totalTargetWeight: totalW,
    expectedCashWeight: Math.max(0, 1 - totalW),
    cashReason,
    regime,
    timestampMs: now,
  };
}
