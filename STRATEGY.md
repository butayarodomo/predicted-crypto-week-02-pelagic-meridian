# Strategy Specification — Pelagic Meridian Crypto v2

## 1. Objective & Venue Economics
- **Primary Metric**: Annualized `MPPM(gamma=10)` across UTC calendar-day splits (`365` periods/year).
- **Penalty Geometry**: `gamma=10` heavily penalizes deep negative daily splits; consistent positive days capped by a profit ratchet outperform high-variance directional bets.
- **Venue Constraints (`predicted.gg`)**:
  - 11 tradable Hyperliquid perpetuals (`ZEC`, `NEAR`, `HYPE`, `SOL`, `BTC`, `ETH`, `AAVE`, `ADA`, `DOGE`, `XRP`, `UNI`).
  - Max `25%` of equity per open/add order (enforced strictly at `22%` by `SliceExecutor`).
  - Max `5x` leverage (combined portfolio capped at `2.30x`: `1.70x` Core + `0.60x` Micro).
  - Exact Hyperliquid taker fee: `4.5 bps` per side (`9 bps` round-trip) plus hourly funding accrual.

## 2. Why v2 Replaced v1
- **v1** held a `0.93x` beta-neutral cross-sectional 12h mean-reversion basket across `9` coins with a `36h` freeze (`minHoldMinutes: 2160`), diluting returns and repeatedly sitting short on strong rallies (`ZEC`, `NEAR`), producing `-0.84%` (`MPPM = -2.68`).
- **v2** pivots to two orthogonal, strictly causal sleeves:
  - **Sleeve A (Core)**: Event-driven **Both-Ways 24h Dislocation Turn** across all 11 perps — waits patiently for genuine `>= 4.0%` 24h moves to stall (`|r2| <= 0.3%`) and confirm a 1h turn (`r1` opposite sign), eliminating whipsaw churn.
  - **Sleeve B (Micro-Trade Desk)**: Intraday 5m/15m scalps on non-core symbols only, strictly gated above `8×` round-trip taker fees (`expectedMove >= 75 bps`, `atr5m >= 0.30%`, `spread <= 6 bps`).

## 3. Sleeve A Rules (Core Conviction)
- **Universe**: 11 Hyperliquid perpetuals, `dayVolume >= $2M`, `spread <= 10 bps`.
- **Triggers**:
  - `both_ways_turn_short`: `r24 >= +4.0%`, `r2 <= +0.3%`, `r1 < 0`, `annFunding >= -60%`.
  - `both_ways_turn_long`: `r24 <= -4.0%`, `r2 >= -0.3%`, `r1 > 0`, `annFunding <= +60%`.
- **Sizing**: Top `1–2` signals at `0.75 * riskScale` equity each (`<= 1.70x` core gross), accumulated via `SliceExecutor` (`<= 22%` equity per order, `>= 50s` spacing).
- **Exits**: `-4.0%` hard SL, `+5.0%` TP, trailing stop (`+2.5%` activation / `1.4%` distance; tightened to `+1.8%` / `1.0%` under profit ratchet), `12h` max hold time stop, `16%` liquidation buffer, opposite-side flip, or `SHOCK` regime.
- **Cooldown**: `3h` after normal exit, `6h` after stop-loss.

## 4. Sleeve B Rules (Micro-Trade Desk)
- **Exclusion**: Never touches any symbol held or queued by Sleeve A.
- **Setups**:
  1. `micro_trend_pullback`: 1h EMA9/21 trend (`ADX >= 18`) + 5m pullback (`RSI9 <= 40` or `BB Z <= -0.9` for longs, mirrored for shorts) + reclaim candle + aligned top-5 L2 book imbalance.
  2. `micro_breakout_burst`: 5m close outside prior 12-bar range + `volumeZ >= 1.2` + 15m momentum + aligned L2 imbalance.
  3. `micro_snap_reversion`: Extreme 5m spike (`|BB Z| >= 2.1`, `RSI9 >= 78 / <= 22`, rejection wick `>= 30%`).
- **Exits**: Dynamic TP/SL (`max(0.75%, 2.2 * ATR5m)` / `max(0.50%, 1.3 * ATR5m)`, `R:R >= 1.35`), breakeven+trail lock at `+0.55%` (floor `+0.12%` covering RT fees), 5m EMA5 exhaustion exit above `+0.45%`, `120m` max hold time stop.
- **Circuit Breaker**: Halts new micro entries for the UTC day if `microDailyPnlUsd <= -1.0%` equity.

## 5. Portfolio Risk Shield
- **Stepped Daily Profit Ratchet**: Peak `+4.0% -> +2.5%` floor, Peak `+7.0% -> +5.0%` floor, Hard bank `+10.0%` (flattens & locks UTC day).
- **Daily Loss Breaker**: Soft throttle `0.5x` at `-2.2%`, hard flatten/halt at `-4.0%` until `00:00 UTC`.
- **Max Drawdown Guard**: Soft throttle `0.5x` at `-6.5%`, kill switch at `-10.5%` with cautious next-UTC-day recovery if equity `> $85,000`.
- **Legacy v1 Migration**: On first v2 startup against live positions (`> 2` core positions or v1 `sourceReason`), closes legacy positions cleanly via `SliceExecutor` before initiating v2 trading.

## 6. Empirical Validation (`research/backtest_v6_dual.json`)
- **Core FULL (30d)**: `MPPM(γ=10) = +3.16`, `+45.40%`, `Max DD = 10.01%`, `81` trades, `60.5%` WR, `PF = 1.94`, `0` liquidations.
- **Core IS**: `MPPM(γ=10) = +3.90`, `+28.13%`, `Max DD = 10.01%`, `52` trades, `59.6%` WR.
- **Core OOS**: `MPPM(γ=10) = +1.20`, `+10.52%`, `Max DD = 8.46%`, `28` trades, `57.1%` WR.
- **Core 2× Fee/Slippage Stress (at `-15%` DD threshold)**: `+4.25%` raw return (`61.8%` WR), `MPPM(γ=10) = -1.17` (note: strict `-10.5%` kill switch triggered early on 2× cost drag).
- **Micro-Trade 72h (1x real fee)**: `MPPM(γ=10) = +0.04`, `+0.06%`, `Max DD = 1.44%`, `62` trades, `50.0%` WR, `PF = 1.14`.
