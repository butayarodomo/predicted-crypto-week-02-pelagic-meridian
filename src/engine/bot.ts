// Autonomous live execution engine for Pelagic Meridian Crypto (predicted-crypto-week-02).
// Runs outside the grader sandbox against https://api.predicted.gg with full startup reconciliation,
// strict mf1.<commit8>.<n> tagging, adaptive MPPM(gamma=10) risk control, and clean SIGTERM shutdown.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchMarketSnapshots } from '../market_data/feed.ts';
import { buildEligibilityReport } from '../monitoring/eligibility.ts';
import { StateStore } from '../monitoring/stateStore.ts';
import { buildPortfolioPlan } from '../portfolio/allocator.ts';
import { evaluatePortfolioRisk, evaluatePositionExit, initPositionMeta } from '../risk/riskEngine.ts';
import { computeIndicators } from '../signals/indicators.ts';
import { classifyRegime } from '../signals/regime.ts';
import { evaluateAssetSignal } from '../strategies/ensemble.ts';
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
  PositionSnapshot,
  StrategyConfig,
} from '../types.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENTRY_ROOT = resolve(__dirname, '../..');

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
    // Track true gross market exposure from live positions (account.long/short_market_value can lag/scale differently)
    const liveGross = positions.reduce((a, p) => a + Math.abs(Number(p.market_value || 0)), 0);
    this.state.lastGrossExposure = liveGross > 0 ? liveGross : Math.abs(Number(account.long_market_value || 0)) + Math.abs(Number(account.short_market_value || 0));

    // Reconcile tracked positions metadata with live API positions (never assume flat after restart)
    const liveSymbols = new Set<string>();
    for (const p of positions) {
      const q = Number(p.qty);
      if (!Number.isFinite(q) || q === 0) continue;
      liveSymbols.add(p.symbol);
      if (!this.state.trackedPositions[p.symbol]) {
        const mark = Number(p.mark_price || p.avg_cost || 0);
        const side = q > 0 ? 'long' : 'short';
        this.state.trackedPositions[p.symbol] = initPositionMeta(
          p.symbol,
          posCoin(p.symbol),
          side,
          Number(p.avg_cost || mark),
          0.02,
          Date.now(),
          this.cfg.risk,
          0.3,
          'reconciled_on_startup',
        );
      }
    }
    for (const sym of Object.keys(this.state.trackedPositions)) {
      if (!liveSymbols.has(sym)) delete this.state.trackedPositions[sym];
    }

    let openOrdersCount = 0;
    if (syncOrdersAndWindow) {
      const orders = await this.client.getOrders({ limit: 200 });
      // Sync orderSeq past any existing mf1.<commit8>.<n> orders so restarts never collide
      let maxSeq = this.state.orderSeq;
      let accepted = 0;
      let tagged = 0;
      let filled = 0;
      for (const o of orders) {
        if (o.status === 'accepted' || o.status === 'open' || o.status === 'new' || o.status === 'partially_filled') {
          openOrdersCount++;
        }
        const cid = o.client_order_id || '';
        if (isBindOrderId(cid)) continue; // Resting bind order excluded from race ratio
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

  private async closePosition(pos: PositionSnapshot, reason: string): Promise<boolean> {
    const qtyNum = Number(pos.qty);
    if (!Number.isFinite(qtyNum) || qtyNum === 0) return false;
    const exactQty = pos.qty.startsWith('-') ? pos.qty.slice(1) : pos.qty;
    const side: 'buy' | 'sell' = qtyNum > 0 ? 'sell' : 'buy';
    const cid = this.nextClientOrderId();
    if (this.dryRun) {
      this.store.log('TRADE', 'dry_run_close', { symbol: pos.symbol, side, qty: exactQty, reason, cid });
      return true;
    }
    try {
      const accepted = await this.client.placeOrder({
        client_order_id: cid,
        symbol: pos.symbol,
        asset_class: 'crypto',
        side,
        type: 'market',
        qty: exactQty,
        time_in_force: 'gtc',
        position_effect: 'close',
      });
      this.state.totalAcceptedOrders++;
      this.state.totalTaggedOrders++;
      const filled = Number(accepted.order.filled_qty || 0);
      if (filled > 0) this.state.totalFilledOrders++;
      delete this.state.trackedPositions[pos.symbol];
      this.store.log('TRADE', 'position_closed', {
        symbol: pos.symbol,
        side,
        qty: exactQty,
        filled_qty: accepted.order.filled_qty,
        avg_fill_price: accepted.order.avg_fill_price,
        status: accepted.order.status,
        reason,
        client_order_id: cid,
        order_id: accepted.order.id,
      });
      if (reason.includes('stop_loss') || reason.includes('hard_stop')) {
        this.state.cooldowns[posCoin(pos.symbol)] = Date.now() + this.cfg.risk.cooldownMinutesAfterStop * 60_000;
      }
      this.store.save(this.state);
      return true;
    } catch (err) {
      this.state.apiErrorsCount++;
      this.store.log('ERROR', 'close_position_failed', { symbol: pos.symbol, reason, error: (err as Error).message });
      return false;
    }
  }

  private async openOrAdjustPosition(
    symbol: string,
    coin: string,
    side: 'long' | 'short',
    deltaNotionalUsd: number,
    estPrice: number,
    equity: number,
    atrPct: number,
    signalScore: number,
    reason: string,
    isAdd: boolean,
  ): Promise<boolean> {
    const spec = this.instruments.get(symbol);
    if (!spec || !spec.tradable || spec.close_only || spec.asset_class !== 'crypto') {
      this.store.log('WARN', 'instrument_not_tradable', { symbol });
      return false;
    }
    // Enforce hard 22% equity cap per single opening/adding order
    const cappedNotional = Math.min(deltaNotionalUsd, equity * this.cfg.capital.maxSingleOrderPct);
    if (cappedNotional < this.cfg.capital.minOrderNotionalUsd || !(estPrice > 0)) return false;

    const rawQty = cappedNotional / estPrice;
    const qtyStr = formatQtyDown(rawQty, spec.qty_increment, spec.min_qty);
    if (!qtyStr) return false;

    const orderSide: 'buy' | 'sell' = side === 'long' ? 'buy' : 'sell';
    const cid = this.nextClientOrderId();
    if (this.dryRun) {
      this.store.log('TRADE', 'dry_run_open', { symbol, side: orderSide, qty: qtyStr, notional: cappedNotional.toFixed(2), reason, cid });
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
      this.state.totalAcceptedOrders++;
      this.state.totalTaggedOrders++;
      const filled = Number(accepted.order.filled_qty || 0);
      const fillPx = Number(accepted.order.avg_fill_price || estPrice);
      if (filled > 0) this.state.totalFilledOrders++;
      if (!isAdd || !this.state.trackedPositions[symbol]) {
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
        );
      } else {
        this.state.trackedPositions[symbol].lastSignalScore = signalScore;
      }
      this.store.log('TRADE', isAdd ? 'position_added' : 'position_opened', {
        symbol,
        side: orderSide,
        req_qty: qtyStr,
        filled_qty: accepted.order.filled_qty,
        avg_fill_price: accepted.order.avg_fill_price,
        status: accepted.order.status,
        order_reason: accepted.order.reason,
        notional_usd: Number(cappedNotional.toFixed(2)),
        client_order_id: cid,
        order_id: accepted.order.id,
        strategy_reason: reason,
      });
      this.store.save(this.state);
      return filled > 0;
    } catch (err) {
      this.state.apiErrorsCount++;
      this.store.log('ERROR', 'open_order_failed', { symbol, side: orderSide, qty: qtyStr, error: (err as Error).message });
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
        haltReason: risk.haltReason,
      });
    }

    // Emergency flatten on hard daily loss, kill switch, or daily profit lock
    if (risk.flattenAll) {
      for (const pos of acct.positions) {
        if (Number(pos.qty) !== 0) {
          await this.closePosition(pos, risk.haltReason ?? 'risk_flatten_all');
        }
      }
      this.state.lastCashReason = risk.haltReason ?? 'RISK_FLATTEN';
      this.store.save(this.state);
      return;
    }

    // Past entry freeze window: only manage protective stops, open no new trades
    const entriesFrozen = now >= freezeMs || now >= endMs;

    // Fetch live market data snapshots
    const snapshots = await fetchMarketSnapshots(this.cfg);

    // Fast protective exit checks for all open positions
    const posBySymbol = new Map<string, PositionSnapshot>();
    const tightenTrail = risk.dailyReturnPct >= this.cfg.risk.dailyProfitRatchetStartPct;
    for (const pos of acct.positions) {
      const q = Number(pos.qty);
      if (!Number.isFinite(q) || q === 0) continue;
      posBySymbol.set(pos.symbol, pos);
      const coin = posCoin(pos.symbol);
      const snap = snapshots.get(coin);
      const livePx =
        (pos.instrument_type === 'perp' ? snap?.perp?.markPrice : snap?.spot?.price) ?? Number(pos.mark_price || 0);
      if (!(livePx > 0)) continue;
      const meta = this.state.trackedPositions[pos.symbol];
      if (!meta) continue;
      const exit = evaluatePositionExit(pos, meta, livePx, now, this.cfg.risk, tightenTrail);
      this.state.trackedPositions[pos.symbol] = exit.updatedMeta;
      if (exit.shouldExit) {
        await this.closePosition(pos, exit.reason ?? 'exit_rule');
        posBySymbol.delete(pos.symbol);
      }
    }
    this.store.save(this.state);

    if (!fullEvaluation) return;

    // Compute causal indicators across universe (both 12h & 24h cross-sectional relative strength)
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
    const medianRoc12 =
      roc12List.length > 0
        ? [...roc12List].sort((a, b) => a - b)[Math.floor(roc12List.length / 2)]
        : 0;
    const medianRoc24 =
      roc24List.length > 0
        ? [...roc24List].sort((a, b) => a - b)[Math.floor(roc24List.length / 2)]
        : 0;
    for (const ind of Object.values(rawInds)) {
      ind.relativeStrength12h = ind.roc12h - medianRoc12;
      ind.relativeStrength24h = ind.roc24h - medianRoc24;
    }

    const regime = classifyRegime(rawInds, this.cfg.regime);
    if (regime.kind === 'SHOCK') {
      this.state.shockUntilMs = Math.max(this.state.shockUntilMs, now + this.cfg.regime.shockCooldownMinutes * 60_000);
    }

    // Enforce low-turnover 36h rebalance cadence:
    // Deploy immediately when flat (startup / post-lock new UTC day), otherwise wait until rebalance interval elapses.
    // Also permit one-time utilization top-up if gross exposure is far below target (>25% deficit) while unthrottled.
    const rebalanceIntervalMs = this.cfg.risk.minHoldMinutes * 60_000;
    const isFlat = posBySymbol.size === 0;
    const actualGrossPct = acct.equity > 0 ? (acct.positions.reduce((a, p) => a + Math.abs(Number(p.market_value || 0)), 0)) / acct.equity : 0;
    const needTopUp = !isFlat && risk.riskScale >= 0.99 && actualGrossPct < 0.65 && acct.positions.length < this.cfg.capital.maxOpenPositions + 2 && (now - (this.state.lastRebalanceMs || 0)) >= 120_000;
    const rebalanceDue = isFlat || needTopUp || now - (this.state.lastRebalanceMs || 0) >= rebalanceIntervalMs || regime.kind === 'SHOCK';

    if (!rebalanceDue) {
      const elig = buildEligibilityReport(this.state, this.cfg);
      this.store.log('INFO', 'hold_cycle_heartbeat', {
        regime: regime.kind,
        equity: Number(acct.equity.toFixed(2)),
        cash: Number(acct.cash.toFixed(2)),
        grossExposure: Number(this.state.lastGrossExposure.toFixed(2)),
        utilizationPct: acct.equity > 0 ? Number(((this.state.lastGrossExposure / acct.equity) * 100).toFixed(1)) : 0,
        openPositions: posBySymbol.size,
        nextRebalanceInMin: Math.max(0, Math.round((rebalanceIntervalMs - (now - (this.state.lastRebalanceMs || 0))) / 60_000)),
        dailyRetPct: Number((risk.dailyReturnPct * 100).toFixed(3)),
        drawdownPct: Number((risk.drawdownPct * 100).toFixed(3)),
        eligibility: { fills: elig.totalFills, taggedPct: Number((elig.taggedPct * 100).toFixed(1)), outOfClass: elig.outOfClassFills, ok: elig.allGatesPassing },
      });
      this.store.save(this.state);
      return;
    }

    // Evaluate ensemble signal for every coin
    const signals = [...snapshots.values()]
      .filter((s) => rawInds[s.coin] !== undefined)
      .map((s) => evaluateAssetSignal(s, rawInds[s.coin], regime, this.cfg));

    // Active cooldown set
    const cooldownCoins = new Set<string>();
    for (const [coin, until] of Object.entries(this.state.cooldowns)) {
      if (until > now) cooldownCoins.add(coin);
      else delete this.state.cooldowns[coin];
    }

    const plan = buildPortfolioPlan({
      equity: acct.equity,
      signals,
      snapshots,
      regime,
      cfg: this.cfg,
      riskScale: entriesFrozen ? 0 : risk.riskScale,
      haltReason: entriesFrozen ? 'RACE_END_ENTRY_FREEZE' : risk.haltReason,
      cooldownCoins,
    });
    this.state.lastCashReason = plan.cashReason;

    // Build target map by symbol & coin
    const targetBySymbol = new Map(plan.targets.map((t) => [t.symbol, t]));
    const signalByCoin = new Map(signals.map((s) => [s.coin, s]));

    // Close positions that are no longer desired or flipped sides
    for (const [symbol, pos] of posBySymbol.entries()) {
      const target = targetBySymbol.get(symbol);
      const curSide: 'long' | 'short' = Number(pos.qty) > 0 ? 'long' : 'short';
      const sideFlipped = target && target.side !== curSide;
      if (sideFlipped || !target) {
        const coin = posCoin(symbol);
        const sig = signalByCoin.get(coin);
        void sig;
        await this.closePosition(pos, sideFlipped ? 'signal_reversal' : regime.kind === 'SHOCK' ? 'shock_exit' : 'scheduled_rebalance_exit');
        posBySymbol.delete(symbol);
      }
    }

    // Open or scale into target positions (bounded by open order cap < 20)
    let didTrade = false;
    if (!entriesFrozen && acct.openOrdersCount < this.cfg.capital.maxOpenOrders) {
      for (const target of plan.targets) {
        if (acct.openOrdersCount >= this.cfg.capital.maxOpenOrders) break;
        const existing = posBySymbol.get(target.symbol);
        const curNotional = existing ? Math.abs(Number(existing.market_value || 0)) : 0;
        const delta = target.targetNotionalUsd - curNotional;
        const deltaPct = acct.equity > 0 ? delta / acct.equity : 0;

        if (!existing && target.targetNotionalUsd >= this.cfg.capital.minOrderNotionalUsd) {
          const ind = rawInds[target.coin];
          const ok = await this.openOrAdjustPosition(
            target.symbol,
            target.coin,
            target.side,
            target.targetNotionalUsd,
            target.estimatedPrice,
            acct.equity,
            ind?.atrPct ?? 0.015,
            target.signalScore,
            target.reasons.join('|'),
            false,
          );
          if (ok) {
            acct.openOrdersCount++;
            didTrade = true;
          }
        } else if (existing && deltaPct >= this.cfg.strategy.rebalanceDeltaThresholdPct && delta >= this.cfg.capital.minOrderNotionalUsd) {
          const ind = rawInds[target.coin];
          const ok = await this.openOrAdjustPosition(
            target.symbol,
            target.coin,
            target.side,
            delta,
            target.estimatedPrice,
            acct.equity,
            ind?.atrPct ?? 0.015,
            target.signalScore,
            `rebalance_add:${target.reasons.join('|')}`,
            true,
          );
          if (ok) didTrade = true;
        }
      }
    }
    if (didTrade || plan.targets.length > 0) {
      this.state.lastRebalanceMs = now;
    }

    const elig = buildEligibilityReport(this.state, this.cfg);
    this.store.log('INFO', 'cycle_summary', {
      regime: regime.kind,
      btcAdx: Number(regime.btcAdx.toFixed(1)),
      breadthUpPct: Number((regime.breadthUpPct * 100).toFixed(0)),
      equity: Number(acct.equity.toFixed(2)),
      cash: Number(acct.cash.toFixed(2)),
      buyingPower: Number(acct.buyingPower.toFixed(2)),
      grossExposure: Number(this.state.lastGrossExposure.toFixed(2)),
      utilizationPct: acct.equity > 0 ? Number(((this.state.lastGrossExposure / acct.equity) * 100).toFixed(1)) : 0,
      targetUtilPct: Number((plan.totalTargetWeight * 100).toFixed(1)),
      cashReason: plan.cashReason,
      dailyRetPct: Number((risk.dailyReturnPct * 100).toFixed(3)),
      drawdownPct: Number((risk.drawdownPct * 100).toFixed(3)),
      openPositions: Object.keys(this.state.trackedPositions).length,
      targets: plan.targets.map((t) => ({ sym: t.symbol, side: t.side, w: Number((t.targetWeight * 100).toFixed(1)), sc: Number(t.signalScore.toFixed(2)) })),
      eligibility: {
        fills: elig.totalFills,
        taggedPct: Number((elig.taggedPct * 100).toFixed(1)),
        outOfClass: elig.outOfClassFills,
        liquidations: elig.liquidations,
        ok: elig.allGatesPassing,
      },
    });
    this.store.save(this.state);
  }

  async start(): Promise<void> {
    this.store.log('INFO', 'bot_starting', {
      handle: this.handle,
      commit8: this.commit8,
      dryRun: this.dryRun,
      raceStartUtc: this.cfg.raceStartUtc,
      raceEndUtc: this.cfg.raceEndUtc,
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

    // Immediate startup reconcile + full evaluation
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
