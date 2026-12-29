// Market regime classifier: TRENDING_UP, TRENDING_DOWN, RANGING, HIGH_VOL, SHOCK.

import type { IndicatorSnapshot, RegimeState, StrategyConfig } from '../types.ts';

function median(values: number[]): number {
  if (values.length === 0) return 0.5;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

export function classifyRegime(
  indicatorsByCoin: Record<string, IndicatorSnapshot>,
  cfg: StrategyConfig['regime'],
): RegimeState {
  const coins = Object.keys(indicatorsByCoin);
  if (coins.length === 0) {
    return {
      kind: 'RANGING',
      btcAdx: 20,
      ethAdx: 20,
      breadthUpPct: 0.5,
      medianVolPctile: 0.5,
      shockDetected: false,
      shockReason: null,
      confidence: 0.3,
    };
  }

  const btc = indicatorsByCoin['BTC'];
  const eth = indicatorsByCoin['ETH'];
  const btcAdx = btc?.adx14 ?? 20;
  const ethAdx = eth?.adx14 ?? 20;
  const volPctiles = coins.map((c) => indicatorsByCoin[c].realizedVolPctile);
  const medianVolPctile = median(volPctiles);

  let upCount = 0;
  let downCount = 0;
  let shockReason: string | null = null;
  for (const c of coins) {
    const ind = indicatorsByCoin[c];
    if (ind.price > ind.emaMid && ind.emaFast >= ind.emaMid) upCount++;
    else if (ind.price < ind.emaMid && ind.emaFast <= ind.emaMid) downCount++;
    if ((c === 'BTC' || c === 'ETH' || c === 'SOL')) {
      if (Math.abs(ind.roc15m4) >= cfg.shockReturnPct15m) {
        shockReason = `${c} 15m/1h shock move ${(ind.roc15m4 * 100).toFixed(2)}%`;
      } else if (ind.prevBarRangeAtr >= cfg.shockBarAtrMult * 1.4) {
        shockReason = `${c} extreme bar range ${ind.prevBarRangeAtr.toFixed(2)}x ATR`;
      }
    }
  }

  const breadthUpPct = upCount / coins.length;
  const breadthDownPct = downCount / coins.length;
  const avgCoreAdx = btc && eth ? (btcAdx + ethAdx) / 2 : (btcAdx || ethAdx);

  if (shockReason) {
    return {
      kind: 'SHOCK',
      btcAdx,
      ethAdx,
      breadthUpPct,
      medianVolPctile,
      shockDetected: true,
      shockReason,
      confidence: 0.9,
    };
  }

  if (medianVolPctile >= cfg.highVolPercentile) {
    return {
      kind: 'HIGH_VOL',
      btcAdx,
      ethAdx,
      breadthUpPct,
      medianVolPctile,
      shockDetected: false,
      shockReason: null,
      confidence: 0.78,
    };
  }

  if (avgCoreAdx >= cfg.trendAdxThreshold) {
    if (breadthUpPct >= 0.60 || (btc && btc.emaFast > btc.emaMid && btc.plusDi > btc.minusDi && breadthUpPct >= 0.45)) {
      return {
        kind: 'TRENDING_UP',
        btcAdx,
        ethAdx,
        breadthUpPct,
        medianVolPctile,
        shockDetected: false,
        shockReason: null,
        confidence: Math.min(0.95, 0.55 + (avgCoreAdx - cfg.trendAdxThreshold) / 30),
      };
    }
    if (breadthDownPct >= 0.60 || (btc && btc.emaFast < btc.emaMid && btc.minusDi > btc.plusDi && breadthDownPct >= 0.45)) {
      return {
        kind: 'TRENDING_DOWN',
        btcAdx,
        ethAdx,
        breadthUpPct,
        medianVolPctile,
        shockDetected: false,
        shockReason: null,
        confidence: Math.min(0.95, 0.55 + (avgCoreAdx - cfg.trendAdxThreshold) / 30),
      };
    }
  }

  return {
    kind: 'RANGING',
    btcAdx,
    ethAdx,
    breadthUpPct,
    medianVolPctile,
    shockDetected: false,
    shockReason: null,
    confidence: Math.max(0.45, 0.80 - Math.max(0, avgCoreAdx - 16) / 30),
  };
}
