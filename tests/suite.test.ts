import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { computeMppm, computeMaxDrawdown, scoreSplits, RUIN_FLOOR } from '../src/scoring/mppm.ts';
import { computeIndicators, ema, rsi } from '../src/signals/indicators.ts';
import { classifyRegime } from '../src/signals/regime.ts';
import { evaluateAssetSignal } from '../src/strategies/ensemble.ts';
import { buildPortfolioPlan } from '../src/portfolio/allocator.ts';
import { evaluatePortfolioRisk, evaluatePositionExit, initPositionMeta } from '../src/risk/riskEngine.ts';
import { buildRaceOrderId, formatPrice, formatQtyDown, isBindOrderId, isValidRaceOrderId } from '../src/execution/predictedClient.ts';
import { computeBindNonce, validatePredictedJson } from '../src/execution/bind.ts';
import { createInitialState } from '../src/monitoring/stateStore.ts';
import { buildEligibilityReport } from '../src/monitoring/eligibility.ts';
import type { AssetMarketSnapshot, Candle, StrategyConfig } from '../src/types.ts';

const ENTRY_ROOT = resolve(import.meta.dirname, '..');
const cfg = JSON.parse(readFileSync(join(ENTRY_ROOT, 'config/strategy.json'), 'utf8')) as StrategyConfig;

function makeCandles(count: number, startPx = 100, trendPct = 0.002, vol = 0.008): Candle[] {
  const out: Candle[] = [];
  let px = startPx;
  const baseTs = Date.UTC(2026, 11, 1, 0, 0, 0);
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.4) * vol;
    const next = px * (1 + trendPct + wave);
    const high = Math.max(px, next) * (1 + vol * 0.5);
    const low = Math.min(px, next) * (1 - vol * 0.5);
    out.push({
      timestamp: baseTs + i * 3600_000,
      closeTime: baseTs + (i + 1) * 3600_000,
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

test('MPPM(gamma=10) penalizes variance and enforces ruin/liquidation floor', () => {
  const steady = computeMppm([0.01, 0.01, 0.01, 0.01], 10, 0, 365);
  const volatile = computeMppm([0.06, -0.04, 0.06, -0.04], 10, 0, 365);
  assert.ok(steady > volatile, `Expected steady (${steady}) > volatile (${volatile})`);
  assert.ok(steady > 3.0 && steady < 4.5, `Unexpected steady MPPM: ${steady}`);

  const ruined = scoreSplits(
    [{ day: '2026-12-29', openEquity: 100000, closeEquity: 105000 }],
    { liquidations: 1 },
  );
  assert.equal(ruined.mppmGamma10, RUIN_FLOOR);
  assert.equal(ruined.maxDrawdown, 1);
  assert.equal(ruined.liquidatedOrRuined, true);

  assert.ok(Math.abs(computeMaxDrawdown([100, 110, 99, 105]) - 0.1) < 1e-9);
});

test('Indicators are strictly causal (no look-ahead bias)', () => {
  const candles = makeCandles(120, 48000, 0.001, 0.005);
  const full = computeIndicators(candles.slice(0, 80), [], 2.0, 0);
  // Mutate future bars beyond index 79 and confirm slice [0..79] output is unchanged
  const mutated = candles.map((c, idx) => (idx >= 80 ? { ...c, close: c.close * 10, high: c.high * 12 } : c));
  const check = computeIndicators(mutated.slice(0, 80), [], 2.0, 0);
  assert.deepEqual(full, check);
  assert.ok(ema([1, 2, 3, 4, 5], 3).slice(0, 2).every(Number.isNaN));
  assert.ok(Number.isFinite(rsi(candles.map((c) => c.close), 14).at(-1)!));
});

test('Regime classifier detects TRENDING_UP and SHOCK', () => {
  const upCandles = makeCandles(100, 45000, 0.006, 0.004);
  const upInd = computeIndicators(upCandles, [], 2.0, 0)!;
  const regUp = classifyRegime({ BTC: upInd, ETH: upInd, SOL: upInd }, cfg.regime);
  assert.equal(regUp.kind, 'TRENDING_UP');

  const shockInd = { ...upInd, roc15m4: -0.055 };
  const regShock = classifyRegime({ BTC: shockInd, ETH: upInd }, cfg.regime);
  assert.equal(regShock.kind, 'SHOCK');
  assert.equal(regShock.shockDetected, true);
});

test('Allocator enforces 22% single-position cap, volume cap, and logs cashReason', () => {
  const candles = makeCandles(100, 50000, 0.005, 0.004);
  const ind = computeIndicators(candles, [], 2.0, 0)!;
  const reg = classifyRegime({ BTC: ind, ETH: ind, SOL: ind }, cfg.regime);
  const snapshots = new Map<string, AssetMarketSnapshot>();
  const signals = ['BTC', 'ETH', 'SOL', 'HYPE', 'ZEC'].map((coin) => {
    const snap: AssetMarketSnapshot = {
      coin,
      perp: {
        coin,
        symbol: `${coin}-PERP.HYPERLIQUID`,
        venue: 'HYPERLIQUID',
        instrumentType: 'perp',
        price: 100,
        bid: 99.99,
        ask: 100.01,
        spreadBps: 2,
        markPrice: 100,
        fundingRatePerHour: 0.00001,
        openInterestUsd: 1e8,
        premium: 0,
        dayVolumeUsd: 1e8,
        lastMinuteVolumeUsd: 1e6,
        topBookUsd: 5e5,
        totalShownBookUsd: 5e6,
        timestampMs: Date.now(),
      },
      spot: {
        coin,
        symbol: `${coin}-USD`,
        venue: 'KRAKEN',
        instrumentType: 'spot',
        price: 100,
        bid: 99.99,
        ask: 100.01,
        spreadBps: 2,
        markPrice: 100,
        fundingRatePerHour: 0,
        openInterestUsd: 0,
        premium: 0,
        dayVolumeUsd: 5e7,
        lastMinuteVolumeUsd: 5e5,
        topBookUsd: 5e5,
        totalShownBookUsd: 2e6,
        timestampMs: Date.now(),
      },
      candles1h: candles,
      candles15m: [],
      candles5m: [],
      fundingHistory: [],
      source: 'test',
      fetchedAtMs: Date.now(),
      stale: false,
      divergencePct: 0,
    };
    snapshots.set(coin, snap);
    return evaluateAssetSignal(snap, ind, reg, cfg);
  });

  const plan = buildPortfolioPlan({
    equity: 100000,
    signals,
    snapshots,
    regime: reg,
    cfg,
    riskScale: 1,
  });
  assert.ok(plan.targets.length >= 3);
  for (const t of plan.targets) {
    assert.ok(t.targetWeight <= cfg.capital.maxSinglePositionPct + 1e-6);
  }
  assert.ok(plan.totalTargetWeight <= cfg.capital.maxGrossExposure + 1e-6);
  assert.ok(plan.cashReason.length > 0);
});

test('Risk engine enforces daily loss breaker, kill switch, profit lock, and trailing stop', () => {
  const s = createInitialState('abcdef12', 100000, '2026-12-29T00:00:00Z');
  const now = Date.parse('2026-12-29T12:00:00Z');

  // Hard daily loss (-3.0%, past configured -2.8% breaker)
  const lossDec = evaluatePortfolioRisk(s, 97000, now, cfg.risk);
  assert.equal(lossDec.flattenAll, true);
  assert.equal(lossDec.riskScale, 0);

  // Profit lock (+3.6%, past configured +3.2% lock)
  const s2 = createInitialState('abcdef12', 100000, '2026-12-29T00:00:00Z');
  const lockDec = evaluatePortfolioRisk(s2, 103600, now, cfg.risk);
  assert.equal(lockDec.flattenAll, true);
  assert.match(lockDec.haltReason ?? '', /DAILY_PROFIT_LOCK/);

  // Max drawdown kill switch (-8.5%, past configured -8.0% hard breaker)
  const s3 = createInitialState('abcdef12', 100000, '2026-12-29T00:00:00Z');
  s3.peakEquity = 100000;
  s3.dailyOpenEquity = 94000;
  const ddDec = evaluatePortfolioRisk(s3, 91500, now, cfg.risk);
  assert.equal(ddDec.flattenAll, true);
  assert.equal(s3.globalKillSwitch, true);

  // Trailing stop & liquidation guard
  const meta = initPositionMeta('BTC-PERP.HYPERLIQUID', 'BTC', 'long', 50000, 0.015, now, cfg.risk, 0.6, 'test');
  const pos = {
    symbol: 'BTC-PERP.HYPERLIQUID',
    asset_class: 'crypto',
    instrument_type: 'perp',
    venue: 'HYPERLIQUID',
    qty: '0.2',
    avg_cost: '50000',
    mark_price: '51500',
    market_value: '10300',
    liquidation_price: '48000',
  };
  const liqExit = evaluatePositionExit(pos, meta, 51500, now + 60_000, cfg.risk);
  assert.equal(liqExit.shouldExit, true);
  assert.match(liqExit.reason ?? '', /liquidation_buffer_guard/);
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
