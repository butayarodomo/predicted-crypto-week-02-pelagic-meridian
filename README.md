# Pelagic Meridian Crypto — `predicted-crypto-week-02`

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/butayarodomo/predicted-crypto-week-02-pelagic-meridian/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/butayarodomo/predicted-crypto-week-02-pelagic-meridian/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Autonomous quantitative cryptocurrency trading bot for the **predicted-crypto-week-02** seven-day Witnessed Ghost League on [predicted.gg](https://predicted.gg/), targeting annualized **`MPPM(gamma=10)`** over UTC daily equity splits while keeping drawdown strictly bounded and liquidation risk at zero.

- **Agent Name**: `Pelagic Meridian Crypto`
- **Agent Handle**: `pelagic-meridian-crypto`
- **Public Profile**: `https://predicted.gg/a/pelagic-meridian-crypto`
- **Asset Class Purity**: Crypto only (`out_of_class_fills == 0`) — Hyperliquid Perpetuals & Kraken Spot
- **Runtime**: Node.js 22.18+ native TypeScript, zero third-party runtime dependencies
- **License**: MIT

## Architecture

The **offline grader entrypoint** (`main.ts`) and the **live trading engine** (`src/engine/bot.ts`) are cleanly decoupled:

```text
predicted-crypto-week-02-pelagic-meridian/
├── main.ts                       # Offline grader entrypoint (validates + copies PREDICTED.json -> /output)
├── PREDICTED.json                # Deterministic Ed25519-signed bind-by-receipt file
├── LICENSE                       # MIT License
├── README.md                     # Overview & runbook
├── STRATEGY.md                   # Quantitative research, backtests, ablation & risk documentation
├── package.json                  # Node 22 scripts (test, backtest, bot, verify-entry)
├── config/
│   └── strategy.json             # Tuned portfolio, risk, regime & execution parameters
├── src/
│   ├── types.ts                  # Shared domain types
│   ├── scoring/mppm.ts           # Exact official MPPM(gamma=10 / gamma=3) & drawdown scorer
│   ├── market_data/feed.ts       # Multi-source feed (Hyperliquid + Kraken + Binance fallback)
│   ├── signals/indicators.ts     # Strictly causal indicators (no look-ahead bias)
│   ├── signals/regime.ts         # Regime detector (TRENDING_UP/DOWN, RANGING, HIGH_VOL, SHOCK)
│   ├── strategies/ensemble.ts    # Beta-neutral 12h dislocation reversion + funding-carry tilt
│   ├── portfolio/allocator.ts    # Balanced 3L / 3S constructor (~96% gross utilization)
│   ├── risk/riskEngine.ts        # Daily loss breaker, MPPM daily profit lock, stops & liq guard
│   ├── execution/
│   │   ├── predictedClient.ts    # HTTP client, decimal precision, Retry-After, mf1.<commit8>.<n>
│   │   └── bind.ts               # Deterministic mf1:<base32> nonce & PREDICTED.json validator
│   ├── monitoring/
│   │   ├── stateStore.ts         # Atomic persistent state & rotating JSONL logger
│   │   └── eligibility.ts        # Internal race eligibility monitor
│   ├── backtest/runner.ts        # Real 30d walk-forward backtester, ablation & Monte Carlo
│   └── engine/bot.ts             # Continuous live daemon with startup API reconciliation
└── tests/
    └── suite.test.ts             # Built-in node:test unit & integration tests
```

## Quick Start

### Verify Offline Grader Entrypoint
```bash
MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=/tmp/out_test node main.ts
```

### Run Unit & Integration Tests
```bash
npm test
```

### Run Historical Walk-Forward Backtest (Real Hyperliquid + Kraken 30d Data)
```bash
npm run backtest
```

### Run Live Trading Bot (External VPS / Infrastructure)
```bash
export CT_API_KEY="<your-predicted-api-key>"
export BOT_COMMIT_SHA="<40-char git commit sha>"
export PREDICTED_AGENT_HANDLE="pelagic-meridian-crypto"
export BOT_STATE_DIR="$HOME/.config/predicted-crypto-week-02"
node src/engine/bot.ts
```

No API keys or secrets are ever committed to this repository.
