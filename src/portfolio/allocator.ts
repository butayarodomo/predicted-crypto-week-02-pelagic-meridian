// Event-driven portfolio constructor (Sleeve A — Both-Ways 24h Dislocation Turn).
// Selects top 1-2 qualified Hyperliquid perpetuals (long or short), each sized at 0.75 * riskScale equity
// (<= 0.85 single cap, <= 1.70 core gross ceiling), leaving clean headroom for Sleeve B micro-trades (<= 2.30x combined).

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

const MIN_CORE_EDGE_BPS = 60;

export function buildPortfolioPlan(input: AllocatorInput): PortfolioPlan {
  const { equity, signals, snapshots, regime, cfg, riskScale, haltReason, cooldownCoins } = input;
  const now = Date.now();

  if (riskScale <= 0 || equity <= 0 || regime.kind === 'SHOCK') {
    return {
      targets: [],
      totalTargetWeight: 0,
      expectedCashWeight: 1,
      cashReason:
        regime.kind === 'SHOCK'
          ? `SHOCK_REGIME(${regime.shockReason ?? 'extreme_move'})`
          : haltReason || 'RISK_ENGINE_HALT',
      regime,
      timestampMs: now,
    };
  }

  const qualified = signals
    .filter(
      (s) =>
        s.eligible &&
        s.direction !== 'flat' &&
        Math.abs(s.compositeScore) >= cfg.strategy.minCompositeScore &&
        s.expectedEdgeBps >= MIN_CORE_EDGE_BPS &&
        !(cooldownCoins?.has(s.coin)) &&
        s.coin !== 'PAXG' &&
        snapshots.get(s.coin)?.perp,
    )
    .sort((a, b) => Math.abs(b.compositeScore) - Math.abs(a.compositeScore));

  if (qualified.length === 0) {
    return {
      targets: [],
      totalTargetWeight: 0,
      expectedCashWeight: 1,
      cashReason: haltReason || 'WAITING_FOR_24H_DISLOCATION_TURN',
      regime,
      timestampMs: now,
    };
  }

  const maxSlots = Math.max(1, Math.min(2, cfg.capital.maxOpenPositions));
  const picked = qualified.slice(0, maxSlots);
  const coreMaxGross = cfg.capital.maxGrossExposure * riskScale;
  const singleCap = cfg.capital.maxSinglePositionPct * riskScale;
  const perPosW = Math.min(0.75 * riskScale, singleCap, coreMaxGross / Math.max(1, picked.length));

  const targets: TargetAllocation[] = [];
  for (const s of picked) {
    const snap = snapshots.get(s.coin);
    if (!snap?.perp || !(snap.perp.price > 0)) continue;
    const notional = equity * perPosW;
    if (notional < cfg.capital.minOrderNotionalUsd) continue;
    targets.push({
      coin: s.coin,
      symbol: snap.perp.symbol,
      venue: 'HYPERLIQUID',
      instrumentType: 'perp',
      side: s.direction as 'long' | 'short',
      targetWeight: perPosW,
      targetNotionalUsd: notional,
      estimatedPrice: snap.perp.price,
      riskUsd: notional * cfg.risk.hardStopLossPct,
      signalScore: s.compositeScore,
      reasons: s.reasons.length > 0 ? s.reasons : [`core_turn_${s.direction}`],
    });
  }

  let totalW = targets.reduce((a, t) => a + t.targetWeight, 0);
  if (totalW > coreMaxGross && totalW > 0) {
    const scale = coreMaxGross / totalW;
    for (const t of targets) {
      t.targetWeight *= scale;
      t.targetNotionalUsd *= scale;
      t.riskUsd *= scale;
    }
    totalW = targets.reduce((a, t) => a + t.targetWeight, 0);
  }

  const cashReason =
    riskScale < 1
      ? `RISK_THROTTLED(${(riskScale * 100).toFixed(0)}%)`
      : targets.length === 1
        ? 'SINGLE_DISLOCATION_TURN_ACTIVE'
        : 'DUAL_DISLOCATION_TURN_ACTIVE';

  return {
    targets,
    totalTargetWeight: totalW,
    expectedCashWeight: Math.max(0, 1 - totalW),
    cashReason,
    regime,
    timestampMs: now,
  };
}
