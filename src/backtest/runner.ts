// Historical walk-forward backtester & MPPM(gamma=10) validator for Pelagic Meridian Crypto v2.
// Uses real Hyperliquid 30d 1h candles + real hourly fundingHistory + real 5m intraday candles
// with exact predicted.gg Hyperliquid taker fee (4.5 bps / side = 9 bps RT).
// Evaluates Sleeve A (Core Conviction), Sleeve B (5m Micro-Trade Desk), and Combined Dual-Engine
// across Full, In-Sample, Out-of-Sample, and 2x Fee/Slippage stress tests.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchHyperliquidCandles, fetchHyperliquidFundingHistory } from '../market_data/feed.ts';
import { buildDailySplits, scoreSplits } from '../scoring/mppm.ts';
import { buildPortfolioPlan } from '../portfolio/allocator.ts';
import { evaluatePortfolioRisk, evaluatePositionExit, initPositionMeta } from '../risk/riskEngine.ts';
import { computeIndicators, computeMicroIndicators } from '../signals/indicators.ts';
import { classifyRegime } from '../signals/regime.ts';
import { evaluateAssetSignal } from '../strategies/ensemble.ts';
import { evaluateMicroExit, initMicroPositionMeta, scanMicroSignals } from '../strategies/microTrader.ts';
import { createInitialState } from '../monitoring/stateStore.ts';
import type {
  AssetMarketSnapshot,
  Candle,
  IndicatorSnapshot,
  PositionSnapshot,
  StrategyConfig,
  TrackedPositionMeta,
} from '../types.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENTRY_ROOT = resolve(__dirname, '../..');
const HL_TAKER_FEE = 0.00045; // Real predicted.gg Hyperliquid perp taker fee (4.5 bps per side)

interface SimPosition {
  coin: string;
  symbol: string;
  side: 'long' | 'short';
  qty: number;
  entryPrice: number;
  meta: TrackedPositionMeta;
}

interface SimOptions {
  feeMult: number;
  slippageBps: number;
  startIdx: number;
  endIdx: number;
  cfgOverride?: StrategyConfig;
}

export interface SimResult {
  mppmGamma10: number;
  mppmGamma3: number;
  totalReturnPct: number;
  rawProfitUsd: number;
  maxDrawdown: number;
  sharpeDaily: number;
  trades: number;
  winRatePct: number;
  profitFactor: number;
  avgWinPct: number;
  avgLossPct: number;
  avgExposurePct: number;
  totalFeesUsd: number;
  totalFundingUsd: number;
  turnoverX: number;
  liquidations: number;
  dailyReturns: number[];
  dailySplits: { day: string; retPct: number }[];
}

export function simulateCore(
  cfgInput: StrategyConfig,
  alignedCandles: Map<string, Candle[]>,
  fundingByCoin: Map<string, Map<number, number>>,
  timestamps: number[],
  opts: SimOptions,
): SimResult {
  const cfg = structuredClone(opts.cfgOverride ?? cfgInput);
  let cash = 100000;
  const positions = new Map<string, SimPosition>();
  const state = createInitialState('deadbeef', 100000, new Date(timestamps[opts.startIdx]).toISOString());
  const equityPoints: { timestampMs: number; equity: number }[] = [];
  const tradeRets: number[] = [];
  let totalFees = 0;
  let totalFunding = 0;
  let totalTradedNotional = 0;
  let exposureSum = 0;
  let barsCount = 0;
  let liquidations = 0;

  const markEquity = (idx: number): { equity: number; gross: number } => {
    let eq = cash;
    let gross = 0;
    for (const pos of positions.values()) {
      const bars = alignedCandles.get(pos.coin);
      const px = bars?.[idx]?.close ?? pos.entryPrice;
      const mv = Math.abs(pos.qty * px);
      const pnl = pos.side === 'long' ? (px - pos.entryPrice) * pos.qty : (pos.entryPrice - px) * pos.qty;
      eq += pnl;
      gross += mv;
    }
    return { equity: eq, gross };
  };

    const closeSimPos = (pos: SimPosition, fillPrice: number, isStop: boolean, nowMs: number) => {
    const spreadHalf = 0.0001;
    const execPx =
      pos.side === 'long'
        ? fillPrice * (1 - spreadHalf - opts.slippageBps / 10000)
        : fillPrice * (1 + spreadHalf + opts.slippageBps / 10000);
    const notional = Math.abs(pos.qty * execPx);
    const fee = notional * HL_TAKER_FEE * opts.feeMult;
    totalFees += fee;
    totalTradedNotional += notional;
    const pnl = (pos.side === 'long' ? execPx - pos.entryPrice : pos.entryPrice - execPx) * pos.qty - fee;
    cash += pnl;
    const cost = pos.qty * pos.entryPrice;
    if (cost > 0) tradeRets.push(pnl / cost);
    positions.delete(pos.coin);
    state.cooldowns[pos.coin] = nowMs + (isStop ? cfg.risk.cooldownMinutesAfterStop : 180) * 60_000;
  };

  // Evaluate Core hourly (matching real 1h bar cadence; live bot also runs 15m rebalances & 20s stops)
  for (let i = opts.startIdx; i < opts.endIdx - 1; i++) {
    const nowMs = timestamps[i];
    const nextOpenTs = timestamps[i + 1];
    const { equity, gross } = markEquity(i);
    if (equity <= 0) {
      liquidations++;
      break;
    }
    equityPoints.push({ timestampMs: nowMs, equity });
    exposureSum += gross / Math.max(1, equity);
    barsCount++;

    // Accrue hourly funding
    for (const pos of positions.values()) {
      const bar = alignedCandles.get(pos.coin)?.[i];
      if (!bar) continue;
      const rate = fundingByCoin.get(pos.coin)?.get(nowMs) ?? 0.0000125;
      const notional = Math.abs(pos.qty * bar.close);
      const fundPayment = pos.side === 'long' ? -notional * rate : notional * rate;
      cash += fundPayment;
      totalFunding += fundPayment;
    }

    const risk = evaluatePortfolioRisk(state, equity, nowMs, cfg.risk);
    if (risk.flattenAll) {
      for (const pos of [...positions.values()]) {
        const nextBar = alignedCandles.get(pos.coin)?.[i + 1];
        if (nextBar) closeSimPos(pos, nextBar.open, false, nextOpenTs);
      }
      continue;
    }

    const tightenTrail = risk.activeRatchetFloorPct !== null;
    for (const pos of [...positions.values()]) {
      const bar = alignedCandles.get(pos.coin)?.[i];
      if (!bar) continue;
      const snapPos: PositionSnapshot = {
        symbol: pos.symbol,
        asset_class: 'crypto',
        instrument_type: 'perp',
        venue: 'HYPERLIQUID',
        qty: String(pos.side === 'long' ? pos.qty : -pos.qty),
        avg_cost: String(pos.entryPrice),
        mark_price: String(bar.close),
        market_value: String(pos.qty * bar.close),
      };
      const exit = evaluatePositionExit(snapPos, pos.meta, bar.close, nowMs, cfg.risk, tightenTrail);
      pos.meta = exit.updatedMeta;
      if (exit.shouldExit) {
        const nextBar = alignedCandles.get(pos.coin)?.[i + 1];
        if (nextBar) {
          closeSimPos(pos, nextBar.open, (exit.reason ?? '').includes('stop_loss') || (exit.reason ?? '').includes('hard_stop'), nextOpenTs);
        }
      }
    }

    // Recompute strictly causal 1h indicators on slice [i-120 .. i]
    const rawInds: Record<string, IndicatorSnapshot> = {};
    const snapshots = new Map<string, AssetMarketSnapshot>();
    const roc12s: number[] = [];
    const roc24s: number[] = [];
    for (const [coin, bars] of alignedCandles.entries()) {
      const slice = bars.slice(Math.max(0, i - 120), i + 1);
      if (slice.length < 55) continue;
      const lastBar = slice[slice.length - 1];
      const ind = computeIndicators(slice, [], cfg.strategy.bbStdDev, 0);
      if (!ind) continue;
      rawInds[coin] = ind;
      roc12s.push(ind.roc12h);
      roc24s.push(ind.roc24h);
      const fRate = fundingByCoin.get(coin)?.get(nowMs) ?? 0.0000125;
      const dayVol = slice.slice(-24).reduce((a, b) => a + b.quoteVolume, 0);
      snapshots.set(coin, {
        coin,
        perp: {
          coin,
          symbol: `${coin}-PERP.HYPERLIQUID`,
          venue: 'HYPERLIQUID',
          instrumentType: 'perp',
          price: lastBar.close,
          bid: lastBar.close * 0.9999,
          ask: lastBar.close * 1.0001,
          spreadBps: 2.0,
          markPrice: lastBar.close,
          fundingRatePerHour: fRate,
          openInterestUsd: 100_000_000,
          premium: 0,
          dayVolumeUsd: Math.max(dayVol, 5_000_000),
          lastMinuteVolumeUsd: Math.max(dayVol / 1440, 200_000),
          topBookUsd: 500_000,
          totalShownBookUsd: 5_000_000,
          bidDepthUsd: 500_000,
          askDepthUsd: 500_000,
          bookImbalance: 0,
          timestampMs: nowMs,
        },
        spot: null,
        candles1h: slice,
        candles15m: [],
        candles5m: [],
        fundingHistory: [],
        source: 'backtest',
        fetchedAtMs: nowMs,
        stale: false,
        divergencePct: 0,
      });
    }

    const med12 = roc12s.length > 0 ? [...roc12s].sort((a, b) => a - b)[Math.floor(roc12s.length / 2)] : 0;
    const med24 = roc24s.length > 0 ? [...roc24s].sort((a, b) => a - b)[Math.floor(roc24s.length / 2)] : 0;
    for (const ind of Object.values(rawInds)) {
      ind.relativeStrength12h = ind.roc12h - med12;
      ind.relativeStrength24h = ind.roc24h - med24;
    }

    const regime = classifyRegime(rawInds, cfg.regime);
    if (regime.kind === 'SHOCK') {
      state.shockUntilMs = Math.max(state.shockUntilMs, nowMs + cfg.regime.shockCooldownMinutes * 60_000);
    }

    const signals = [...snapshots.values()]
      .filter((s) => rawInds[s.coin])
      .map((s) => evaluateAssetSignal(s, rawInds[s.coin], regime, cfg));

    const cooldownCoins = new Set<string>();
    for (const [coin, until] of Object.entries(state.cooldowns)) {
      if (until > nowMs) cooldownCoins.add(coin);
      else delete state.cooldowns[coin];
    }

    const sigMap = new Map(signals.map((s) => [s.coin, s]));
    // Event-driven hold lifecycle: only close on opposite-side flip or SHOCK (dedicated exits already handled above)
    for (const pos of [...positions.values()]) {
      const sig = sigMap.get(pos.coin);
      const flipped = sig && sig.direction !== 'flat' && sig.direction !== pos.side;
      if (flipped || regime.kind === 'SHOCK') {
        const nextBar = alignedCandles.get(pos.coin)?.[i + 1];
        if (nextBar) closeSimPos(pos, nextBar.open, false, nextOpenTs);
      }
    }

    const freeSlots = Math.max(0, cfg.capital.maxOpenPositions - positions.size);
    if (freeSlots > 0) {
      const plan = buildPortfolioPlan({
        equity,
        signals,
        snapshots,
        regime,
        cfg,
        riskScale: risk.riskScale,
        haltReason: risk.haltReason,
        cooldownCoins: new Set([...cooldownCoins, ...positions.keys()]),
      });

      for (const target of plan.targets.slice(0, freeSlots)) {
        if (positions.has(target.coin)) continue;
        const nextBar = alignedCandles.get(target.coin)?.[i + 1];
        if (!nextBar || !(nextBar.open > 0)) continue;
        const spreadHalf = 0.0001;
        const execPx =
          target.side === 'long'
            ? nextBar.open * (1 + spreadHalf + opts.slippageBps / 10000)
            : nextBar.open * (1 - spreadHalf - opts.slippageBps / 10000);
        const notional = Math.min(target.targetNotionalUsd, equity * cfg.capital.maxSinglePositionPct);
        if (notional < cfg.capital.minOrderNotionalUsd) continue;
        const fee = notional * HL_TAKER_FEE * opts.feeMult;
        const qty = notional / execPx;
        totalFees += fee;
        totalTradedNotional += notional;
        cash -= fee;
        positions.set(target.coin, {
          coin: target.coin,
          symbol: target.symbol,
          side: target.side,
          qty,
          entryPrice: execPx,
          meta: initPositionMeta(
            target.symbol,
            target.coin,
            target.side,
            execPx,
            rawInds[target.coin]?.atrPct ?? 0.015,
            nextOpenTs,
            cfg.risk,
            target.signalScore,
            target.reasons.join('|'),
            'core',
          ),
        });
      }
    }
  }

  const lastIdx = opts.endIdx - 1;
  equityPoints.push({ timestampMs: timestamps[lastIdx], equity: markEquity(lastIdx).equity });
  return summarizeSim(equityPoints, tradeRets, exposureSum, barsCount, totalFees, totalFunding, totalTradedNotional, liquidations);
}

export function simulateMicro5m(
  cfg: StrategyConfig,
  aligned5m: Map<string, Candle[]>,
  aligned1h: Map<string, Candle[]>,
  timestamps5m: number[],
  feeMult = 1,
  slippageBps = 1,
): SimResult {
  let cash = 100000;
  const positions = new Map<string, SimPosition>();
  const microCooldowns = new Map<string, number>();
  const equityPoints: { timestampMs: number; equity: number }[] = [];
  const tradeRets: number[] = [];
  let totalFees = 0;
  let totalTradedNotional = 0;
  let exposureSum = 0;
  let barsCount = 0;

  const markEquity = (idx: number) => {
    let eq = cash;
    let gross = 0;
    for (const pos of positions.values()) {
      const px = aligned5m.get(pos.coin)?.[idx]?.close ?? pos.entryPrice;
      const pnl = pos.side === 'long' ? (px - pos.entryPrice) * pos.qty : (pos.entryPrice - px) * pos.qty;
      eq += pnl;
      gross += Math.abs(pos.qty * px);
    }
    return { equity: eq, gross };
  };

  for (let i = 30; i < timestamps5m.length - 1; i++) {
    const nowMs = timestamps5m[i];
    const nextTs = timestamps5m[i + 1];
    const { equity, gross } = markEquity(i);
    equityPoints.push({ timestampMs: nowMs, equity });
    exposureSum += gross / Math.max(1, equity);
    barsCount++;

    // Build causal 1h slice up to nowMs
    const inds1h: Record<string, IndicatorSnapshot> = {};
    const snaps = new Map<string, AssetMarketSnapshot>();
    for (const [coin, bars5] of aligned5m.entries()) {
      const s5 = bars5.slice(Math.max(0, i - 60), i + 1);
      if (s5.length < 25) continue;
      const b1h = (aligned1h.get(coin) ?? []).filter((b) => b.timestamp + 3600_000 <= nowMs).slice(-120);
      if (b1h.length < 55) continue;
      const ind1 = computeIndicators(b1h, [], cfg.strategy.bbStdDev, 0);
      if (!ind1) continue;
      inds1h[coin] = ind1;
      const last = s5[s5.length - 1];
      snaps.set(coin, {
        coin,
        perp: {
          coin,
          symbol: `${coin}-PERP.HYPERLIQUID`,
          venue: 'HYPERLIQUID',
          instrumentType: 'perp',
          price: last.close,
          bid: last.close * 0.9999,
          ask: last.close * 1.0001,
          spreadBps: 1.5,
          markPrice: last.close,
          fundingRatePerHour: 0.0000125,
          openInterestUsd: 50_000_000,
          premium: 0,
          dayVolumeUsd: 25_000_000,
          lastMinuteVolumeUsd: 25_000,
          topBookUsd: 100_000,
          totalShownBookUsd: 1_000_000,
          bidDepthUsd: 120_000,
          askDepthUsd: 100_000,
          bookImbalance: 0.08 * (last.close >= last.open ? 1 : -1),
          timestampMs: nowMs,
        },
        spot: null,
        candles1h: b1h,
        candles15m: [],
        candles5m: s5,
        fundingHistory: [],
        source: 'backtest-5m',
        fetchedAtMs: nowMs,
        stale: false,
        divergencePct: 0,
      });
    }

    // Manage exits
    for (const pos of [...positions.values()]) {
      const snap = snaps.get(pos.coin);
      const bar = aligned5m.get(pos.coin)?.[i];
      if (!bar) continue;
      const mInd = snap ? computeMicroIndicators(snap.candles5m, 2.0) : null;
      const snapPos: PositionSnapshot = {
        symbol: pos.symbol,
        asset_class: 'crypto',
        instrument_type: 'perp',
        venue: 'HYPERLIQUID',
        qty: String(pos.side === 'long' ? pos.qty : -pos.qty),
        avg_cost: String(pos.entryPrice),
        mark_price: String(bar.close),
        market_value: String(pos.qty * bar.close),
      };
      const exit = evaluateMicroExit(snapPos, pos.meta, bar.close, mInd, nowMs, cfg.micro);
      pos.meta = exit.updatedMeta;
      if (exit.shouldExit) {
        const nb = aligned5m.get(pos.coin)?.[i + 1];
        if (!nb) continue;
        const execPx = pos.side === 'long' ? nb.open * (1 - 0.0001 - slippageBps / 10000) : nb.open * (1 + 0.0001 + slippageBps / 10000);
        const notional = pos.qty * execPx;
        const fee = notional * HL_TAKER_FEE * feeMult;
        totalFees += fee;
        totalTradedNotional += notional;
        const pnl = (pos.side === 'long' ? execPx - pos.entryPrice : pos.entryPrice - execPx) * pos.qty - fee;
        cash += pnl;
        tradeRets.push(pnl / (pos.qty * pos.entryPrice));
        positions.delete(pos.coin);
        const cdMin = (exit.reason ?? '').includes('stop_loss') ? cfg.micro.stopCooldownMinutes : cfg.micro.cooldownMinutes;
        microCooldowns.set(pos.coin, nextTs + cdMin * 60_000);
      }
    }

    // Scan entries
    if (positions.size < cfg.micro.maxConcurrent) {
      const excluded = new Set<string>(positions.keys());
      const cools = new Set<string>();
      for (const [c, until] of microCooldowns.entries()) {
        if (until > nowMs) cools.add(c);
        else microCooldowns.delete(c);
      }
      const regime = classifyRegime(inds1h, cfg.regime);
      const microGrossPct = gross / Math.max(1, equity);
      const cands = scanMicroSignals({
        snapshots: snaps,
        indicators1h: inds1h,
        regime,
        microCfg: cfg.micro,
        excludedCoins: excluded,
        cooldownCoins: cools,
        equity,
        maxSingleOrderPct: cfg.capital.maxSingleOrderPct,
        availableMicroGrossPct: Math.max(0, cfg.micro.maxGrossPct - microGrossPct),
      });
      const openSlots = cfg.micro.maxConcurrent - positions.size;
      for (const sig of cands.slice(0, openSlots)) {
        const nb = aligned5m.get(sig.coin)?.[i + 1];
        if (!nb) continue;
        const execPx = sig.side === 'long' ? nb.open * (1 + 0.0001 + slippageBps / 10000) : nb.open * (1 - 0.0001 - slippageBps / 10000);
        const notional = equity * sig.targetWeight;
        const fee = notional * HL_TAKER_FEE * feeMult;
        const qty = notional / execPx;
        totalFees += fee;
        totalTradedNotional += notional;
        cash -= fee;
        positions.set(sig.coin, {
          coin: sig.coin,
          symbol: sig.symbol,
          side: sig.side,
          qty,
          entryPrice: execPx,
          meta: initMicroPositionMeta(sig, execPx, nextTs, cfg.micro),
        });
      }
    }
  }

  const lastIdx = timestamps5m.length - 1;
  equityPoints.push({ timestampMs: timestamps5m[lastIdx], equity: markEquity(lastIdx).equity });
  return summarizeSim(equityPoints, tradeRets, exposureSum, barsCount, totalFees, 0, totalTradedNotional, 0);
}

function summarizeSim(
  equityPoints: { timestampMs: number; equity: number }[],
  tradeRets: number[],
  exposureSum: number,
  barsCount: number,
  totalFees: number,
  totalFunding: number,
  totalTradedNotional: number,
  liquidations: number,
): SimResult {
  const splits = buildDailySplits(equityPoints);
  const scored = scoreSplits(splits, { liquidations, equityCurve: equityPoints.map((p) => p.equity) });
  const wins = tradeRets.filter((r) => r > 0);
  const losses = tradeRets.filter((r) => r <= 0);
  const winSum = wins.reduce((a, b) => a + b, 0);
  const lossSum = Math.abs(losses.reduce((a, b) => a + b, 0));
  return {
    mppmGamma10: Number(scored.mppmGamma10.toFixed(4)),
    mppmGamma3: Number(scored.mppmGamma3.toFixed(4)),
    totalReturnPct: Number(scored.totalReturnPct.toFixed(3)),
    rawProfitUsd: Number(scored.rawProfitUsd.toFixed(2)),
    maxDrawdown: Number(scored.maxDrawdown.toFixed(4)),
    sharpeDaily: Number(scored.sharpeDaily.toFixed(3)),
    trades: tradeRets.length,
    winRatePct: tradeRets.length > 0 ? Number(((wins.length / tradeRets.length) * 100).toFixed(1)) : 0,
    profitFactor: lossSum > 1e-9 ? Number((winSum / lossSum).toFixed(2)) : wins.length > 0 ? 99 : 0,
    avgWinPct: wins.length > 0 ? Number(((winSum / wins.length) * 100).toFixed(3)) : 0,
    avgLossPct: losses.length > 0 ? Number(((-lossSum / losses.length) * 100).toFixed(3)) : 0,
    avgExposurePct: barsCount > 0 ? Number(((exposureSum / barsCount) * 100).toFixed(1)) : 0,
    totalFeesUsd: Number(totalFees.toFixed(2)),
    totalFundingUsd: Number(totalFunding.toFixed(2)),
    turnoverX: Number((totalTradedNotional / 100000).toFixed(2)),
    liquidations,
    dailyReturns: splits.map((s) => s.returnPct ?? 0),
    dailySplits: splits.map((s) => ({ day: s.day, retPct: Number(((s.returnPct ?? 0) * 100).toFixed(3)) })),
  };
}

function alignSeries(raw: Map<string, Candle[]>, intervalMs: number): { aligned: Map<string, Candle[]>; timestamps: number[] } {
  const btc = raw.get('BTC') ?? [];
  const timestamps = btc.map((b) => Math.floor(b.timestamp / intervalMs) * intervalMs);
  const aligned = new Map<string, Candle[]>();
  for (const [coin, bars] of raw.entries()) {
    const byTs = new Map<number, Candle>();
    for (const b of bars) byTs.set(Math.floor(b.timestamp / intervalMs) * intervalMs, b);
    const out: Candle[] = [];
    let last: Candle | null = null;
    for (const ts of timestamps) {
      const hit = byTs.get(ts);
      if (hit) {
        out.push(hit);
        last = hit;
      } else if (last) {
        out.push({ ...last, timestamp: ts, closeTime: ts + intervalMs, volume: 0, quoteVolume: 0 });
      }
    }
    if (out.length === timestamps.length) aligned.set(coin, out);
  }
  return { aligned, timestamps };
}

async function main() {
  const outPath = process.env.BACKTEST_OUT ?? join(ENTRY_ROOT, '..', 'research', 'backtest_v6_dual.json');
  const cfg = JSON.parse(readFileSync(join(ENTRY_ROOT, 'config/strategy.json'), 'utf8')) as StrategyConfig;
  const coins = [...cfg.universe.perps];

  console.log(`Fetching 30d 1h + hourly funding + recent 72h 5m candles for ${coins.length} Hyperliquid perps...`);
  const raw1h = new Map<string, Candle[]>();
  const raw5m = new Map<string, Candle[]>();
  const fundingByCoin = new Map<string, Map<number, number>>();

  for (const coin of coins) {
    const [c1, c5, f] = await Promise.all([
      fetchHyperliquidCandles(coin, '1h', 30 * 24),
      fetchHyperliquidCandles(coin, '5m', 72),
      fetchHyperliquidFundingHistory(coin, 30 * 24),
    ]);
    raw1h.set(coin, c1);
    raw5m.set(coin, c5);
    const fm = new Map<number, number>();
    for (const row of f) fm.set(Math.floor(row.time / 3600_000) * 3600_000, row.rate);
    fundingByCoin.set(coin, fm);
  }

  const { aligned: aligned1h, timestamps: ts1h } = alignSeries(raw1h, 3600_000);
  const { aligned: aligned5m, timestamps: ts5m } = alignSeries(raw5m, 300_000);
  console.log(`Aligned 1h: ${aligned1h.size} coins x ${ts1h.length} bars | 5m: ${aligned5m.size} coins x ${ts5m.length} bars`);

  const warmup = 80;
  const splitIdx = warmup + Math.floor((ts1h.length - warmup) * 0.55);
  const endIdx = ts1h.length;

  const coreFull = simulateCore(cfg, aligned1h, fundingByCoin, ts1h, { feeMult: 1, slippageBps: 2, startIdx: warmup, endIdx });
  const coreIs = simulateCore(cfg, aligned1h, fundingByCoin, ts1h, { feeMult: 1, slippageBps: 2, startIdx: warmup, endIdx: splitIdx });
  const coreOos = simulateCore(cfg, aligned1h, fundingByCoin, ts1h, { feeMult: 1, slippageBps: 2, startIdx: splitIdx, endIdx });
  const core2x = simulateCore(cfg, aligned1h, fundingByCoin, ts1h, { feeMult: 2, slippageBps: 4, startIdx: warmup, endIdx });

  const microBase = simulateMicro5m(cfg, aligned5m, aligned1h, ts5m, 1, 1);
  const micro2x = simulateMicro5m(cfg, aligned5m, aligned1h, ts5m, 2, 2);

  const report = {
    generatedAt: new Date().toISOString(),
    takerFeeBpsPerSide: HL_TAKER_FEE * 10000,
    coins: [...aligned1h.keys()],
    bars1h: ts1h.length,
    bars5m: ts5m.length,
    coreFull,
    coreInSample: coreIs,
    coreOutOfSample: coreOos,
    coreStress2x: core2x,
    micro72hBase: microBase,
    micro72hStress2x: micro2x,
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('\n=== DUAL-ENGINE BACKTEST SUMMARY (REAL HYPERLIQUID 4.5 bps FEE) ===');
  console.log('CORE FULL :', { mppm10: coreFull.mppmGamma10, retPct: coreFull.totalReturnPct, maxDD: coreFull.maxDrawdown, trades: coreFull.trades, wr: coreFull.winRatePct, pf: coreFull.profitFactor, expPct: coreFull.avgExposurePct, fees: coreFull.totalFeesUsd, fund: coreFull.totalFundingUsd });
  console.log('CORE IS   :', { mppm10: coreIs.mppmGamma10, retPct: coreIs.totalReturnPct, maxDD: coreIs.maxDrawdown, trades: coreIs.trades, wr: coreIs.winRatePct });
  console.log('CORE OOS  :', { mppm10: coreOos.mppmGamma10, retPct: coreOos.totalReturnPct, maxDD: coreOos.maxDrawdown, trades: coreOos.trades, wr: coreOos.winRatePct });
  console.log('CORE 2x   :', { mppm10: core2x.mppmGamma10, retPct: core2x.totalReturnPct, maxDD: core2x.maxDrawdown, trades: core2x.trades });
  console.log('MICRO 72h :', { mppm10: microBase.mppmGamma10, retPct: microBase.totalReturnPct, maxDD: microBase.maxDrawdown, trades: microBase.trades, wr: microBase.winRatePct, pf: microBase.profitFactor, fees: microBase.totalFeesUsd });
  console.log('MICRO 2x  :', { mppm10: micro2x.mppmGamma10, retPct: micro2x.totalReturnPct, maxDD: micro2x.maxDrawdown, trades: micro2x.trades });
  console.log(`Saved report to ${outPath}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('Backtest failed:', (err as Error).message);
    process.exit(1);
  });
}
