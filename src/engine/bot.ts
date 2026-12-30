// Autonomous dual-engine live execution bot for Pelagic Meridian Crypto v2 (predicted-crypto-week-02).
//   Sleeve A (Core — Event-Driven Both-Ways 24h Dislocation Turn):
//     Holds up to 2 concentrated Hyperliquid perps (0.75x each, <=1.70x gross) entered via paced
//     SliceExecutor orders (<=22% equity per order, >=50s spacing). Positions stay open until
//     dedicated exit triggers fire (SL -4%, TP +5%, trailing +2.5%/1.4%, 12h time stop, or opposite flip).
//   Sleeve B (Micro-Trade Desk — Fee-Cleared 5m/15m Intraday Engine):
//     Runs on non-overlapping symbols (max 2 concurrent, <=0.60x gross, <=20% clip, combined <=2.30x)
//     with strict fee gate (expectedMove >= 75 bps, atr5m >= 0.30%, spread <= 6 bps) and 120m time stop.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchMarketSnapshots } from '../market_data/feed.ts';
import { buildEligibilityReport } from '../monitoring/eligibility.ts';
import { StateStore } from '../monitoring/stateStore.ts';
import { buildPortfolioPlan } from '../portfolio/allocator.ts';
import { evaluatePortfolioRisk, evaluatePositionExit, initPositionMeta } from '../risk/riskEngine.ts';
import { computeIndicators, computeMicroIndicators } from '../signals/indicators.ts';
import { classifyRegime } from '../signals/regime.ts';
import { evaluateAssetSignal } from '../strategies/ensemble.ts';
import { evaluateMicroExit, initMicroPositionMeta, scanMicroSignals } from '../strategies/microTrader.ts';
import { computeCloseSlice, computeOpenSliceUsd } from '../execution/sliceExecutor.ts';
import {
  PredictedClient,
  buildRaceOrderId,
  formatQtyDown,
  isBindOrderId,
} from '../execution/predictedClient.ts';
import type {
  AssetMarketSnapshot,
  BotState,
  IndicatorSnapshot,
  InstrumentSpec,
  MicroSignal,
  PositionSnapshot,
  StrategyConfig,
  TargetAllocation,
} from '../types.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENTRY_ROOT = resolve(__dirname, '../..');
const CORE_NORMAL_COOLDOWN_MS = 180 * 60_000; // 3h after normal core exit

function loadConfig(): StrategyConfig {
  const cfgPath = process.env.BOT_CONFIG_PATH ?? join(ENTRY_ROOT, 'config/strategy.json');
  return JSON.parse(readFileSync(cfgPath, 'utf8')) as StrategyConfig;
}

function getEnv(name: string, fallback = ''): string {
  return process.env[name]?.trim() || fallback;
}

function posCoin(symbol: string): string {
  return symbol.replace(/-PERP\.HYPERLIQUID$/, '').replace(/-USD$/, '');
}

export class TradingBot {
  private readonly cfg: StrategyConfig;
  private readonly client: PredictedClient;
  private readonly store: StateStore;
  private readonly handle: string;
  private readonly commit8: string;
  private readonly dryRun: boolean;
  private instruments = new Map<string, InstrumentSpec>();
  private state: BotState;
  private stopping = false;
  private lastFullCycleMs = 0;
  private lastSnapshots: Map<string, AssetMarketSnapshot> = new Map();
  private lastRawInds: Record<string, IndicatorSnapshot> = {};
  private activeCoreTargets = new Map<string, TargetAllocation>(); // symbol -> pending/active target
  private corePendingCloseSymbols = new Map<string, string>(); // symbol -> reason

  constructor() {
    this.cfg = loadConfig();
    const apiKey = getEnv('CT_API_KEY');
    if (!apiKey) throw new Error('Missing CT_API_KEY');
    this.handle = getEnv('PREDICTED_AGENT_HANDLE');
    const commitSha = getEnv('BOT_COMMIT_SHA');
    if (!/^[0-9a-f]{8,40}$/i.test(commitSha)) {
      throw new Error('BOT_COMMIT_SHA must be at least 8 hex characters so orders tag as mf1.<commit8>.<n>');
    }
    this.commit8 = commitSha.toLowerCase().slice(0, 8);
    this.dryRun = getEnv('BOT_DRY_RUN') === '1';
    const stateDir = getEnv('BOT_STATE_DIR', join(ENTRY_ROOT, 'logs'));
    this.store = new StateStore(stateDir);
    this.client = new PredictedClient({
      baseUrl: getEnv('PREDICTED_API_URL', getEnv('CT_API_URL', 'https://api.predicted.gg')),
      apiKey,
      receiptsDir: stateDir,
    });
    this.state = this.store.load(this.commit8, 100000);
  }

  private nextClientOrderId(): string {
    this.state.orderSeq += 1;
    this.store.save(this.state);
    return buildRaceOrderId(this.commit8, this.state.orderSeq);
  }

  private async reconcileAccount(syncOrdersAndWindow = false): Promise<{
    equity: number;
    cash: number;
    buyingPower: number;
    positions: PositionSnapshot[];
    openOrdersCount: number;
  }> {
    const [account, positions] = await Promise.all([this.client.getAccount(), this.client.getPositions()]);
    const equity = Number(account.equity || 0);
    const cash = Number(account.cash || 0);
    const buyingPower = Number(account.buying_power || 0);
    this.state.lastEquity = equity;
    this.state.lastCash = cash;
    this.state.lastBuyingPower = buyingPower;
    const liveGross = positions.reduce((a, p) => a + Math.abs(Number(p.market_value || 0)), 0);
    this.state.lastGrossExposure =
      liveGross > 0
        ? liveGross
        : Math.abs(Number(account.long_market_value || 0)) + Math.abs(Number(account.short_market_value || 0));

    const liveSymbols = new Set<string>();
    for (const p of positions) {
      const q = Number(p.qty);
      if (!Number.isFinite(q) || q === 0) continue;
      liveSymbols.add(p.symbol);
      const existing = this.state.trackedPositions[p.symbol];
      if (!existing) {
        const mark = Number(p.mark_price || p.avg_cost || 0);
        const side = q > 0 ? 'long' : 'short';
        this.state.trackedPositions[p.symbol] = initPositionMeta(
          p.symbol,
          posCoin(p.symbol),
          side,
          Number(p.avg_cost || mark),
          0.015,
          Date.now(),
          this.cfg.risk,
          0.3,
          'reconciled_on_startup',
          'core',
        );
      } else {
        if (existing.sleeve !== 'core' && existing.sleeve !== 'micro') {
          existing.sleeve = 'core';
        }
        const avgCost = Number(p.avg_cost || 0);
        if (avgCost > 0) {
          existing.entryPrice = avgCost;
        }
      }
    }
    for (const sym of Object.keys(this.state.trackedPositions)) {
      if (!liveSymbols.has(sym) && Date.now() - (this.state.trackedPositions[sym]?.entryTimeMs ?? 0) > 15_000) {
        delete this.state.trackedPositions[sym];
        this.corePendingCloseSymbols.delete(sym);
        this.activeCoreTargets.delete(sym);
      }
    }

    let openOrdersCount = 0;
    if (syncOrdersAndWindow) {
      const orders = await this.client.getOrders({ limit: 200 });
      let maxSeq = this.state.orderSeq;
      let accepted = 0;
      let tagged = 0;
      let filled = 0;
      for (const o of orders) {
        if (o.status === 'accepted' || o.status === 'open' || o.status === 'new' || o.status === 'partially_filled') {
          openOrdersCount++;
        }
        const cid = o.client_order_id || '';
        if (isBindOrderId(cid)) continue;
        if (o.status !== 'rejected') accepted++;
        if (/^mf1\.[0-9a-f]{8}\.[1-9][0-9]*$/.test(cid)) {
          tagged++;
          const m = cid.match(/^mf1\.[0-9a-f]{8}\.([0-9]+)$/);
          if (m && cid.startsWith(`mf1.${this.commit8}.`)) {
            const n = Number(m[1]);
            if (n > maxSeq) maxSeq = n;
          }
        }
        if (Number(o.filled_qty || 0) > 0) filled++;
      }
      this.state.orderSeq = maxSeq;
      this.state.totalAcceptedOrders = Math.max(this.state.totalAcceptedOrders, accepted);
      this.state.totalTaggedOrders = Math.max(this.state.totalTaggedOrders, tagged);
      this.state.totalFilledOrders = Math.max(this.state.totalFilledOrders, filled);

      if (this.handle) {
        try {
          const win = await this.client.getWindowSnapshot(
            this.handle,
            this.cfg.raceStartUtc,
            this.cfg.raceEndUtc,
          );
          const gates = (win.gates ?? {}) as Record<string, unknown>;
          const agentObj = (win.agent ?? {}) as Record<string, unknown>;
          const ordAcc = Number(gates.orders_accepted ?? this.state.totalAcceptedOrders);
          const ordTag = Number(gates.tagged_orders ?? this.state.totalTaggedOrders);
          this.state.windowMetrics = {
            windowFills: Number(gates.window_fills ?? this.state.totalFilledOrders),
            cryptoFills: Number(gates.window_fills ?? this.state.totalFilledOrders) - Number(gates.out_of_class_fills ?? 0),
            outOfClassFills: Number(gates.out_of_class_fills ?? 0),
            preWindowFills: Number(gates.pre_window_fills ?? 0),
            liquidations: Number(gates.liquidations ?? 0),
            taggedOrders: ordTag,
            ordersAccepted: ordAcc,
            taggedShare: ordAcc > 0 ? ordTag / ordAcc : 1,
            agentActive: String(agentObj.status ?? 'active') === 'active',
          };
        } catch (err) {
          this.store.log('WARN', 'window_snapshot_fetch_failed', { error: (err as Error).message });
        }
      }
      this.state.lastReconcileMs = Date.now();
    }

    this.store.save(this.state);
    return { equity, cash, buyingPower, positions, openOrdersCount };
  }

  private async closePositionSliced(pos: PositionSnapshot, reason: string): Promise<{ sent: boolean; fullyClosed: boolean }> {
    const qtyNum = Number(pos.qty);
    if (!Number.isFinite(qtyNum) || qtyNum === 0) return { sent: false, fullyClosed: true };
    const absQty = Math.abs(qtyNum);
    const now = Date.now();
    const lastSliceMs = this.state.lastSliceTimeBySymbol[pos.symbol] ?? 0;
    const plan = computeCloseSlice({
      pos,
      reason,
      lastSliceMs,
      nowMs: now,
      sliceCfg: this.cfg.slice,
    });
    if (!plan.shouldSend) return { sent: false, fullyClosed: false };

    const spec = this.instruments.get(pos.symbol);
    let qtyStr = pos.qty.startsWith('-') ? pos.qty.slice(1) : pos.qty;
    let isFullClose = plan.qtyRatio >= 0.99;
    if (!isFullClose && spec) {
      const sliced = formatQtyDown(absQty * plan.qtyRatio, spec.qty_increment, spec.min_qty);
      if (sliced && Number(sliced) < absQty * 0.98) {
        qtyStr = sliced;
      } else {
        isFullClose = true;
      }
    }

    const side: 'buy' | 'sell' = qtyNum > 0 ? 'sell' : 'buy';
    const cid = this.nextClientOrderId();
    const meta = this.state.trackedPositions[pos.symbol];
    const sleeve = meta?.sleeve ?? 'core';

    if (this.dryRun) {
      this.store.log('TRADE', 'dry_run_close', { symbol: pos.symbol, sleeve, side, qty: qtyStr, full: isFullClose, reason, cid });
      return { sent: true, fullyClosed: isFullClose };
    }

    try {
      const accepted = await this.client.placeOrder({
        client_order_id: cid,
        symbol: pos.symbol,
        asset_class: 'crypto',
        side,
        type: 'market',
        qty: qtyStr,
        time_in_force: 'gtc',
        position_effect: 'close',
      });
      this.state.lastSliceTimeBySymbol[pos.symbol] = Date.now();
      this.state.totalAcceptedOrders++;
      this.state.totalTaggedOrders++;
      const filled = Number(accepted.order.filled_qty || 0);
      const fillPx = Number(accepted.order.avg_fill_price || pos.mark_price || 0);
      if (filled > 0) this.state.totalFilledOrders++;

      if (sleeve === 'micro' && meta) {
        const effQty =
          filled > 0
            ? filled
            : accepted.order.status === 'accepted' || accepted.order.status === 'new'
              ? Number(qtyStr)
              : 0;
        const effPx = fillPx > 0 ? fillPx : Number(pos.mark_price || meta.entryPrice);
        if (effQty > 0 && effPx > 0) {
          const entryPx = meta.entryPrice > 0 ? meta.entryPrice : Number(pos.avg_cost || effPx);
          const grossPnl = meta.side === 'long' ? (effPx - entryPx) * effQty : (entryPx - effPx) * effQty;
          const estFee = effPx * effQty * 0.00045 + entryPx * effQty * 0.00045;
          this.state.microDailyPnlUsd += grossPnl - estFee;
          const cdMin = reason.includes('stop_loss') ? this.cfg.micro.stopCooldownMinutes : this.cfg.micro.cooldownMinutes;
          this.state.microCooldowns[posCoin(pos.symbol)] = Date.now() + cdMin * 60_000;
        }
      }

      if (isFullClose || filled >= absQty * 0.98) {
        delete this.state.trackedPositions[pos.symbol];
        this.corePendingCloseSymbols.delete(pos.symbol);
        this.activeCoreTargets.delete(pos.symbol);
        // Set cooldown for normal v2 core exits (skip cooldown for legacy v1 migration cleanup)
        if (sleeve === 'core' && !reason.includes('legacy_v1_migration')) {
          const isStop = reason.includes('stop_loss') || reason.includes('hard_stop');
          const cdMs = isStop ? this.cfg.risk.cooldownMinutesAfterStop * 60_000 : CORE_NORMAL_COOLDOWN_MS;
          this.state.cooldowns[posCoin(pos.symbol)] = Date.now() + cdMs;
        }
      }

      this.store.log('TRADE', isFullClose ? 'position_closed' : 'position_close_sliced', {
        symbol: pos.symbol,
        sleeve,
        side,
        qty: qtyStr,
        filled_qty: accepted.order.filled_qty,
        avg_fill_price: accepted.order.avg_fill_price,
        status: accepted.order.status,
        reason,
        client_order_id: cid,
        order_id: accepted.order.id,
      });
      this.store.save(this.state);
      return { sent: true, fullyClosed: isFullClose || filled >= absQty * 0.98 };
    } catch (err) {
      this.state.apiErrorsCount++;
      this.store.log('ERROR', 'close_position_failed', { symbol: pos.symbol, sleeve, reason, error: (err as Error).message });
      return { sent: false, fullyClosed: false };
    }
  }

  private async openOrAddSliced(params: {
    symbol: string;
    coin: string;
    side: 'long' | 'short';
    sleeve: 'core' | 'micro';
    deltaNotionalUsd: number;
    estPrice: number;
    shownBookUsd: number;
    equity: number;
    atrPct: number;
    signalScore: number;
    reason: string;
    isAdd: boolean;
    microSignal?: MicroSignal;
  }): Promise<boolean> {
    const {
      symbol,
      coin,
      side,
      sleeve,
      deltaNotionalUsd,
      estPrice,
      shownBookUsd,
      equity,
      atrPct,
      signalScore,
      reason,
      isAdd,
      microSignal,
    } = params;

    const spec = this.instruments.get(symbol);
    if (!spec || !spec.tradable || spec.close_only || spec.asset_class !== 'crypto') {
      this.store.log('WARN', 'instrument_not_tradable', { symbol });
      return false;
    }

    const now = Date.now();
    const slicePlan = computeOpenSliceUsd({
      remainingDeltaUsd: deltaNotionalUsd,
      equity,
      shownBookUsd,
      minOrderNotionalUsd: this.cfg.capital.minOrderNotionalUsd,
      lastSliceMs: isAdd ? (this.state.lastSliceTimeBySymbol[symbol] ?? 0) : 0,
      nowMs: now,
      sliceCfg: this.cfg.slice,
    });
    if (!slicePlan.shouldSend) return false;

    const hardCap = Math.min(this.cfg.capital.maxSingleOrderPct, 0.22) * equity;
    const orderNotional = Math.min(slicePlan.notionalUsd, hardCap);
    if (orderNotional < this.cfg.capital.minOrderNotionalUsd || !(estPrice > 0)) return false;

    const qtyStr = formatQtyDown(orderNotional / estPrice, spec.qty_increment, spec.min_qty);
    if (!qtyStr) return false;

    const orderSide: 'buy' | 'sell' = side === 'long' ? 'buy' : 'sell';
    const cid = this.nextClientOrderId();
    if (this.dryRun) {
      this.store.log('TRADE', 'dry_run_open', { symbol, sleeve, side: orderSide, qty: qtyStr, notional: orderNotional.toFixed(2), reason, cid });
      return true;
    }

    try {
      const accepted = await this.client.placeOrder({
        client_order_id: cid,
        symbol,
        asset_class: 'crypto',
        side: orderSide,
        type: 'market',
        qty: qtyStr,
        time_in_force: 'gtc',
        position_effect: 'open',
      });
      this.state.lastSliceTimeBySymbol[symbol] = Date.now();
      this.state.totalAcceptedOrders++;
      this.state.totalTaggedOrders++;
      const filled = Number(accepted.order.filled_qty || 0);
      const fillPx = Number(accepted.order.avg_fill_price || estPrice);
      if (filled > 0) this.state.totalFilledOrders++;

      if (filled > 0) {
        if (sleeve === 'micro' && microSignal) {
          this.state.trackedPositions[symbol] = initMicroPositionMeta(microSignal, fillPx, Date.now(), this.cfg.micro);
          this.state.microTradesToday += 1;
        } else if (!isAdd || !this.state.trackedPositions[symbol]) {
          this.state.trackedPositions[symbol] = initPositionMeta(
            symbol,
            coin,
            side,
            fillPx,
            atrPct,
            Date.now(),
            this.cfg.risk,
            signalScore,
            reason,
            'core',
          );
        } else {
          const prev = this.state.trackedPositions[symbol];
          prev.lastSignalScore = signalScore;
          prev.entryPrice = prev.entryPrice > 0 ? (prev.entryPrice + fillPx) / 2 : fillPx;
        }
      } else if (accepted.order.status === 'accepted' || accepted.order.status === 'new') {
        // predicted.gg fills market orders asynchronously (~250ms delay); pre-record sleeve & v2 sourceReason
        // so the next 20s reconcile never mislabels this fresh order as a legacy v1 position.
        if (sleeve === 'micro' && microSignal) {
          this.state.trackedPositions[symbol] = initMicroPositionMeta(microSignal, estPrice, Date.now(), this.cfg.micro);
          this.state.microTradesToday += 1;
        } else if (!isAdd || !this.state.trackedPositions[symbol]) {
          this.state.trackedPositions[symbol] = initPositionMeta(
            symbol,
            coin,
            side,
            estPrice,
            atrPct,
            Date.now(),
            this.cfg.risk,
            signalScore,
            reason,
            'core',
          );
        } else {
          this.state.trackedPositions[symbol].lastSignalScore = signalScore;
        }
      } else if (String(accepted.order.reason ?? '').includes('volume_cap')) {
        this.state.lastSliceTimeBySymbol[symbol] = Date.now() + 20_000;
      }

      this.store.log('TRADE', isAdd ? 'position_slice_added' : 'position_opened', {
        symbol,
        sleeve,
        side: orderSide,
        req_qty: qtyStr,
        filled_qty: accepted.order.filled_qty,
        avg_fill_price: accepted.order.avg_fill_price,
        status: accepted.order.status,
        order_reason: accepted.order.reason,
        notional_usd: Number(orderNotional.toFixed(2)),
        slice_mode: slicePlan.reason,
        client_order_id: cid,
        order_id: accepted.order.id,
        strategy_reason: reason,
      });
      this.store.save(this.state);
      return filled > 0 || accepted.order.status === 'accepted' || accepted.order.status === 'new';
    } catch (err) {
      this.state.apiErrorsCount++;
      this.store.log('ERROR', 'open_order_failed', { symbol, sleeve, side: orderSide, qty: qtyStr, error: (err as Error).message });
      return false;
    }
  }

  private async runCycle(fullEvaluation: boolean): Promise<void> {
    const now = Date.now();
    const startMs = Date.parse(this.cfg.raceStartUtc);
    const freezeMs = Date.parse(this.cfg.entryFreezeUtc);
    const endMs = Date.parse(this.cfg.raceEndUtc);

    if (now < startMs) {
      this.store.log('INFO', 'waiting_for_race_start', { raceStartUtc: this.cfg.raceStartUtc });
      return;
    }

    const acct = await this.reconcileAccount(fullEvaluation);
    const risk = evaluatePortfolioRisk(this.state, acct.equity, now, this.cfg.risk);

    if (risk.actions.length > 0) {
      this.store.log('WARN', 'risk_action', {
        actions: risk.actions,
        dailyReturnPct: Number((risk.dailyReturnPct * 100).toFixed(3)),
        drawdownPct: Number((risk.drawdownPct * 100).toFixed(3)),
        activeRatchetFloorPct: risk.activeRatchetFloorPct !== null ? Number((risk.activeRatchetFloorPct * 100).toFixed(2)) : null,
        haltReason: risk.haltReason,
      });
    }

    if (risk.flattenAll) {
      for (const pos of acct.positions) {
        if (Number(pos.qty) !== 0) {
          await this.closePositionSliced(pos, risk.haltReason ?? 'risk_flatten_all');
        }
      }
      this.activeCoreTargets.clear();
      this.state.lastCashReason = risk.haltReason ?? 'RISK_FLATTEN';
      this.store.save(this.state);
      return;
    }

    const entriesFrozen = now >= freezeMs || now >= endMs;

    const snapshots = await fetchMarketSnapshots(this.cfg, undefined, {
      fastOnly: !fullEvaluation && Object.keys(this.lastRawInds).length > 0,
      prevSnapshots: this.lastSnapshots,
    });
    this.lastSnapshots = snapshots;

    if (fullEvaluation || Object.keys(this.lastRawInds).length === 0) {
      const rawInds: Record<string, IndicatorSnapshot> = {};
      const roc12List: number[] = [];
      const roc24List: number[] = [];
      for (const [coin, snap] of snapshots.entries()) {
        if (snap.stale) continue;
        const ind = computeIndicators(snap.candles1h, snap.candles15m, this.cfg.strategy.bbStdDev, 0);
        if (!ind) continue;
        rawInds[coin] = ind;
        roc12List.push(ind.roc12h);
        roc24List.push(ind.roc24h);
      }
      const med12 = roc12List.length > 0 ? [...roc12List].sort((a, b) => a - b)[Math.floor(roc12List.length / 2)] : 0;
      const med24 = roc24List.length > 0 ? [...roc24List].sort((a, b) => a - b)[Math.floor(roc24List.length / 2)] : 0;
      for (const ind of Object.values(rawInds)) {
        ind.relativeStrength12h = ind.roc12h - med12;
        ind.relativeStrength24h = ind.roc24h - med24;
      }
      this.lastRawInds = rawInds;
    }

    const regime = classifyRegime(this.lastRawInds, this.cfg.regime);
    if (regime.kind === 'SHOCK') {
      this.state.shockUntilMs = Math.max(this.state.shockUntilMs, now + this.cfg.regime.shockCooldownMinutes * 60_000);
    }

    // 1. One-time legacy v1 migration cleanup: only close explicit v1 tags (never fresh reconciled v2 orders)
    const isLegacyV1Reason = (r: string) =>
      r.includes('xs12h_') ||
      r.includes('cs12h_') ||
      r.includes('rebalance_add');

    const posBySymbol = new Map<string, PositionSnapshot>();
    for (const pos of acct.positions) {
      if (Number(pos.qty) !== 0) posBySymbol.set(pos.symbol, pos);
    }
    const coreCountRaw = [...posBySymbol.keys()].filter((sym) => (this.state.trackedPositions[sym]?.sleeve ?? 'core') === 'core').length;
    if (coreCountRaw > this.cfg.capital.maxOpenPositions) {
      for (const [sym, pos] of [...posBySymbol.entries()]) {
        if ((this.state.trackedPositions[sym]?.sleeve ?? 'core') === 'core') {
          this.corePendingCloseSymbols.set(sym, 'legacy_v1_migration_close');
          const res = await this.closePositionSliced(pos, 'legacy_v1_migration_close');
          if (res.fullyClosed) posBySymbol.delete(sym);
        }
      }
    } else {
      for (const [sym, pos] of [...posBySymbol.entries()]) {
        const meta = this.state.trackedPositions[sym];
        if (meta && meta.sleeve === 'core' && isLegacyV1Reason(meta.sourceReason)) {
          this.corePendingCloseSymbols.set(sym, 'legacy_v1_migration_close');
          const res = await this.closePositionSliced(pos, 'legacy_v1_migration_close');
          if (res.fullyClosed) posBySymbol.delete(sym);
        }
      }
    }

    // 2. Manage dedicated exits for BOTH Sleeve A (core) and Sleeve B (micro) every 20s
    const tightenTrail = risk.activeRatchetFloorPct !== null;
    for (const [sym, pos] of [...posBySymbol.entries()]) {
      const coin = posCoin(sym);
      const snap = snapshots.get(coin);
      const livePx =
        (pos.instrument_type === 'perp' ? snap?.perp?.markPrice : snap?.spot?.price) ?? Number(pos.mark_price || 0);
      if (!(livePx > 0)) continue;
      const meta = this.state.trackedPositions[sym];
      if (!meta) continue;

      if (meta.sleeve === 'micro') {
        const mInd = snap && snap.candles5m.length >= 25 ? computeMicroIndicators(snap.candles5m, 2.0) : null;
        const exit = evaluateMicroExit(pos, meta, livePx, mInd, now, this.cfg.micro);
        this.state.trackedPositions[sym] = exit.updatedMeta;
        if (exit.shouldExit) {
          const res = await this.closePositionSliced(pos, exit.reason ?? 'micro_exit');
          if (res.fullyClosed) posBySymbol.delete(sym);
        }
      } else {
        const exit = evaluatePositionExit(pos, meta, livePx, now, this.cfg.risk, tightenTrail);
        this.state.trackedPositions[sym] = exit.updatedMeta;
        if (exit.shouldExit) {
          const res = await this.closePositionSliced(pos, exit.reason ?? 'core_exit');
          if (res.fullyClosed) posBySymbol.delete(sym);
        }
      }
    }

    // 3. Continue any pending sliced Core closes
    for (const [sym, reason] of [...this.corePendingCloseSymbols.entries()]) {
      const pos = posBySymbol.get(sym);
      if (!pos) {
        this.corePendingCloseSymbols.delete(sym);
        continue;
      }
      const res = await this.closePositionSliced(pos, reason);
      if (res.fullyClosed) posBySymbol.delete(sym);
    }

    // Separate live positions by sleeve
    const corePosBySymbol = new Map<string, PositionSnapshot>();
    const microPosBySymbol = new Map<string, PositionSnapshot>();
    let coreGrossUsd = 0;
    let microGrossUsd = 0;
    for (const [sym, pos] of posBySymbol.entries()) {
      const mv = Math.abs(Number(pos.market_value || 0));
      if (this.state.trackedPositions[sym]?.sleeve === 'micro') {
        microPosBySymbol.set(sym, pos);
        microGrossUsd += mv;
      } else {
        corePosBySymbol.set(sym, pos);
        coreGrossUsd += mv;
      }
    }

    const totalCombinedCapPct = this.cfg.capital.maxTotalCombinedGross ?? 2.3;

    // 4. Event-Driven Core Entry Scanner (every 60s): NEVER force-closes existing Core positions unless flipped or SHOCK
    if (fullEvaluation) {
      const signals = [...snapshots.values()]
        .filter((s) => this.lastRawInds[s.coin] !== undefined)
        .map((s) => evaluateAssetSignal(s, this.lastRawInds[s.coin], regime, this.cfg));

      const cooldownCoins = new Set<string>();
      for (const [coin, until] of Object.entries(this.state.cooldowns)) {
        if (until > now) cooldownCoins.add(coin);
        else delete this.state.cooldowns[coin];
      }

      if (regime.kind === 'SHOCK') {
        for (const [sym, pos] of [...corePosBySymbol.entries()]) {
          this.corePendingCloseSymbols.set(sym, 'shock_exit');
          const res = await this.closePositionSliced(pos, 'shock_exit');
          if (res.fullyClosed) {
            posBySymbol.delete(sym);
            corePosBySymbol.delete(sym);
            coreGrossUsd = Math.max(0, coreGrossUsd - Math.abs(Number(pos.market_value || 0)));
          }
        }
        this.activeCoreTargets.clear();
        this.state.lastCashReason = `SHOCK_REGIME(${regime.shockReason ?? 'extreme_move'})`;
      } else {
        // Flip any open Core position if an opposite-side event-driven signal triggers
        for (const [sym, pos] of [...corePosBySymbol.entries()]) {
          const sig = signals.find((s) => s.coin === posCoin(sym));
          const curSide: 'long' | 'short' = Number(pos.qty) > 0 ? 'long' : 'short';
          if (sig && sig.direction !== 'flat' && sig.direction !== curSide) {
            this.corePendingCloseSymbols.set(sym, 'core_signal_flip');
            this.activeCoreTargets.delete(sym);
            const res = await this.closePositionSliced(pos, 'core_signal_flip');
            if (res.fullyClosed) {
              posBySymbol.delete(sym);
              corePosBySymbol.delete(sym);
              coreGrossUsd = Math.max(0, coreGrossUsd - Math.abs(Number(pos.market_value || 0)));
            }
          }
        }

        // Open new Core target(s) only into free slots (never touching already-open positions)
        const occupiedCoreSymbols = new Set<string>([...corePosBySymbol.keys(), ...this.activeCoreTargets.keys()]);
        const freeSlots = Math.max(0, this.cfg.capital.maxOpenPositions - occupiedCoreSymbols.size);
        if (!entriesFrozen && risk.riskScale > 0 && freeSlots > 0) {
          const plan = buildPortfolioPlan({
            equity: acct.equity,
            signals,
            snapshots,
            regime,
            cfg: this.cfg,
            riskScale: risk.riskScale,
            haltReason: risk.haltReason,
            cooldownCoins: new Set([...cooldownCoins, ...[...occupiedCoreSymbols].map(posCoin)]),
          });
          for (const target of plan.targets.slice(0, freeSlots)) {
            if (!occupiedCoreSymbols.has(target.symbol) && !microPosBySymbol.has(target.symbol)) {
              this.activeCoreTargets.set(target.symbol, target);
            }
          }
          if (plan.targets.length > 0 || corePosBySymbol.size === 0) {
            this.state.lastCashReason =
              corePosBySymbol.size > 0 ? 'CORE_POSITIONS_HELD' : plan.cashReason;
          }
        } else {
          this.state.lastCashReason = corePosBySymbol.size > 0 ? 'CORE_POSITIONS_HELD' : (risk.haltReason ?? 'CORE_WAITING');
        }
      }
      this.state.lastRebalanceMs = now;
    }

    // 5. Execute paced Core open/add micro-slices (SliceExecutor caps <=22% equity & >=50s spacing)
    if (!entriesFrozen && acct.openOrdersCount < this.cfg.capital.maxOpenOrders) {
      for (const [sym, target] of [...this.activeCoreTargets.entries()]) {
        if (acct.openOrdersCount >= this.cfg.capital.maxOpenOrders) break;
        if (this.corePendingCloseSymbols.has(sym) || microPosBySymbol.has(sym)) continue;
        const existing = corePosBySymbol.get(sym);
        const curNotional = existing ? Math.abs(Number(existing.market_value || 0)) : 0;
        const delta = target.targetNotionalUsd - curNotional;
        if (delta < this.cfg.capital.minOrderNotionalUsd) {
          // Target reached; drop from pending build queue (position stays open until exit triggers)
          this.activeCoreTargets.delete(sym);
          continue;
        }
        const maxAddAllowedUsd = Math.max(0, acct.equity * totalCombinedCapPct - (coreGrossUsd + microGrossUsd));
        const cappedDelta = Math.min(delta, maxAddAllowedUsd);
        if (cappedDelta < this.cfg.capital.minOrderNotionalUsd) continue;

        const snap = snapshots.get(target.coin);
        const ind = this.lastRawInds[target.coin];
        const ok = await this.openOrAddSliced({
          symbol: sym,
          coin: target.coin,
          side: target.side,
          sleeve: 'core',
          deltaNotionalUsd: cappedDelta,
          estPrice: snap?.perp?.price ?? target.estimatedPrice,
          shownBookUsd: snap?.perp?.totalShownBookUsd ?? 0,
          equity: acct.equity,
          atrPct: ind?.atrPct ?? 0.015,
          signalScore: target.signalScore,
          reason: target.reasons.join('|'),
          isAdd: Boolean(existing),
        });
        if (ok) {
          acct.openOrdersCount++;
          coreGrossUsd += Math.min(cappedDelta, acct.equity * this.cfg.slice.maxSliceEquityPct);
        }
      }
    }

    // 6. Sleeve B — Fee-Cleared Micro-Trade Entry Scanner (every 20s on non-core coins)
    const microCapBlocked = this.state.microDailyPnlUsd <= -acct.equity * this.cfg.micro.dailyLossCapPct;
    if (
      this.cfg.micro.enabled &&
      !entriesFrozen &&
      !microCapBlocked &&
      risk.riskScale > 0 &&
      microPosBySymbol.size < this.cfg.micro.maxConcurrent &&
      acct.openOrdersCount < this.cfg.capital.maxOpenOrders
    ) {
      const excludedCoins = new Set<string>();
      for (const sym of corePosBySymbol.keys()) excludedCoins.add(posCoin(sym));
      for (const sym of this.activeCoreTargets.keys()) excludedCoins.add(posCoin(sym));
      for (const sym of microPosBySymbol.keys()) excludedCoins.add(posCoin(sym));

      const microCooldowns = new Set<string>();
      for (const [coin, until] of Object.entries(this.state.microCooldowns)) {
        if (until > now) microCooldowns.add(coin);
        else delete this.state.microCooldowns[coin];
      }

      const totalGrossPct = acct.equity > 0 ? (coreGrossUsd + microGrossUsd) / acct.equity : 0;
      const microGrossPct = acct.equity > 0 ? microGrossUsd / acct.equity : 0;
      const availBySleeve = Math.max(0, this.cfg.micro.maxGrossPct - microGrossPct);
      const availByTotal = Math.max(0, totalCombinedCapPct - totalGrossPct);
      const availableMicroGrossPct = Math.min(availBySleeve, availByTotal);

      const microCandidates = scanMicroSignals({
        snapshots,
        indicators1h: this.lastRawInds,
        regime,
        microCfg: this.cfg.micro,
        excludedCoins,
        cooldownCoins: microCooldowns,
        equity: acct.equity,
        maxSingleOrderPct: this.cfg.capital.maxSingleOrderPct,
        availableMicroGrossPct,
      });

      const slotsOpen = this.cfg.micro.maxConcurrent - microPosBySymbol.size;
      for (const sig of microCandidates.slice(0, slotsOpen)) {
        if (acct.openOrdersCount >= this.cfg.capital.maxOpenOrders) break;
        const snap = snapshots.get(sig.coin);
        if (!snap?.perp) continue;
        const notional = acct.equity * sig.targetWeight;
        const ok = await this.openOrAddSliced({
          symbol: sig.symbol,
          coin: sig.coin,
          side: sig.side,
          sleeve: 'micro',
          deltaNotionalUsd: notional,
          estPrice: snap.perp.price,
          shownBookUsd: snap.perp.totalShownBookUsd,
          equity: acct.equity,
          atrPct: sig.atr5mPct,
          signalScore: sig.score,
          reason: `${sig.setup}:${sig.reasons.join('|')}`,
          isAdd: false,
          microSignal: sig,
        });
        if (ok) {
          acct.openOrdersCount++;
          microGrossUsd += notional;
        }
      }
    }

    if (fullEvaluation) {
      const elig = buildEligibilityReport(this.state, this.cfg);
      this.store.log('INFO', 'cycle_summary', {
        regime: regime.kind,
        btcAdx: Number(regime.btcAdx.toFixed(1)),
        breadthUpPct: Number((regime.breadthUpPct * 100).toFixed(0)),
        equity: Number(acct.equity.toFixed(2)),
        cash: Number(acct.cash.toFixed(2)),
        coreGrossPct: acct.equity > 0 ? Number(((coreGrossUsd / acct.equity) * 100).toFixed(1)) : 0,
        microGrossPct: acct.equity > 0 ? Number(((microGrossUsd / acct.equity) * 100).toFixed(1)) : 0,
        totalGrossPct: acct.equity > 0 ? Number((((coreGrossUsd + microGrossUsd) / acct.equity) * 100).toFixed(1)) : 0,
        microTradesToday: this.state.microTradesToday,
        microDailyPnlUsd: Number(this.state.microDailyPnlUsd.toFixed(2)),
        activeRatchetFloorPct: risk.activeRatchetFloorPct !== null ? Number((risk.activeRatchetFloorPct * 100).toFixed(2)) : null,
        dailyRetPct: Number((risk.dailyReturnPct * 100).toFixed(3)),
        drawdownPct: Number((risk.drawdownPct * 100).toFixed(3)),
        cashReason: this.state.lastCashReason,
        coreOpen: corePosBySymbol.size,
        microOpen: microPosBySymbol.size,
        pendingCoreSlices: this.activeCoreTargets.size,
        pendingCloses: this.corePendingCloseSymbols.size,
        eligibility: {
          fills: elig.totalFills,
          taggedPct: Number((elig.taggedPct * 100).toFixed(1)),
          outOfClass: elig.outOfClassFills,
          liquidations: elig.liquidations,
          ok: elig.allGatesPassing,
        },
      });
    }
    this.store.save(this.state);
  }

  async start(): Promise<void> {
    this.store.log('INFO', 'bot_starting_v2', {
      handle: this.handle,
      commit8: this.commit8,
      dryRun: this.dryRun,
      raceStartUtc: this.cfg.raceStartUtc,
      raceEndUtc: this.cfg.raceEndUtc,
      microEnabled: this.cfg.micro.enabled,
    });
    this.instruments = await this.client.getCryptoInstruments();
    this.store.log('INFO', 'instruments_loaded', { count: this.instruments.size });

    const shutdown = (sig: string) => {
      this.store.log('INFO', 'graceful_shutdown', { signal: sig });
      this.stopping = true;
      this.store.save(this.state);
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));

    while (!this.stopping) {
      const now = Date.now();
      const doFull = now - this.lastFullCycleMs >= this.cfg.loopIntervalMs;
      try {
        await this.runCycle(doFull);
        if (doFull) this.lastFullCycleMs = Date.now();
      } catch (err) {
        this.state.apiErrorsCount++;
        this.store.log('ERROR', 'cycle_error', { error: (err as Error).message });
        this.store.save(this.state);
      }
      if (this.stopping) break;
      await new Promise((r) => setTimeout(r, this.cfg.fastRiskIntervalMs));
    }
    this.store.log('INFO', 'bot_stopped', { orderSeq: this.state.orderSeq });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const bot = new TradingBot();
  bot.start().catch((err) => {
    console.error('Fatal bot error:', (err as Error).message);
    process.exit(1);
  });
}
