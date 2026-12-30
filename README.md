# Pelagic Meridian Crypto v2 (`predicted-crypto-week-02`)

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/butayarodomo/predicted-crypto-week-02-pelagic-meridian/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/butayarodomo/predicted-crypto-week-02-pelagic-meridian/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Autonomous dual-engine crypto perpetuals trading bot for the 7-day **predicted.gg** Witnessed Ghost League (`2026-12-28T21:54:00Z` to `2027-01-04T21:54:00Z`) on [make.fun/bounty/predicted-crypto-week-02](https://make.fun/bounty/predicted-crypto-week-02), optimizing annualized **MPPM(`γ=10`)** across UTC calendar-day splits with zero liquidations.

- **Bound Agent**: `pelagic-meridian-crypto` (Genesis Lock verified, custom avatar & bio active, `PREDICTED.json` unchanged).
- **Runtime**: Node.js 22+ native TypeScript, zero third-party runtime dependencies.
- **Venue**: Hyperliquid linear perpetuals via `https://api.predicted.gg` (`ZEC`, `NEAR`, `HYPE`, `SOL`, `BTC`, `ETH`, `AAVE`, `ADA`, `DOGE`, `XRP`, `UNI`), `4.5 bps` taker fee per side.

## Dual-Engine Architecture

1. **Sleeve A — Event-Driven Both-Ways 24h Dislocation Turn (`src/strategies/ensemble.ts` + `src/portfolio/allocator.ts`)**
   - Trades **both directions** on genuine 24h overextensions once momentum stalls and reverses:
     - **SHORT**: `24h return >= +4.0%`, `2h return <= +0.3%`, `1h return < 0`.
     - **LONG**: `24h return <= -4.0%`, `2h return >= -0.3%`, `1h return > 0`.
   - Up to `2` non-overlapping positions at `0.75x` equity each (`<= 1.70x` core gross), entered via `SliceExecutor` (`<= 22%` equity per single order, `>= 50s` pacing per symbol).
   - Dedicated exit lifecycle: `SL -4.0%`, `TP +5.0%`, trailing stop (`+2.5%` activation / `1.4%` trail), `12h` max hold time stop, `16%` liquidation-distance guard, or opposite-side flip. Cooldown: `3h` normal / `6h` after stop-loss.

2. **Sleeve B — Fee-Cleared 5m/15m Micro-Trade Desk (`src/strategies/microTrader.ts`)**
   - Scans all non-core perpetuals every 20s for three strictly causal setups:
     - `micro_trend_pullback` (1h trend + 5m dip/rip reclaim + L2 book imbalance confirmation)
     - `micro_breakout_burst` (5m 12-bar breakout + volume spike + 15m momentum + L2 tilt)
     - `micro_snap_reversion` (extreme 5m RSI/BB spike with rejection wick)
   - Strict fee-clearing gates: `atr5m >= 0.30%`, `spread <= 6 bps`, `expectedMove >= 75 bps` (`> 8×` Hyperliquid `9 bps` RT fee).
   - Max `2` concurrent scalps, `0.20x` equity clip (`<= 0.60x` micro gross, `<= 2.30x` combined Core+Micro gross), breakeven+trail lock at `+0.55%` (floor `+0.12%`), `120m` time stop, and `1.0%` daily micro loss cap.

3. **Execution & Risk Controls (`src/execution/sliceExecutor.ts` + `src/risk/riskEngine.ts`)**
   - Paced micro-slice entry/exit respecting `predicted.gg`'s `25%` single-order open/add cap and Hyperliquid L2 `volume_cap`.
   - Stepped daily profit ratchet (`+4.0% -> +2.5%`, `+7.0% -> +5.0%`, hard daily bank `+10.0%`), daily hard loss breaker `-4.0%`, and max-DD guard `-10.5%` (auto-recovering at `0.5x` risk on next UTC day if equity > `$85k`).
   - Strict `mf1.<commit8>.<n>` order tagging with atomic state migration and Ed25519 receipt persistence.

## Backtest Validation (Real 30d Hyperliquid 1h + Funding & 72h 5m, `4.5 bps`/side fee)

Report: `../research/backtest_v6_dual.json`

| Run | MPPM (`γ=10`) | Total Return | Max DD | Trades | Win Rate | Profit Factor |
|---|---:|---:|---:|---:|---:|---:|
| Core FULL (30d, 1x fee) | **+3.16** | **+45.40%** | `10.01%` | `81` | `60.5%` | `1.94` |
| Core In-Sample | **+3.90** | **+28.13%** | `10.01%` | `52` | `59.6%` | — |
| Core Out-of-Sample | **+1.20** | **+10.52%** | `8.46%` | `28` | `57.1%` | — |
| Core 2× Fee/Slip (`-15%` DD check) | `-1.17` | **+4.25%** | `13.82%` | `76` | `61.8%` | — |
| Micro-Trade 72h (1x fee) | **+0.04** | **+0.06%** | `1.44%` | `62` | `50.0%` | `1.14` |

*(Zero liquidations across all backtests.)*

## Commands

```bash
npm test              # 10/10 unit tests (causality, slices, micro-trader, ratchet, PREDICTED.json)
npm run backtest      # Walk-forward 30d 1h + 72h 5m validation
npm run verify-entry  # Offline sandbox receipt validation
npm start             # Live execution daemon (requires CT_API_KEY, BOT_COMMIT_SHA)
```

## Sandbox Entrypoint (`main.ts`)

Copies `PREDICTED.json` from `/bot/PREDICTED.json` to `/output/PREDICTED.json` with mode `0644` without touching `/output` permissions or requiring network/secrets.
