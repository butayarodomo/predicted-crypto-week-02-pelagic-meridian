// Sleeve A — Event-Driven Both-Ways 24h Dislocation Turn Engine across all 11 Hyperliquid perps.
// Empirically validated on real 30d Hyperliquid 1h + funding data at exact 4.5 bps/side taker fees:
//   - SHORT ("both_ways_turn_short"): 24h rally >= +4.0%, 2h momentum stalled (<= +0.3%), 1h turned red (< 0).
//   - LONG  ("both_ways_turn_long"):  24h selloff <= -4.0%, 2h momentum stalled (>= -0.3%), 1h turned green (> 0).
//   - Otherwise flat (eliminates whipsaw noise & taker fee bleed).
// Positions opened by Sleeve A are held until dedicated TP/SL/trail/12h time-stop or opposite flip.

import type {
  AssetMarketSnapshot,
  IndicatorSnapshot,
  RegimeState,
  StrategyConfig,
  StrategySignal,
} from '../types.ts';

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function evaluateAssetSignal(
  snap: AssetMarketSnapshot,
  ind: IndicatorSnapshot,
  regime: RegimeState,
  cfg: StrategyConfig,
): StrategySignal {
  const reasons: string[] = [];
  const baseTicker = snap.perp ?? snap.spot;
  if (!baseTicker || snap.stale || !snap.perp) {
    return {
      coin: snap.coin,
      direction: 'flat',
      compositeScore: 0,
      confidence: 0,
      momentumScore: 0,
      meanReversionScore: 0,
      breakoutScore: 0,
      carryScore: 0,
      preferredSymbol: baseTicker?.symbol ?? `${snap.coin}-PERP.HYPERLIQUID`,
      preferredVenue: baseTicker?.venue ?? 'HYPERLIQUID',
      preferredType: 'perp',
      atrPct: ind.atrPct,
      spreadBps: baseTicker?.spreadBps ?? 99,
      fundingRatePerHour: snap.perp?.fundingRatePerHour ?? 0,
      expectedEdgeBps: 0,
      reasons: [snap.perp ? 'stale_or_divergent_data' : 'no_perp_contract'],
      eligible: false,
      rejectReason: snap.divergencePct > cfg.crossVenueDivergenceMaxPct ? 'cross_venue_divergence' : 'stale_or_no_perp',
    };
  }

  const perp = snap.perp;
  const dayVol = perp.dayVolumeUsd;
  const spreadBps = perp.spreadBps;
  if (dayVol < cfg.universe.minDayVolumeUsd || spreadBps > cfg.universe.maxSpreadBps) {
    return {
      coin: snap.coin,
      direction: 'flat',
      compositeScore: 0,
      confidence: 0,
      momentumScore: 0,
      meanReversionScore: 0,
      breakoutScore: 0,
      carryScore: 0,
      preferredSymbol: perp.symbol,
      preferredVenue: 'HYPERLIQUID',
      preferredType: 'perp',
      atrPct: ind.atrPct,
      spreadBps,
      fundingRatePerHour: perp.fundingRatePerHour,
      expectedEdgeBps: 0,
      reasons: [`illiquid_or_wide_spread(vol=$${(dayVol / 1e6).toFixed(2)}M,spread=${spreadBps.toFixed(1)}bps)`],
      eligible: false,
      rejectReason: 'liquidity_filter',
    };
  }

  if (regime.kind === 'SHOCK') {
    return {
      coin: snap.coin,
      direction: 'flat',
      compositeScore: 0,
      confidence: 0,
      momentumScore: 0,
      meanReversionScore: 0,
      breakoutScore: 0,
      carryScore: 0,
      preferredSymbol: perp.symbol,
      preferredVenue: 'HYPERLIQUID',
      preferredType: 'perp',
      atrPct: ind.atrPct,
      spreadBps,
      fundingRatePerHour: perp.fundingRatePerHour,
      expectedEdgeBps: 0,
      reasons: [`shock_regime_paused(${regime.shockReason ?? 'shock'})`],
      eligible: true,
    };
  }

  // Strictly causal 1h return calculations (r24, r2, r1)
  const closes = snap.candles1h.map((c) => c.close);
  const lastIdx = closes.length - 1;
  const r24 = Number.isFinite(ind.roc24h)
    ? ind.roc24h
    : lastIdx >= 24 && closes[lastIdx - 24] > 0
      ? closes[lastIdx] / closes[lastIdx - 24] - 1
      : 0;
  const r2 = lastIdx >= 2 && closes[lastIdx - 2] > 0 ? closes[lastIdx] / closes[lastIdx - 2] - 1 : ind.roc15m4;
  const r1 = lastIdx >= 1 && closes[lastIdx - 1] > 0 ? closes[lastIdx] / closes[lastIdx - 1] - 1 : ind.roc15m4;

  const fundHr = perp.fundingRatePerHour;
  const annFund = fundHr * 24 * 365;

  let direction: 'long' | 'short' | 'flat' = 'flat';
  let compositeScore = 0;

  if (r24 >= 0.040 && r2 <= 0.003 && r1 < 0 && cfg.strategy.allowPerpShorts) {
    if (annFund < -0.60) {
      reasons.push(`skip_extreme_neg_funding(${(annFund * 100).toFixed(1)}%yr)`);
    } else {
      direction = 'short';
      compositeScore = -clamp(0.45 + (r24 - 0.040) * 6, 0.45, 0.98);
      reasons.push(`both_ways_turn_short(r24=${(r24 * 100).toFixed(1)}%,r2=${(r2 * 100).toFixed(2)}%,r1=${(r1 * 100).toFixed(2)}%)`);
    }
  } else if (r24 <= -0.040 && r2 >= -0.003 && r1 > 0) {
    if (annFund > 0.60) {
      reasons.push(`skip_extreme_pos_funding(${(annFund * 100).toFixed(1)}%yr)`);
    } else {
      direction = 'long';
      compositeScore = clamp(0.45 + (-r24 - 0.040) * 6, 0.45, 0.98);
      reasons.push(`both_ways_turn_long(r24=${(r24 * 100).toFixed(1)}%,r2=${(r2 * 100).toFixed(2)}%,r1=${(r1 * 100).toFixed(2)}%)`);
    }
  }

  const expectedEdgeBps = direction !== 'flat' ? Math.abs(r24) * 10000 * 0.55 - spreadBps - 9.0 : 0;

  return {
    coin: snap.coin,
    direction,
    compositeScore,
    confidence: Math.abs(compositeScore),
    momentumScore: r1,
    meanReversionScore: compositeScore,
    breakoutScore: 0,
    carryScore: clamp(-annFund / 0.45, -1, 1),
    preferredSymbol: perp.symbol,
    preferredVenue: 'HYPERLIQUID',
    preferredType: 'perp',
    atrPct: ind.atrPct,
    spreadBps,
    fundingRatePerHour: fundHr,
    expectedEdgeBps,
    reasons,
    eligible: true,
  };
}
