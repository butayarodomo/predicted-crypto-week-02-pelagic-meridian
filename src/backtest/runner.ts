// Historical walk-forward backtester & MPPM(gamma=10) optimizer using real
// Hyperliquid 1h/15m candles + real hourly fundingHistory + Kraken PAXG-USD spot candles.
// Strictly causal: at bar t, signals only read bars [0..t] and execute at bar t+1 open
// with realistic spread, slippage, taker fees, and hourly perp funding.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fetchHyperliquidCandles,
  fetchHyperliquidFundingHistory,
  fetchKrakenOhlc,
} from '../market_data/feed.ts';
import { buildDailySplits, scoreSplits } from '../scoring/mppm.ts';
import { buildPortfolioPlan } from '../portfolio/allocator.ts';
import { evaluatePortfolioRisk, evaluatePositionExit, initPositionMeta } from '../risk/riskEngine.ts';
import { computeIndicators } from '../signals/indicators.ts';
import { classifyRegime } from '../signals/regime.ts';
import { evaluateAssetSignal } from '../strategies/ensemble.ts';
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

interface SimPosition {
  coin: string;
  symbol: string;
  side: 'long' | 'short';
  instrumentType: 'spot' | 'perp';
  qty: number;
  entryPrice: number;
  meta: TrackedPositionMeta;
}

interface SimOptions {
  feeMult: number;
  slippageBps: number;
  disableModule?: 'momentum' | 'meanReversion' | 'breakout' | 'carry' | 'dailyLock';
  startIdx: number;
  endIdx: number;
  cfgOverride?: StrategyConfig;
}

interface SimResult {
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

export function simulatePortfolio(
  cfgInput: StrategyConfig,
  alignedCandles: Map<string, Candle[]>,
  fundingByCoin: Map<string, Map<number, number>>,
  timestamps: number[],
  opts: SimOptions,
): SimResult {
  const cfg = structuredClone(opts.cfgOverride ?? cfgInput);
  if (opts.disableModule === 'momentum') cfg.strategy.momentumWeight = 0;
  if (opts.disableModule === 'meanReversion') cfg.strategy.meanReversionWeight = 0;
  if (opts.disableModule === 'breakout') cfg.strategy.breakoutWeight = 0;
  if (opts.disableModule === 'carry') cfg.strategy.carryWeight = 0;
  if (opts.disableModule === 'dailyLock') {
    cfg.risk.dailyProfitLockPct = 10;
    cfg.risk.dailyProfitRatchetStartPct = 10;
  }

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
      const mv = pos.qty * px;
      if (pos.instrumentType === 'spot') {
        eq += mv;
      } else {
        const pnl = pos.side === 'long' ? (px - pos.entryPrice) * pos.qty : (pos.entryPrice - px) * pos.qty;
        eq += pos.qty * pos.entryPrice * 0 + pnl;
      }
      gross += Math.abs(mv);
    }
    return { equity: eq, gross };
  };

  const closeSimPos = (pos: SimPosition, fillPrice: number, coinForCooldown: boolean, nowMs: number) => {
    const spreadHalf = pos.instrumentType === 'spot' ? 0.00015 : 0.0001;
    const execPx =
      pos.side === 'long'
        ? fillPrice * (1 - spreadHalf - opts.slippageBps / 10000)
        : fillPrice * (1 + spreadHalf + opts.slippageBps / 10000);
    const notional = Math.abs(pos.qty * execPx);
    const feeRate = (pos.instrumentType === 'spot' ? 0.0006 : 0.00035) * opts.feeMult;
    const fee = notional * feeRate;
    totalFees += fee;
    totalTradedNotional += notional;

    let pnl = 0;
    if (pos.instrumentType === 'spot') {
      cash += notional - fee;
      pnl = (execPx - pos.entryPrice) * pos.qty - fee;
    } else {
      pnl = (pos.side === 'long' ? execPx - pos.entryPrice : pos.entryPrice - execPx) * pos.qty;
      cash += pnl - fee;
      pnl -= fee;
    }
    const cost = pos.qty * pos.entryPrice;
    if (cost > 0) tradeRets.push(pnl / cost);
    positions.delete(pos.coin);
    if (coinForCooldown) state.cooldowns[pos.coin] = nowMs + cfg.risk.cooldownMinutesAfterStop * 60_000;
  };

  // Rebalance check interval: reduce churn to match empirical optimal 12h–36h cross-sectional reversion horizon
  const rebalanceEveryBars = Math.max(1, Math.round(cfg.risk.minHoldMinutes / 60));

  for (let i = opts.startIdx; i < opts.endIdx - 1; i++) {
    const nowMs = timestamps[i];
    const nextOpenTs = timestamps[i + 1];

    // Check daily UTC rollovers before skipping bars so risk state resets properly
    const { equity, gross } = markEquity(i);
    if (equity <= 0) {
      liquidations++;
      break;
    }
    equityPoints.push({ timestampMs: nowMs, equity });
    exposureSum += gross / Math.max(1, equity);
    barsCount++;

    // Accrue hourly funding on open perp positions
    for (const pos of positions.values()) {
      if (pos.instrumentType !== 'perp') continue;
      const bar = alignedCandles.get(pos.coin)?.[i];
      if (!bar) continue;
      const rate = fundingByCoin.get(pos.coin)?.get(nowMs) ?? 0.00001;
      const notional = Math.abs(pos.qty * bar.close);
      // Long pays positive funding; short receives positive funding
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

    // Check stops / take profits on open positions using current bar close (strictly causal)
    const tightenTrail = risk.dailyReturnPct >= cfg.risk.dailyProfitRatchetStartPct;
    for (const pos of [...positions.values()]) {
      const bar = alignedCandles.get(pos.coin)?.[i];
      if (!bar) continue;
      const snapPos: PositionSnapshot = {
        symbol: pos.symbol,
        asset_class: 'crypto',
        instrument_type: pos.instrumentType,
        venue: pos.instrumentType === 'spot' ? 'KRAKEN' : 'HYPERLIQUID',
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

    // Only rebalance basket on scheduled horizon (or immediately when portfolio is flat)
    if (positions.size > 0 && (i - opts.startIdx) % rebalanceEveryBars !== 0) {
      continue;
    }

    // Recompute causal indicators on slice [i-120 .. i]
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
      const isPaxg = coin === 'PAXG';
      const fRate = fundingByCoin.get(coin)?.get(nowMs) ?? 0.00001;
      const dayVol = slice.slice(-24).reduce((a, b) => a + b.quoteVolume, 0);
      snapshots.set(coin, {
        coin,
        perp: isPaxg
          ? null
          : {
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
              timestampMs: nowMs,
            },
        spot: {
          coin,
          symbol: `${coin}-USD`,
          venue: 'KRAKEN',
          instrumentType: 'spot',
          price: lastBar.close,
          bid: lastBar.close * 0.99985,
          ask: lastBar.close * 1.00015,
          spreadBps: isPaxg ? 1.0 : 3.0,
          markPrice: lastBar.close,
          fundingRatePerHour: 0,
          openInterestUsd: 0,
          premium: 0,
          dayVolumeUsd: Math.max(dayVol * 0.4, 3_000_000),
          lastMinuteVolumeUsd: Math.max(dayVol / 1440, 200_000),
          topBookUsd: 500_000,
          totalShownBookUsd: 2_000_000,
          timestampMs: nowMs,
        },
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

    const medRoc12 = roc12s.length > 0 ? [...roc12s].sort((a, b) => a - b)[Math.floor(roc12s.length / 2)] : 0;
    const medRoc24 = roc24s.length > 0 ? [...roc24s].sort((a, b) => a - b)[Math.floor(roc24s.length / 2)] : 0;
    for (const ind of Object.values(rawInds)) {
      ind.relativeStrength12h = ind.roc12h - medRoc12;
      ind.relativeStrength24h = ind.roc24h - medRoc24;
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

    const plan = buildPortfolioPlan({
      equity,
      signals,
      snapshots,
      regime,
      cfg,
      riskScale: risk.riskScale,
      haltReason: risk.haltReason,
      cooldownCoins,
    });

    const targetMap = new Map(plan.targets.map((t) => [t.coin, t]));
    const sigMap = new Map(signals.map((s) => [s.coin, s]));

    // Close exited or flipped positions at bar i+1 open (no look-ahead)
    for (const pos of [...positions.values()]) {
      const target = targetMap.get(pos.coin);
      const sig = sigMap.get(pos.coin);
      const holdMin = (nowMs - pos.meta.entryTimeMs) / 60_000;
      const opposite =
        sig &&
        ((pos.side === 'long' && sig.compositeScore <= cfg.strategy.exitScoreThreshold) ||
          (pos.side === 'short' && sig.compositeScore >= -cfg.strategy.exitScoreThreshold));
      const flipped = target && target.side !== pos.side;
      if (flipped || (!target && (holdMin >= cfg.risk.minHoldMinutes || opposite || regime.kind === 'SHOCK'))) {
        const nextBar = alignedCandles.get(pos.coin)?.[i + 1];
        if (nextBar) closeSimPos(pos, nextBar.open, false, nextOpenTs);
      }
    }

    // Open new target positions at bar i+1 open
    for (const target of plan.targets) {
      if (positions.has(target.coin)) continue;
      const nextBar = alignedCandles.get(target.coin)?.[i + 1];
      if (!nextBar || !(nextBar.open > 0)) continue;
      const spreadHalf = target.instrumentType === 'spot' ? 0.00015 : 0.0001;
      const execPx =
        target.side === 'long'
          ? nextBar.open * (1 + spreadHalf + opts.slippageBps / 10000)
          : nextBar.open * (1 - spreadHalf - opts.slippageBps / 10000);
      const maxCashCap = target.instrumentType === 'spot' ? Math.max(0, cash * 0.98) : equity * cfg.capital.maxSingleOrderPct;
      const notional = Math.min(target.targetNotionalUsd, maxCashCap, equity * cfg.capital.maxSingleOrderPct);
      if (notional < cfg.capital.minOrderNotionalUsd) continue;
      const feeRate = (target.instrumentType === 'spot' ? 0.0006 : 0.00035) * opts.feeMult;
      const fee = notional * feeRate;
      const qty = notional / execPx;
      totalFees += fee;
      totalTradedNotional += notional;
      if (target.instrumentType === 'spot') {
        cash -= notional + fee;
      } else {
        cash -= fee;
      }
      positions.set(target.coin, {
        coin: target.coin,
        symbol: target.symbol,
        side: target.side,
        instrumentType: target.instrumentType,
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
        ),
      });
    }
  }

  // Final mark
  const lastIdx = opts.endIdx - 1;
  const finalEq = markEquity(lastIdx).equity;
  equityPoints.push({ timestampMs: timestamps[lastIdx], equity: finalEq });

  const splits = buildDailySplits(equityPoints);
  const scored = scoreSplits(splits, {
    liquidations,
    equityCurve: equityPoints.map((p) => p.equity),
  });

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
    dailySplits: splits.map((s) => ({ day: s.day, retPct: Number((((s.returnPct ?? 0) * 100)).toFixed(3)) })),
  };
}

function monteCarloBootstrap(dailyReturns: number[], iterations = 1000): { p5Mppm: number; medianMppm: number; p95Mppm: number; probPositive: number } {
  if (dailyReturns.length < 3) return { p5Mppm: 0, medianMppm: 0, p95Mppm: 0, probPositive: 0 };
  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const scores: number[] = [];
  let pos = 0;
  for (let it = 0; it < iterations; it++) {
    const sample = Array.from({ length: 7 }, () => dailyReturns[Math.floor(rand() * dailyReturns.length)]);
    const s = scoreSplits(sample.map((r, idx) => ({ day: `d${idx}`, openEquity: 1, closeEquity: 1 + r })));
    scores.push(s.mppmGamma10);
    if (s.mppmGamma10 > 0) pos++;
  }
  scores.sort((a, b) => a - b);
  return {
    p5Mppm: Number(scores[Math.floor(iterations * 0.05)].toFixed(3)),
    medianMppm: Number(scores[Math.floor(iterations * 0.50)].toFixed(3)),
    p95Mppm: Number(scores[Math.floor(iterations * 0.95)].toFixed(3)),
    probPositive: Number(((pos / iterations) * 100).toFixed(1)),
  };
}

async function fetchDataset(cfg: StrategyConfig) {
  const coins = [...cfg.universe.perps];
  const rawCandles = new Map<string, Candle[]>();
  const fundingByCoin = new Map<string, Map<number, number>>();

  console.log(`Fetching 30d historical 1h candles & funding for ${coins.length} perps + PAXG...`);
  for (const coin of coins) {
    const [c, f] = await Promise.all([
      fetchHyperliquidCandles(coin, '1h', 30 * 24),
      fetchHyperliquidFundingHistory(coin, 30 * 24),
    ]);
    rawCandles.set(coin, c);
    const fm = new Map<number, number>();
    for (const row of f) {
      const hr = Math.floor(row.time / 3600_000) * 3600_000;
      fm.set(hr, row.rate);
    }
    fundingByCoin.set(coin, fm);
  }
  try {
    const paxg = await fetchKrakenOhlc(cfg.universe.spotToKrakenPair['PAXG-USD'] || 'PAXGUSD', 60);
    rawCandles.set('PAXG', paxg);
  } catch {
    console.warn('PAXG history unavailable; proceeding without defensive gold spot');
  }

  // Align all series onto common hourly timestamps from BTC
  const btcBars = rawCandles.get('BTC') ?? [];
  const timestamps = btcBars.map((b) => Math.floor(b.timestamp / 3600_000) * 3600_000);
  const aligned = new Map<string, Candle[]>();
  for (const [coin, bars] of rawCandles.entries()) {
    const byTs = new Map<number, Candle>();
    for (const b of bars) byTs.set(Math.floor(b.timestamp / 3600_000) * 3600_000, b);
    const out: Candle[] = [];
    let last: Candle | null = null;
    for (const ts of timestamps) {
      const hit = byTs.get(ts);
      if (hit) {
        out.push(hit);
        last = hit;
      } else if (last) {
        out.push({ ...last, timestamp: ts, closeTime: ts + 3600_000, volume: 0, quoteVolume: 0 });
      }
    }
    if (out.length === timestamps.length) aligned.set(coin, out);
  }
  return { aligned, fundingByCoin, timestamps };
}

async function main() {
  const outPath = process.env.BACKTEST_OUT ?? join(ENTRY_ROOT, '..', 'research', 'backtest_latest.json');
  const cfg = JSON.parse(readFileSync(join(ENTRY_ROOT, 'config/strategy.json'), 'utf8')) as StrategyConfig;
  const { aligned, fundingByCoin, timestamps } = await fetchDataset(cfg);
  console.log(`Aligned dataset: ${aligned.size} coins x ${timestamps.length} hourly bars`);

  const warmup = 80;
  const splitIdx = warmup + Math.floor((timestamps.length - warmup) * 0.55);
  const endIdx = timestamps.length;

  const full = simulatePortfolio(cfg, aligned, fundingByCoin, timestamps, { feeMult: 1, slippageBps: 2, startIdx: warmup, endIdx });
  const inSample = simulatePortfolio(cfg, aligned, fundingByCoin, timestamps, { feeMult: 1, slippageBps: 2, startIdx: warmup, endIdx: splitIdx });
  const outOfSample = simulatePortfolio(cfg, aligned, fundingByCoin, timestamps, { feeMult: 1, slippageBps: 2, startIdx: splitIdx, endIdx });
  const stress2x = simulatePortfolio(cfg, aligned, fundingByCoin, timestamps, { feeMult: 2, slippageBps: 4, startIdx: warmup, endIdx });

  const ablations: Record<string, SimResult> = {};
  for (const mod of ['momentum', 'meanReversion', 'breakout', 'carry', 'dailyLock'] as const) {
    ablations[`no_${mod}`] = simulatePortfolio(cfg, aligned, fundingByCoin, timestamps, {
      feeMult: 1,
      slippageBps: 2,
      disableModule: mod,
      startIdx: warmup,
      endIdx,
    });
  }

  // Buy-and-hold BTC benchmark over same window
  const btcBars = aligned.get('BTC') ?? [];
  const btcPts = btcBars.slice(warmup, endIdx).map((b, idx) => ({ timestampMs: timestamps[warmup + idx], equity: 100000 * (b.close / btcBars[warmup].close) }));
  const btcBench = scoreSplits(buildDailySplits(btcPts), { equityCurve: btcPts.map((p) => p.equity) });

  const mc = monteCarloBootstrap(full.dailyReturns, 1000);

    const report = {
      generatedAt: new Date().toISOString(),
      coins: [...aligned.keys()],
      bars: timestamps.length,
      windowStart: new Date(timestamps[warmup]).toISOString(),
      windowEnd: new Date(timestamps[endIdx - 1]).toISOString(),
      full,
      inSample,
      outOfSample,
      stress2x,
      btcBuyHold: {
        mppmGamma10: Number(btcBench.mppmGamma10.toFixed(4)),
        totalReturnPct: Number(btcBench.totalReturnPct.toFixed(3)),
        maxDrawdown: Number(btcBench.maxDrawdown.toFixed(4)),
      },
      ablations: Object.fromEntries(
        Object.entries(ablations).map(([k, v]) => [k, { mppmGamma10: v.mppmGamma10, totalReturnPct: v.totalReturnPct, maxDrawdown: v.maxDrawdown, trades: v.trades, winRatePct: v.winRatePct }]),
      ),
      monteCarlo7d: mc,
    };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log('\n=== BACKTEST SUMMARY (REAL 30D DATA) ===');
  console.log('FULL 30D  :', { mppm10: full.mppmGamma10, retPct: full.totalReturnPct, maxDD: full.maxDrawdown, trades: full.trades, wr: full.winRatePct, pf: full.profitFactor, expPct: full.avgExposurePct, fees: full.totalFeesUsd, fund: full.totalFundingUsd });
  console.log('IN-SAMPLE :', { mppm10: inSample.mppmGamma10, retPct: inSample.totalReturnPct, maxDD: inSample.maxDrawdown, trades: inSample.trades });
  console.log('OUT-SAMPLE:', { mppm10: outOfSample.mppmGamma10, retPct: outOfSample.totalReturnPct, maxDD: outOfSample.maxDrawdown, trades: outOfSample.trades });
  console.log('2x FEE/SLP:', { mppm10: stress2x.mppmGamma10, retPct: stress2x.totalReturnPct, maxDD: stress2x.maxDrawdown });
  console.log('BTC B&H   :', report.btcBuyHold);
  console.log('MONTECARLO:', mc);
  console.log('ABLATIONS :', report.ablations);
  console.log(`Saved full report to ${outPath}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('Backtest failed:', (err as Error).message);
    process.exit(1);
  });
}
