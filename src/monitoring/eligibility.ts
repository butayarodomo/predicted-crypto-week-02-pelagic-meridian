// Internal competition eligibility monitor for predicted-crypto-week-02.

import type { BotState, EligibilityReport, StrategyConfig } from '../types.ts';

export function buildEligibilityReport(state: BotState, cfg: StrategyConfig): EligibilityReport {
  const wm = state.windowMetrics;
  const accepted = wm ? wm.ordersAccepted : state.totalAcceptedOrders;
  const tagged = wm ? wm.taggedOrders : state.totalTaggedOrders;
  const taggedPct = accepted > 0 ? tagged / accepted : 1;
  const totalFills = wm ? wm.windowFills : state.totalFilledOrders;
  const outOfClass = wm ? wm.outOfClassFills : 0;
  const preWindow = wm ? wm.preWindowFills : 0;
  const liquidations = wm ? wm.liquidations : 0;
  const cryptoFills = wm ? wm.cryptoFills : totalFills;
  const agentActive = wm ? wm.agentActive : true;

  const warnings: string[] = [];
  if (!agentActive) warnings.push('agent_not_active');
  if (outOfClass > 0) warnings.push(`out_of_class_fills=${outOfClass}`);
  if (preWindow > 0) warnings.push(`pre_window_fills=${preWindow}`);
  if (liquidations > 0) warnings.push(`liquidations=${liquidations}`);
  if (totalFills < cfg.minWindowFills) warnings.push(`fills_below_min(${totalFills}/${cfg.minWindowFills})`);
  if (accepted > 0 && taggedPct < cfg.minTaggedShare) {
    warnings.push(`tagged_share_low(${(taggedPct * 100).toFixed(1)}% < ${(cfg.minTaggedShare * 100).toFixed(0)}%)`);
  }

  return {
    agentActive,
    totalAcceptedOrders: accepted,
    totalTaggedOrders: tagged,
    taggedPct,
    totalFills,
    cryptoFills,
    outOfClassFills: outOfClass,
    preWindowFills: preWindow,
    liquidations,
    allGatesPassing:
      agentActive &&
      outOfClass === 0 &&
      preWindow === 0 &&
      liquidations === 0 &&
      totalFills >= cfg.minWindowFills &&
      (accepted === 0 || taggedPct >= cfg.minTaggedShare),
    warnings,
  };
}
