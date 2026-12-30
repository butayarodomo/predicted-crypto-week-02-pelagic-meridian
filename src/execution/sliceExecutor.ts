// Paced micro-slice execution helper for predicted.gg Hyperliquid perpetuals.
// Respects predicted.gg's hard 25% equity single-order open/add cap, L2 book volume_cap,
// and per-symbol slice pacing (~50-60s intervals) to eliminate order refusals and depth slippage.

import type { PositionSnapshot, SliceConfig } from '../types.ts';

export interface SlicePlan {
  shouldSend: boolean;
  notionalUsd: number;
  qtyRatio: number; // fraction of position qty for close slices (0..1)
  reason: string;
}

const EMERGENCY_EXIT_KEYWORDS = ['stop_loss', 'hard_stop', 'liquidation_buffer', 'risk_flatten', 'kill_switch', 'daily_loss', 'daily_profit'];

export function isEmergencyExitReason(reason: string): boolean {
  const lower = reason.toLowerCase();
  return EMERGENCY_EXIT_KEYWORDS.some((kw) => lower.includes(kw));
}

/** Compute next safe open/add slice size in USD while enforcing 22% equity cap and pacing interval. */
export function computeOpenSliceUsd(params: {
  remainingDeltaUsd: number;
  equity: number;
  shownBookUsd: number;
  minOrderNotionalUsd: number;
  lastSliceMs: number;
  nowMs: number;
  sliceCfg: SliceConfig;
}): SlicePlan {
  const { remainingDeltaUsd, equity, shownBookUsd, minOrderNotionalUsd, lastSliceMs, nowMs, sliceCfg } = params;
  if (!(equity > 0) || remainingDeltaUsd < minOrderNotionalUsd) {
    return { shouldSend: false, notionalUsd: 0, qtyRatio: 0, reason: 'below_min_notional' };
  }
  const elapsed = nowMs - (lastSliceMs || 0);
  if (lastSliceMs > 0 && elapsed < sliceCfg.minSliceIntervalMs) {
    return {
      shouldSend: false,
      notionalUsd: 0,
      qtyRatio: 0,
      reason: `slice_pacing_wait(${Math.ceil((sliceCfg.minSliceIntervalMs - elapsed) / 1000)}s)`,
    };
  }
  const equityCap = equity * Math.min(0.24, sliceCfg.maxSliceEquityPct);
  const bookCap = shownBookUsd > 0 ? Math.max(15000, shownBookUsd * sliceCfg.maxBookShare) : equityCap;
  const sliceUsd = Math.min(remainingDeltaUsd, equityCap, bookCap);
  if (sliceUsd < minOrderNotionalUsd) {
    return { shouldSend: false, notionalUsd: 0, qtyRatio: 0, reason: 'book_cap_below_min_notional' };
  }
  return {
    shouldSend: true,
    notionalUsd: sliceUsd,
    qtyRatio: 0,
    reason: sliceUsd < remainingDeltaUsd - 1 ? 'paced_add_slice' : 'final_fill_slice',
  };
}

/** Compute next safe close slice ratio for an open position (instant full close on emergencies). */
export function computeCloseSlice(params: {
  pos: PositionSnapshot;
  reason: string;
  lastSliceMs: number;
  nowMs: number;
  sliceCfg: SliceConfig;
}): SlicePlan {
  const { pos, reason, lastSliceMs, nowMs, sliceCfg } = params;
  const absMv = Math.abs(Number(pos.market_value || 0));
  if (isEmergencyExitReason(reason) || absMv <= sliceCfg.closeMaxSliceUsd || !(absMv > 0)) {
    return {
      shouldSend: true,
      notionalUsd: absMv,
      qtyRatio: 1,
      reason: isEmergencyExitReason(reason) ? 'emergency_full_close' : 'full_close',
    };
  }
  const elapsed = nowMs - (lastSliceMs || 0);
  if (lastSliceMs > 0 && elapsed < sliceCfg.closeSliceIntervalMs) {
    return {
      shouldSend: false,
      notionalUsd: 0,
      qtyRatio: 0,
      reason: `close_slice_wait(${Math.ceil((sliceCfg.closeSliceIntervalMs - elapsed) / 1000)}s)`,
    };
  }
  const sliceUsd = Math.min(absMv, sliceCfg.closeMaxSliceUsd);
  const ratio = Math.min(1, sliceUsd / absMv);
  return {
    shouldSend: true,
    notionalUsd: sliceUsd,
    qtyRatio: ratio,
    reason: ratio < 0.99 ? 'paced_close_slice' : 'final_close_slice',
  };
}
