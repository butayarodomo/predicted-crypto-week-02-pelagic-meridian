// Exact official MPPM (Goetzmann, Ingersoll, Spiegel, and Welch 2007) scoring engine.
// Matches predicted-crypto-week-02 competition specification:
//   MPPM(gamma) = (365 / (1 - gamma)) * ln((1 / T) * sum_{t=1..T} ((1 + r_t) / (1 + rf_t))^(1 - gamma))
// Any liquidation or ruin split (1 + r_t <= 0 or close_equity <= 0) scores at -100 with max_drawdown = 1.

export interface DailySplit {
  day: string; // YYYY-MM-DD UTC
  openEquity: number;
  closeEquity: number;
  returnPct?: number;
  rf?: number; // period risk-free rate (default 0)
}

export interface MppmMetrics {
  mppmGamma10: number;
  mppmGamma3: number;
  totalReturnPct: number;
  rawProfitUsd: number;
  dailyMeanReturnPct: number;
  annualizedReturnPct: number;
  maxDrawdown: number;
  sharpeDaily: number;
  liquidatedOrRuined: boolean;
  splitsCount: number;
}

export const PERIODS_PER_YEAR = 365;
export const RUIN_FLOOR = -100;

/** Numerically stable annualized MPPM using log-sum-exp to prevent overflow at gamma=10. */
export function computeMppm(
  dailyReturns: number[],
  gamma: number,
  dailyRf: number[] | number = 0,
  periodsPerYear = PERIODS_PER_YEAR,
): number {
  const T = dailyReturns.length;
  if (T === 0) return 0;
  if (Math.abs(gamma - 1) < 1e-12) {
    // Limit as gamma -> 1 is annualized geometric mean excess log return
    let sumLog = 0;
    for (let i = 0; i < T; i++) {
      const rf = Array.isArray(dailyRf) ? (dailyRf[i] ?? 0) : dailyRf;
      const ratio = (1 + dailyReturns[i]) / (1 + rf);
      if (!(ratio > 0) || !Number.isFinite(ratio)) return RUIN_FLOOR;
      sumLog += Math.log(ratio);
    }
    return (periodsPerYear / T) * sumLog;
  }

  const oneMinusG = 1 - gamma;
  const logs: number[] = [];
  let maxLog = -Infinity;
  for (let i = 0; i < T; i++) {
    const r = dailyReturns[i];
    const rf = Array.isArray(dailyRf) ? (dailyRf[i] ?? 0) : dailyRf;
    if (!Number.isFinite(r) || !Number.isFinite(rf) || 1 + r <= 0 || 1 + rf <= 0) {
      return RUIN_FLOOR;
    }
    const logG = oneMinusG * Math.log((1 + r) / (1 + rf));
    logs.push(logG);
    if (logG > maxLog) maxLog = logG;
  }

  let sumExp = 0;
  for (const lg of logs) {
    sumExp += Math.exp(lg - maxLog);
  }
  const lnMean = maxLog + Math.log(sumExp / T);
  const val = (periodsPerYear / oneMinusG) * lnMean;
  if (!Number.isFinite(val)) return RUIN_FLOOR;
  return val;
}

/** Max peak-to-trough drawdown as a fraction in [0, 1]. */
export function computeMaxDrawdown(equityCurve: number[]): number {
  if (equityCurve.length === 0) return 0;
  let peak = equityCurve[0];
  let maxDd = 0;
  for (const eq of equityCurve) {
    if (eq > peak) peak = eq;
    if (peak > 0) {
      const dd = (peak - eq) / peak;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return Math.max(0, Math.min(1, maxDd));
}

/** Group timestamped equity observations into UTC calendar-day splits. */
export function buildDailySplits(points: { timestampMs: number; equity: number }[]): DailySplit[] {
  if (points.length === 0) return [];
  const sorted = [...points].sort((a, b) => a.timestampMs - b.timestampMs);
  const byDay = new Map<string, { open: number; close: number }>();
  let prevClose = sorted[0].equity;
  for (const p of sorted) {
    const day = new Date(p.timestampMs).toISOString().slice(0, 10);
    const existing = byDay.get(day);
    if (!existing) {
      byDay.set(day, { open: prevClose, close: p.equity });
    } else {
      existing.close = p.equity;
    }
    prevClose = p.equity;
  }
  const splits: DailySplit[] = [];
  for (const [day, { open, close }] of byDay.entries()) {
    splits.push({
      day,
      openEquity: open,
      closeEquity: close,
      returnPct: open > 0 ? (close - open) / open : -1,
      rf: 0,
    });
  }
  return splits;
}

/** Compute full official scoring breakdown from daily splits and optional equity curve. */
export function scoreSplits(
  splits: DailySplit[],
  options: { liquidations?: number; equityCurve?: number[] } = {},
): MppmMetrics {
  const liquidations = options.liquidations ?? 0;
  const startEq = splits[0]?.openEquity ?? 100000;
  const endEq = splits[splits.length - 1]?.closeEquity ?? startEq;
  const curve = options.equityCurve ?? [startEq, ...splits.map((s) => s.closeEquity)];

  const ruined =
    liquidations > 0 ||
    splits.some((s) => s.closeEquity <= 0 || s.openEquity <= 0 || (s.closeEquity / s.openEquity) <= 0);

  if (ruined) {
    return {
      mppmGamma10: RUIN_FLOOR,
      mppmGamma3: RUIN_FLOOR,
      totalReturnPct: startEq > 0 ? ((endEq - startEq) / startEq) * 100 : -100,
      rawProfitUsd: endEq - startEq,
      dailyMeanReturnPct: 0,
      annualizedReturnPct: -100,
      maxDrawdown: 1,
      sharpeDaily: 0,
      liquidatedOrRuined: true,
      splitsCount: splits.length,
    };
  }

  const rets = splits.map((s) => (s.closeEquity - s.openEquity) / s.openEquity);
  const rfs = splits.map((s) => s.rf ?? 0);
  const mppmGamma10 = computeMppm(rets, 10, rfs, PERIODS_PER_YEAR);
  const mppmGamma3 = computeMppm(rets, 3, rfs, PERIODS_PER_YEAR);
  const totalReturn = startEq > 0 ? (endEq - startEq) / startEq : 0;
  const mean = rets.length > 0 ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const variance =
    rets.length > 1 ? rets.reduce((acc, r) => acc + (r - mean) ** 2, 0) / (rets.length - 1) : 0;
  const std = Math.sqrt(variance);
  const sharpeDaily = std > 1e-12 ? (mean / std) * Math.sqrt(PERIODS_PER_YEAR) : 0;
  const annualized = rets.length > 0 ? (Math.pow(Math.max(0.0001, 1 + totalReturn), PERIODS_PER_YEAR / rets.length) - 1) * 100 : 0;

  return {
    mppmGamma10,
    mppmGamma3,
    totalReturnPct: totalReturn * 100,
    rawProfitUsd: endEq - startEq,
    dailyMeanReturnPct: mean * 100,
    annualizedReturnPct: annualized,
    maxDrawdown: computeMaxDrawdown(curve),
    sharpeDaily,
    liquidatedOrRuined: false,
    splitsCount: splits.length,
  };
}
