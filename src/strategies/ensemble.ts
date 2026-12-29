// Beta-neutral cross-sectional 12h dislocation reversion ensemble (empirically validated IS + OOS + 2x fees).
// Primary signal (0.85 weight): negative relative 12h return vs universe median (scaled cleanly).
// Secondary signal (0.15 weight): gentle Hyperliquid funding-carry tilt (short crowded longs / long negative funding).
// SHOCK regime halts new directional risk and rotates defensively to PAXG-USD / cash.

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
  if (!baseTicker || snap.stale) {
    return {
      coin: snap.coin,
      direction: 'flat',
      compositeScore: 0,
      confidence: 0,
      momentumScore: 0,
      meanReversionScore: 0,
      breakoutScore: 0,
      carryScore: 0,
      preferredSymbol: baseTicker?.symbol ?? `${snap.coin}-USD`,
      preferredVenue: baseTicker?.venue ?? 'KRAKEN',
      preferredType: baseTicker?.instrumentType ?? 'spot',
      atrPct: ind.atrPct,
      spreadBps: baseTicker?.spreadBps ?? 99,
      fundingRatePerHour: snap.perp?.fundingRatePerHour ?? 0,
      expectedEdgeBps: 0,
      reasons: ['stale_or_divergent_data'],
      eligible: false,
      rejectReason: snap.divergencePct > cfg.crossVenueDivergenceMaxPct ? 'cross_venue_divergence' : 'stale_data',
    };
  }

  // Liquidity & spread gates
  const dayVol = Math.max(snap.perp?.dayVolumeUsd ?? 0, snap.spot?.dayVolumeUsd ?? 0);
  const spreadBps = Math.min(snap.perp?.spreadBps ?? 999, snap.spot?.spreadBps ?? 999);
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
      preferredSymbol: baseTicker.symbol,
      preferredVenue: baseTicker.venue,
      preferredType: baseTicker.instrumentType,
      atrPct: ind.atrPct,
      spreadBps,
      fundingRatePerHour: snap.perp?.fundingRatePerHour ?? 0,
      expectedEdgeBps: 0,
      reasons: [`illiquid_or_wide_spread(vol=$${(dayVol / 1e6).toFixed(2)}M,spread=${spreadBps.toFixed(1)}bps)`],
      eligible: false,
      rejectReason: 'liquidity_filter',
    };
  }

  // --- Primary: Cross-Sectional 12h Dislocation Reversion (-1..+1) ---
  // Negative relativeStrength12h (underperformer over last 12h) -> positive long reversion score
  // Positive relativeStrength12h (outperformer over last 12h) -> negative short reversion score
  const rel12 = Number.isFinite(ind.relativeStrength12h) ? ind.relativeStrength12h : ind.relativeStrength24h;
  const mr = clamp(-rel12 / 0.06, -1, 1);
  if (rel12 < -0.005) reasons.push(`xs12h_laggard_long(${(rel12 * 100).toFixed(2)}%)`);
  else if (rel12 > 0.005) reasons.push(`xs12h_spike_short(${(rel12 * 100).toFixed(2)}%)`);

  // --- Optional Momentum / Breakout signals (disabled in default config based on ablation) ---
  const mom =
    cfg.strategy.momentumWeight > 0
      ? clamp((ind.emaFast - ind.emaMid) / Math.max(1e-9, ind.emaMid * 0.02) + ind.roc24h * 4, -1, 1)
      : 0;
  const brk =
    cfg.strategy.breakoutWeight > 0
      ? ind.breakoutHigh20 && ind.upperWickRatio < 0.42
        ? 0.6
        : ind.breakoutLow20 && ind.lowerWickRatio < 0.42
          ? -0.6
          : 0
      : 0;

  // --- Secondary: Perpetual Carry / Funding Tilt (-1..+1) ---
  const fundHr = snap.perp?.fundingRatePerHour ?? 0;
  const annFund = fundHr * 24 * 365;
  let carry = 0;
  if (Math.abs(annFund) > 0.03) {
    carry = clamp(-annFund / 0.35, -1, 1);
    if (annFund > 0.08) reasons.push(`crowded_long_funding(${(annFund * 100).toFixed(1)}%yr)`);
    if (annFund < -0.05) reasons.push(`negative_funding_tailwind(${(annFund * 100).toFixed(1)}%yr)`);
  }

  let wMom = cfg.strategy.momentumWeight;
  let wMr = cfg.strategy.meanReversionWeight;
  let wBrk = cfg.strategy.breakoutWeight;
  let wCarry = cfg.strategy.carryWeight;

  if (regime.kind === 'SHOCK') {
    wMom = 0;
    wMr = 0;
    wBrk = 0;
    wCarry = 0;
    reasons.push(`shock_regime_paused(${regime.shockReason ?? 'shock'})`);
  }

  const wSum = wMom + wMr + wBrk + wCarry;
  const composite = wSum > 0 ? clamp((wMom * mom + wMr * mr + wBrk * brk + wCarry * carry) / wSum, -1, 1) : 0;

  let direction: 'long' | 'short' | 'flat' = 'flat';
  if (composite >= cfg.strategy.minCompositeScore) direction = 'long';
  else if (composite <= -cfg.strategy.minCompositeScore && cfg.strategy.allowPerpShorts && snap.perp) direction = 'short';

  // Smart Spot-vs-Perp routing:
  // Shorts always execute on Hyperliquid Perps.
  // Longs prefer Hyperliquid Perps (tight 3.5 bps fee, deep book) unless perp funding exceeds threshold
  // AND Kraken Spot has tight spread & liquidity.
  let preferredSymbol = baseTicker.symbol;
  let preferredVenue = baseTicker.venue;
  let preferredType = baseTicker.instrumentType;

  if (direction === 'short' && snap.perp) {
    preferredSymbol = snap.perp.symbol;
    preferredVenue = 'HYPERLIQUID';
    preferredType = 'perp';
  } else if (direction === 'long') {
    const perpFundingCostly = snap.perp && snap.perp.fundingRatePerHour > cfg.capital.preferSpotWhenFundingBpsPerHourAbove;
    const spotUsable =
      snap.spot &&
      snap.spot.dayVolumeUsd >= cfg.universe.minDayVolumeUsd &&
      snap.spot.spreadBps <= Math.min(cfg.universe.maxSpreadBps, 6.0);
    if (spotUsable && perpFundingCostly) {
      preferredSymbol = snap.spot!.symbol;
      preferredVenue = 'KRAKEN';
      preferredType = 'spot';
      reasons.push('routed_spot_avoid_funding');
    } else if (snap.perp) {
      preferredSymbol = snap.perp.symbol;
      preferredVenue = 'HYPERLIQUID';
      preferredType = 'perp';
    }
  }

  const chosenSpread = preferredType === 'spot' ? (snap.spot?.spreadBps ?? spreadBps) : (snap.perp?.spreadBps ?? spreadBps);
  const feeBpsRoundTrip = preferredType === 'spot' ? 12 : 7;
  const fundingDragBps36h = preferredType === 'perp' ? (direction === 'long' ? fundHr : -fundHr) * 36 * 10000 : 0;
  const rawExpectedBps = Math.max(25, Math.abs(rel12) * 10000 * 0.65);
  const expectedEdgeBps = rawExpectedBps - chosenSpread - feeBpsRoundTrip - Math.max(0, fundingDragBps36h);

  return {
    coin: snap.coin,
    direction,
    compositeScore: composite,
    confidence: Math.abs(composite),
    momentumScore: mom,
    meanReversionScore: mr,
    breakoutScore: brk,
    carryScore: carry,
    preferredSymbol,
    preferredVenue,
    preferredType,
    atrPct: ind.atrPct,
    spreadBps: chosenSpread,
    fundingRatePerHour: fundHr,
    expectedEdgeBps,
    reasons,
    eligible: true,
  };
}
