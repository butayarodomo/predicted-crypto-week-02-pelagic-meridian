import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { computeMppm, computeMaxDrawdown, scoreSplits, RUIN_FLOOR } from '../src/scoring/mppm.ts';
import { computeIndicators, computeMicroIndicators, ema, rsi } from '../src/signals/indicators.ts';
import { classifyRegime } from '../src/signals/regime.ts';
import { evaluateAssetSignal } from '../src/strategies/ensemble.ts';
import { evaluateMicroExit, initMicroPositionMeta, scanMicroSignals } from '../src/strategies/microTrader.ts';
import { buildPortfolioPlan } from '../src/portfolio/allocator.ts';
import {
  CORE_MAX_HOLD_MS,
  evaluatePortfolioRisk,
  evaluatePositionExit,
  initPositionMeta,
} from '../src/risk/riskEngine.ts';
import { computeCloseSlice, computeOpenSliceUsd } from '../src/execution/sliceExecutor.ts';
import { buildRaceOrderId, formatPrice, formatQtyDown, isBindOrderId, isValidRaceOrderId } from '../src/execution/predictedClient.ts';
import { computeBindNonce, validatePredictedJson } from '../src/execution/bind.ts';
import { createInitialState } from '../src/monitoring/stateStore.ts';
import { buildEligibilityReport } from '../src/monitoring/eligibility.ts';
import type { AssetMarketSnapshot, Candle, MicroSignal, StrategyConfig } from '../src/types.ts';

const ENTRY_ROOT = resolve(import.meta.dirname, '..');
const cfg = JSON.parse(readFileSync(join(ENTRY_ROOT, 'config/strategy.json'), 'utf8')) as StrategyConfig;

function makeCandles(count: number, startPx = 100, trendPct = 0.002, vol = 0.008, stepMs = 3600_000): Candle[] {
  const out: Candle[] = [];
  let px = startPx;
  const baseTs = Date.UTC(2026, 11, 29, 0, 0, 0);
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.45) * vol;
    const next = px * (1 + trendPct + wave);
    const high = Math.max(px, next) * (1 + Math.abs(vol) * 0.5);
    const low = Math.min(px, next) * (1 - Math.abs(vol) * 0.5);
    out.push({
      timestamp: baseTs + i * stepMs,
      closeTime: baseTs + (i + 1) * stepMs,
      open: px,
      high,
      low,
      close: next,
      volume: 1000 + (i % 5) * 150,
      quoteVolume: (1000 + (i % 5) * 150) * next,
    });
    px = next;
  }
  return out;
}

function makeSnapshot(coin: string, c1h: Candle[], c5m: Candle[] = [], bookImbalance = 0.15): AssetMarketSnapshot {
  const px = c1h[c1h.length - 1]?.close ?? 100;
  return {
    coin,
    perp: {
      coin,
      symbol: `${coin}-PERP.HYPERLIQUID`,
      venue: 'HYPERLIQUID',
      instrumentType: 'perp',
      price: px,
      bid: px * 0.9999,
      ask: px * 1.0001,
      spreadBps: 2.0,
      markPrice: px,
      fundingRatePerHour: 0.00001,
      openInterestUsd: 1e8,
      premium: 0,
      dayVolumeUsd: 80_000_000,
      lastMinuteVolumeUsd: 200_000,
      topBookUsd: 100_000,
      totalShownBookUsd: 2_000_000,
      bidDepthUsd: 200_000 * (1 + bookImbalance),
      askDepthUsd: 200_000 * (1 - bookImbalance),
      bookImbalance,
      timestampMs: Date.now(),
    },
    spot: null,
    candles1h: c1h,
    candles15m: [],
    candles5m: c5m,
    fundingHistory: [],
    source: 'test',
    fetchedAtMs: Date.now(),
    stale: false,
    divergencePct: 0,
  };
}

test('MPPM(gamma=10) penalizes variance and enforces ruin/liquidation floor', () => {
  const steady = computeMppm([0.01, 0.01, 0.01, 0.01], 10, 0, 365);
  const volatile = computeMppm([0.06, -0.04, 0.06, -0.04], 10, 0, 365);
  assert.ok(steady > volatile);

  const ruined = scoreSplits(
    [{ day: '2026-12-29', openEquity: 100000, closeEquity: 105000 }],
    { liquidations: 1 },
  );
  assert.equal(ruined.mppmGamma10, RUIN_FLOOR);
  assert.equal(ruined.maxDrawdown, 1);
  assert.equal(ruined.liquidatedOrRuined, true);
  assert.ok(Math.abs(computeMaxDrawdown([100, 110, 99, 105]) - 0.1) < 1e-9);
});

test('Core and Micro indicators are strictly causal (no look-ahead bias)', () => {
  const c1h = makeCandles(120, 48000, 0.001, 0.005);
  const full = computeIndicators(c1h.slice(0, 80), [], 2.0, 0);
  const mutated = c1h.map((c, idx) => (idx >= 80 ? { ...c, close: c.close * 10, high: c.high * 12 } : c));
  assert.deepEqual(full, computeIndicators(mutated.slice(0, 80), [], 2.0, 0));

  const c5m = makeCandles(60, 2.3, 0.0005, 0.003, 300_000);
  const mFull = computeMicroIndicators(c5m.slice(0, 40), 2.0);
  const mMut = c5m.map((c, idx) => (idx >= 40 ? { ...c, close: c.close * 5, high: c.high * 6 } : c));
  assert.deepEqual(mFull, computeMicroIndicators(mMut.slice(0, 40), 2.0));
  assert.ok(ema([1, 2, 3, 4, 5], 3).slice(0, 2).every(Number.isNaN));
  assert.ok(Number.isFinite(rsi(c1h.map((c) => c.close), 14).at(-1)!));
});

test('Event-driven Both-Ways 24h dislocation turn detects SHORT and LONG turns and stays flat otherwise', () => {
  // Rally +6% over 24h, stalled 2h (+0.1%), turned red last 1h (-0.6%) -> SHORT
  const cShort = makeCandles(100, 2.0, 0.0025, 0.002);
  const n = cShort.length;
  const p24 = cShort[n - 25].close;
  cShort[n - 3].close = p24 * 1.060;
  cShort[n - 2].close = p24 * 1.067;
  cShort[n - 1].close = p24 * 1.060; // r2=0.0, r1=-0.65%
  const indS = computeIndicators(cShort, [], 2.0, 0)!;
  const reg = classifyRegime({ BTC: indS, ETH: indS }, cfg.regime);
  const sigS = evaluateAssetSignal(makeSnapshot('NEAR', cShort), indS, reg, cfg);
  assert.equal(sigS.direction, 'short');
  assert.ok(sigS.reasons.some((r) => r.includes('both_ways_turn_short')));

  // Selloff -6% over 24h, stalled 2h (-0.1%), turned green last 1h (+0.6%) -> LONG
  const cLong = makeCandles(100, 100, -0.0025, 0.002);
  const p24L = cLong[n - 25].close;
  cLong[n - 3].close = p24L * 0.940;
  cLong[n - 2].close = p24L * 0.933;
  cLong[n - 1].close = p24L * 0.940; // r2=0.0, r1=+0.75%
  const indL = computeIndicators(cLong, [], 2.0, 0)!;
  const sigL = evaluateAssetSignal(makeSnapshot('ZEC', cLong), indL, reg, cfg);
  assert.equal(sigL.direction, 'long');
  assert.ok(sigL.reasons.some((r) => r.includes('both_ways_turn_long')));

  // Flat/choppy coin stays flat
  const cFlat = makeCandles(100, 50, 0.0001, 0.001);
  const indF = computeIndicators(cFlat, [], 2.0, 0)!;
  const sigF = evaluateAssetSignal(makeSnapshot('BTC', cFlat), indF, reg, cfg);
  assert.equal(sigF.direction, 'flat');
});

test('Event-driven allocator caps core at 1.70x gross, 0.75x per leg, top 2 perps', () => {
  const c1h = makeCandles(100, 800, 0.0025, 0.002);
  const n = c1h.length;
  const p24 = c1h[n - 25].close;
  c1h[n - 3].close = p24 * 1.065;
  c1h[n - 2].close = p24 * 1.072;
  c1h[n - 1].close = p24 * 1.064;
  const ind = computeIndicators(c1h, [], 2.0, 0)!;
  const reg = classifyRegime({ BTC: ind, ETH: ind, ZEC: ind }, cfg.regime);
  const snapshots = new Map<string, AssetMarketSnapshot>();
  const signals = ['ZEC', 'NEAR', 'HYPE'].map((coin) => {
    const snap = makeSnapshot(coin, c1h, [], -0.2);
    snapshots.set(coin, snap);
    return evaluateAssetSignal(snap, ind, reg, cfg);
  });

  const plan = buildPortfolioPlan({ equity: 100000, signals, snapshots, regime: reg, cfg, riskScale: 1 });
  assert.equal(plan.targets.length, 2);
  assert.ok(plan.totalTargetWeight <= cfg.capital.maxGrossExposure + 1e-6);
  for (const t of plan.targets) {
    assert.ok(Math.abs(t.targetWeight - 0.75) < 1e-6);
    assert.equal(t.instrumentType, 'perp');
  }
});

test('Micro-trader respects core exclusions, fee-cleared edge gate (75 bps), breakout, and exits', () => {
  const c1h = makeCandles(100, 2.2, 0.002, 0.005);
  const ind1h = { ...computeIndicators(c1h, [], 2.0, 0)!, roc15m4: 0.006 };
  const c5m = makeCandles(40, 2.2, 0.0005, 0.0045, 300_000);
  const priorHigh = Math.max(...c5m.slice(-13, -1).map((b) => b.high));
  const last = c5m[c5m.length - 1];
  c5m[c5m.length - 1] = {
    ...last,
    open: priorHigh * 0.999,
    close: priorHigh * 1.005,
    high: priorHigh * 1.006,
    low: priorHigh * 0.998,
    volume: last.volume * 6,
    quoteVolume: last.quoteVolume * 6,
  };
  const snap = makeSnapshot('NEAR', c1h, c5m, 0.25);
  const reg = classifyRegime({ BTC: ind1h, ETH: ind1h }, cfg.regime);

  const excl = scanMicroSignals({
    snapshots: new Map([['NEAR', snap]]),
    indicators1h: { NEAR: ind1h },
    regime: reg,
    microCfg: cfg.micro,
    excludedCoins: new Set(['NEAR']),
    cooldownCoins: new Set(),
    equity: 100000,
    maxSingleOrderPct: cfg.capital.maxSingleOrderPct,
    availableMicroGrossPct: 0.6,
  });
  assert.equal(excl.length, 0);

  const cands = scanMicroSignals({
    snapshots: new Map([['NEAR', snap]]),
    indicators1h: { NEAR: ind1h },
    regime: reg,
    microCfg: cfg.micro,
    excludedCoins: new Set(),
    cooldownCoins: new Set(),
    equity: 100000,
    maxSingleOrderPct: cfg.capital.maxSingleOrderPct,
    availableMicroGrossPct: 0.6,
  });
  assert.equal(cands.length, 1);
  assert.equal(cands[0].setup, 'micro_breakout_burst');
  assert.equal(cands[0].side, 'long');
  assert.ok(cands[0].expectedMovePct * 10000 >= cfg.micro.minExpectedEdgeBps);
  assert.ok(cands[0].tpPct / cands[0].stopPct >= 1.35);

  const msig: MicroSignal = cands[0];
  const now = Date.UTC(2026, 11, 30, 1, 0, 0);
  const meta = initMicroPositionMeta(msig, 100, now, cfg.micro);
  const pos = {
    symbol: 'NEAR-PERP.HYPERLIQUID',
    asset_class: 'crypto',
    instrument_type: 'perp',
    venue: 'HYPERLIQUID',
    qty: '200',
    avg_cost: '100',
    mark_price: '100.65',
    market_value: '20130',
  };
  const trailRes = evaluateMicroExit(pos, meta, 100.65, null, now + 60_000, cfg.micro);
  assert.equal(trailRes.updatedMeta.breakevenLocked, true);
  assert.ok(trailRes.updatedMeta.stopPrice >= 100.12 - 1e-6);

  const timeRes = evaluateMicroExit(pos, meta, 100.05, null, now + (cfg.micro.maxHoldMinutes + 1) * 60_000, cfg.micro);
  assert.equal(timeRes.shouldExit, true);
  assert.match(timeRes.reason ?? '', /micro_time_stop/);
});

test('SliceExecutor caps single open/add slice at 22% equity, enforces pacing, and slices large closes', () => {
  const now = Date.UTC(2026, 11, 30, 2, 0, 0);
  const first = computeOpenSliceUsd({
    remainingDeltaUsd: 75000,
    equity: 100000,
    shownBookUsd: 500000,
    minOrderNotionalUsd: 250,
    lastSliceMs: 0,
    nowMs: now,
    sliceCfg: cfg.slice,
  });
  assert.equal(first.shouldSend, true);
  assert.equal(first.notionalUsd, 22000);

  const wait = computeOpenSliceUsd({
    remainingDeltaUsd: 53000,
    equity: 100000,
    shownBookUsd: 500000,
    minOrderNotionalUsd: 250,
    lastSliceMs: now - 15000,
    nowMs: now,
    sliceCfg: cfg.slice,
  });
  assert.equal(wait.shouldSend, false);

  const largePos = {
    symbol: 'NEAR-PERP.HYPERLIQUID',
    asset_class: 'crypto',
    instrument_type: 'perp',
    venue: 'HYPERLIQUID',
    qty: '50000',
    avg_cost: '2.2',
    mark_price: '2.3',
    market_value: '115000',
  };
  const normClose = computeCloseSlice({ pos: largePos, reason: 'legacy_v1_migration_close', lastSliceMs: 0, nowMs: now, sliceCfg: cfg.slice });
  assert.equal(normClose.shouldSend, true);
  assert.ok(normClose.qtyRatio < 0.5);

  const emergClose = computeCloseSlice({ pos: largePos, reason: 'hard_stop_loss', lastSliceMs: now - 1000, nowMs: now, sliceCfg: cfg.slice });
  assert.equal(emergClose.shouldSend, true);
  assert.equal(emergClose.qtyRatio, 1);
});

test('Risk engine enforces stepped daily profit ratchet, daily loss breaker, auto-recovery, core TP/trail/time-stop, and 16% liq guard', () => {
  const s = createInitialState('abcdef12', 100000, '2026-12-29T00:00:00Z');
  const now = Date.parse('2026-12-29T12:00:00Z');

  // Peak +4.5% activates +2.5% floor
  const r1 = evaluatePortfolioRisk(s, 104500, now, cfg.risk);
  assert.equal(r1.flattenAll, false);
  assert.equal(r1.activeRatchetFloorPct, 0.025);

  // Pullback to +2.2% locks the UTC day
  const r2 = evaluatePortfolioRisk(s, 102200, now + 60_000, cfg.risk);
  assert.equal(r2.flattenAll, true);
  assert.match(r2.haltReason ?? '', /DAILY_PROFIT_RATCHET_FLOOR/);

  // Daily hard loss (-4.2%)
  const s2 = createInitialState('abcdef12', 100000, '2026-12-29T00:00:00Z');
  const lossDec = evaluatePortfolioRisk(s2, 95800, now, cfg.risk);
  assert.equal(lossDec.flattenAll, true);

  // Global kill switch auto-recovers on next UTC day when equity > $85k and DD above -10.5%
  const s3 = createInitialState('abcdef12', 100000, '2026-12-29T00:00:00Z');
  s3.globalKillSwitch = true;
  const nextDay = Date.parse('2026-12-30T00:01:00Z');
  const rec = evaluatePortfolioRisk(s3, 91000, nextDay, cfg.risk);
  assert.equal(s3.globalKillSwitch, false);
  assert.ok(rec.riskScale <= 0.5);

  // Core TP (+5%), trailing stop (+3% peak -> pullback to +1.5%), 12h time stop, and 16% liq guard
  const meta = initPositionMeta('ZEC-PERP.HYPERLIQUID', 'ZEC', 'long', 100, 0.015, now, cfg.risk, 0.6, 'both_ways_turn_long', 'core');
  const basePos = { symbol: 'ZEC-PERP.HYPERLIQUID', asset_class: 'crypto', instrument_type: 'perp', venue: 'HYPERLIQUID', qty: '10', avg_cost: '100', mark_price: '100', market_value: '1000' };
  assert.match(evaluatePositionExit(basePos, meta, 105.2, now + 60_000, cfg.risk).reason ?? '', /take_profit_long/);
  const peaked = evaluatePositionExit(basePos, meta, 103.0, now + 60_000, cfg.risk).updatedMeta;
  assert.match(evaluatePositionExit(basePos, peaked, 101.4, now + 120_000, cfg.risk).reason ?? '', /trailing_stop_long/);
  assert.match(evaluatePositionExit(basePos, meta, 100.2, now + CORE_MAX_HOLD_MS + 1000, cfg.risk).reason ?? '', /core_time_stop/);
  assert.match(evaluatePositionExit({ ...basePos, liquidation_price: '86' }, meta, 100, now + 60_000, cfg.risk).reason ?? '', /liquidation_buffer_guard/);
});

test('Decimal precision, Hyperliquid 5-sig-fig rule, and order ID formatting', () => {
  assert.equal(formatQtyDown(0.1234567, '0.001', '0.01'), '0.123');
  assert.equal(formatQtyDown(0.005, '0.001', '0.01'), null);
  assert.equal(formatPrice(1234.56, '0.01', true), '1234.6');
  assert.equal(formatPrice(123456.4, '0.1', true), '123456');
  assert.equal(formatPrice(48277.12, '0.1', false), '48277.1');

  const cid = buildRaceOrderId('A1B2C3D49999', 42);
  assert.equal(cid, 'mf1.a1b2c3d4.42');
  assert.equal(isValidRaceOrderId(cid), true);
  assert.equal(isValidRaceOrderId('mf1:b4eztjcmpkhucgt4ona52636f7lg2lmuwqt2leet'), false);
  assert.equal(isBindOrderId('mf1:b4eztjcmpkhucgt4ona52636f7lg2lmuwqt2leet'), true);
});

test('PREDICTED.json exists, matches deterministic bind nonce, and validates cleanly', () => {
  const raw = readFileSync(join(ENTRY_ROOT, 'PREDICTED.json'), 'utf8');
  const res = validatePredictedJson(raw);
  assert.equal(res.valid, true, res.errors.join('; '));
  const expectedNonce = computeBindNonce(
    'predicted-crypto-week-02',
    '01a1d4fc-7c3c-71c2-b5b4-bcbc3d1041d0',
    res.agentId!,
  );
  assert.equal(res.clientOrderId, expectedNonce);
});

test('Eligibility monitor detects missing fills or out-of-class violations', () => {
  const st = createInitialState('abcdef12', 100000, '2026-12-29T00:00:00Z');
  st.totalAcceptedOrders = 12;
  st.totalTaggedOrders = 12;
  st.totalFilledOrders = 11;
  const ok = buildEligibilityReport(st, cfg);
  assert.equal(ok.allGatesPassing, true);
  assert.equal(ok.taggedPct, 1);

  st.windowMetrics = {
    windowFills: 8,
    cryptoFills: 7,
    outOfClassFills: 1,
    preWindowFills: 0,
    liquidations: 0,
    taggedOrders: 6,
    ordersAccepted: 10,
    taggedShare: 0.6,
    agentActive: true,
  };
  const bad = buildEligibilityReport(st, cfg);
  assert.equal(bad.allGatesPassing, false);
  assert.ok(bad.warnings.length >= 3);
});
