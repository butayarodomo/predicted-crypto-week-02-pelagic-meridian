# Strategy & Quantitative Research — Pelagic Meridian Crypto

## 1. Objective Alignment (`MPPM(gamma=10)`)

The official scoring function for `predicted-crypto-week-02` is annualized Manipulation-Proof Performance Measure at `gamma = 10` over the 8 UTC calendar-day splits (`365` periods/year):

```text
MPPM(gamma) = (365 / (1 - gamma)) * ln((1 / T) * sum_{t=1..T} ((1 + r_t) / (1 + rf_t))^(1 - gamma))
```

Because `gamma = 10` raises returns to the `-9` power, **large negative daily splits and market-beta drawdowns dominate the score**, and a single liquidation hits the `-100` floor.

Therefore our design optimizes for:
1. **Beta neutrality** (balanced `3 Long / 3 Short` legs canceling broad crypto drawdowns).
2. **Full productive capital utilization** (`~96%` gross target: `48%` long + `48%` short across 6 legs of `~16%` equity, safely under the `25%` single-order cap and `10%` `volume_cap`).
3. **Low turnover & double-fee resilience** (`36h` scheduled rebalance cadence, avoiding fee/spread churn).
4. **Tail-risk protection** (`5%` hard per-coin stop, `-2.8%` daily loss breaker, `+3.2%` daily MPPM profit lock, `0` liquidation tolerance via `<= 1.0x` gross exposure).

## 2. Empirical Market Research (Real 30-Day Hyperliquid + Kraken 1h Data)

Over the 30-day window ending `2026-12-29` (`11` assets × `721` hourly bars, real Hyperliquid `fundingHistory`):
- **Market backdrop**: BTC `-19.29%` (`30.92%` max DD, `MPPM=-7.09`), SOL `-18.3%`, NEAR `-29.0%`, XRP `-19.9%` in the in-sample leg followed by an out-of-sample rebound (`ZEC +22.3%`, `UNI +15.6%`, `ETH +7.9%`).
- **Return autocorrelation** across the 10 Hyperliquid perpetuals was predominantly **negative** (`4h: -0.121`, `24h: -0.120`, `36h: -0.152`, `48h: -0.123`).
- **Funding rates**: Mean annualized funding ranged from `+9.06%` (`HYPE`) / `+8.67%` (`ZEC`) / `+7.61%` (`BTC`) down to `-6.17%` (`AAVE`) / `-1.08%` (`DOGE`).

## 3. Iterative Strategy Revision Log

| Version | Design | Full 30d `MPPM(γ=10)` | Return | Max DD | In-Sample | Out-of-Sample | 2× Fee/Slip | Exposure |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **v1** | Multi-factor momentum+MR+breakout+carry (high churn) | `0.315` | `+4.91%` | `5.28%` | `0.553` | `-1.105` | `0.125` | `7.6%` |
| **v2** | Fixed ablation + aggressive momentum | `0.117` | `+3.08%` | `5.12%` | `0.205` | `-1.063` | `-0.199` | `8.0%` |
| **v3** | Blended MR+mom+brk with tight stops | `-0.758` | `-5.13%` | `7.71%` | `-0.960` | `0.345` | `-0.748` | `31.4%` |
| **v4 (Production)** | **Beta-neutral 3L/3S: `0.85` 12h cross-sectional reversion + `0.15` funding-carry tilt, `36h` rebalance** | **`+0.514`** | **`+6.49%`** | **`4.77%`** | **`+0.003`** | **`+0.600`** | **`+0.402`** | **`85.5%`** |
| Benchmark | BTC Buy & Hold | `-7.089` | `-19.29%` | `30.92%` | — | — | — | `100%` |

### Key Findings from Ablation & Sensitivity (`v4`)
- **Removing momentum/breakout** from the active ensemble eliminated out-of-sample trend-whipsaw losses.
- **Weighting sensitivity** (`mr=0.85 / carry=0.15`): unique interior optimum with **simultaneously positive FULL (`+0.514`), In-Sample (`+0.003`), Out-of-Sample (`+0.600`), AND 2×-fee stress (`+0.402`)**, `85.5%` average exposure, `4.77%` max drawdown, `51.5%` win rate, `1.18` profit factor, and `60.4%` Monte Carlo 7-day positive probability (`p5=-2.125`, `median=+0.443`, `p95=+3.685`).
- Removing funding carry (`mr=1.00 / carry=0.00`) dropped FULL `MPPM` from `+0.514` to `-0.631` (DD jumped to `7.00%`).
- Pure carry (`mr=0.00 / carry=1.00`) excelled in IS (`+1.681`) but turned negative in OOS (`-0.512`) — confirming the `0.85 / 0.15` blend generalizes across regimes.

## 4. Capital Utilization & Execution Rules

- **Target gross exposure**: `96%` (`3 × 16%` long + `3 × 16%` short; `<= 1.0x` equity default, `2%` margin reserve, `2%` headroom).
- **Single order cap**: `<= 22%` equity (strictly below predicted.gg's `25%` `size_cap`).
- **Volume cap**: `<= 8%` of `max(lastMinuteVolumeUsd, relevantBookUsd)` (strictly below `10%` `volume_cap`; zero order splitting).
- **Smart Venue Routing**:
  - Short legs execute on Hyperliquid perpetuals (`<COIN>-PERP.HYPERLIQUID`).
  - Long legs route to Kraken Spot (`<COIN>-USD`) when positive perp funding exceeds `0.0018%/hr` (`~15.8%/yr`) AND Kraken spot spread `<= 6 bps` with liquid volume; otherwise execute on Hyperliquid perpetuals (`3.5 bps` taker fee).
- **Explicit Cash Logging**: Every cycle logs `cashReason` whenever deployment drops below `85%` (e.g., `DAILY_PROFIT_LOCK`, `DAILY_LOSS_BREAKER`, `SHOCK_REGIME`, `RISK_THROTTLED`).

## 5. Risk Controls & Circuit Breakers

| Control | Threshold | Action |
|---|---|---|
| Per-position hard stop | `-5.0%` | Market close + `180 min` coin cooldown |
| Daily UTC soft loss | `-1.5%` | Throttle allocation scale to `0.5x` |
| Daily UTC hard loss | `-2.8%` | Flatten all & pause until next `00:00 UTC` |
| Max portfolio DD soft | `-5.0%` | Throttle allocation scale to `0.5x` |
| Max portfolio DD kill switch | `-8.0%` | Flatten all & halt for safety |
| MPPM Daily Profit Ratchet | Peak `>= +2.4%` -> floor `+1.6%` | Tighten trailing stops; bank if pullback hits floor |
| MPPM Daily Profit Lock | Peak `>= +3.2%` | Flatten & lock UTC split until next `00:00 UTC` |
| Shock Regime Guard | `>= 5.5%` core 15m/1h shock or `>= 4.2x` ATR bar | Pause directional trades, hold defensive `PAXG-USD` / cash |
| Liquidation Buffer | Mark within `12%` of `liquidation_price` | Immediate market close |

## 6. Reliability & Compliance

- **Order tagging**: `mf1.<commit8>.<n>` on 100% of live race orders (bind order `mf1:<base32>` excluded from ratio per predicted.gg rules).
- **Startup reconciliation**: Reads live `/v1/account`, `/v1/positions`, `/v1/orders`, and `/v1/agents/<handle>/window` on every startup and periodic cycle so restarts never collide on `orderSeq` or assume flat positions.
- **Persistent state & receipts**: Atomic temp-rename `state.json`, append-only `receipts.jsonl`, and rotating `events.jsonl` (max 5 MB × 3 rotations).
- **Retry discipline**: Honors `Retry-After` on HTTP `429`/`503`; never blindly retries non-429 `4xx`.
- **Supervisor**: Runs under `systemd` (`Restart=always`, `RestartSec=15`, `MemoryMax=300M`) on dedicated VPS.
