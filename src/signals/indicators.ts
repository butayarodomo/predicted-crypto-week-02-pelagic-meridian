// Causal technical indicators for both Core (1h/15m) and Micro-Trade (5m) engines.
// Strictly zero look-ahead: only reads bars [0..idx].

import type { Candle, IndicatorSnapshot, MicroIndicatorSnapshot } from '../types.ts';

export function sma(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (period <= 0 || values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function ema(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (period <= 0 || values.length < period) return out;
  const k = 2 / (period + 1);
  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i];
  out[period - 1] = seed / period;
  for (let i = period; i < values.length; i++) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

export function rsi(closes: number[], period = 14): number[] {
  const out = new Array<number>(closes.length).fill(NaN);
  if (closes.length <= period) return out;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function stochasticK(candles: Candle[], period = 14): number {
  if (candles.length < period) return 50;
  const slice = candles.slice(candles.length - period);
  let lo = Infinity;
  let hi = -Infinity;
  for (const c of slice) {
    if (c.low < lo) lo = c.low;
    if (c.high > hi) hi = c.high;
  }
  const range = hi - lo;
  if (range <= 1e-12) return 50;
  return ((candles[candles.length - 1].close - lo) / range) * 100;
}

export function atr(candles: Candle[], period = 14): number[] {
  const out = new Array<number>(candles.length).fill(NaN);
  if (candles.length <= period) return out;
  const trs: number[] = [candles[0].high - candles[0].low];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const pc = candles[i - 1].close;
    trs.push(Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc)));
  }
  let sum = 0;
  for (let i = 1; i <= period; i++) sum += trs[i];
  out[period] = sum / period;
  for (let i = period + 1; i < candles.length; i++) {
    out[i] = (out[i - 1] * (period - 1) + trs[i]) / period;
  }
  return out;
}

export function adx(candles: Candle[], period = 14): { adx: number; plusDi: number; minusDi: number } {
  if (candles.length < period * 2 + 2) {
    return { adx: 20, plusDi: 20, minusDi: 20 };
  }
  const trs: number[] = [];
  const plusDm: number[] = [];
  const minusDm: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const cur = candles[i];
    const prev = candles[i - 1];
    const tr = Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close));
    const upMove = cur.high - prev.high;
    const downMove = prev.low - cur.low;
    trs.push(tr);
    plusDm.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDm.push(downMove > upMove && downMove > 0 ? downMove : 0);
  }
  let smTr = 0;
  let smPlus = 0;
  let smMinus = 0;
  for (let i = 0; i < period; i++) {
    smTr += trs[i];
    smPlus += plusDm[i];
    smMinus += minusDm[i];
  }
  const dxs: number[] = [];
  let lastPlusDi = 0;
  let lastMinusDi = 0;
  for (let i = period; i < trs.length; i++) {
    smTr = smTr - smTr / period + trs[i];
    smPlus = smPlus - smPlus / period + plusDm[i];
    smMinus = smMinus - smMinus / period + minusDm[i];
    lastPlusDi = smTr > 1e-12 ? (100 * smPlus) / smTr : 0;
    lastMinusDi = smTr > 1e-12 ? (100 * smMinus) / smTr : 0;
    const denom = lastPlusDi + lastMinusDi;
    dxs.push(denom > 1e-12 ? (100 * Math.abs(lastPlusDi - lastMinusDi)) / denom : 0);
  }
  if (dxs.length < period) return { adx: 20, plusDi: lastPlusDi, minusDi: lastMinusDi };
  let adxVal = 0;
  for (let i = 0; i < period; i++) adxVal += dxs[i];
  adxVal /= period;
  for (let i = period; i < dxs.length; i++) {
    adxVal = (adxVal * (period - 1) + dxs[i]) / period;
  }
  return { adx: adxVal, plusDi: lastPlusDi, minusDi: lastMinusDi };
}

export function percentileRank(series: number[], value: number): number {
  const valid = series.filter((x) => Number.isFinite(x));
  if (valid.length === 0) return 0.5;
  let count = 0;
  for (const x of valid) if (x <= value) count++;
  return count / valid.length;
}

export function roc(closes: number[], lookback: number): number {
  if (closes.length <= lookback || lookback <= 0) return 0;
  const cur = closes[closes.length - 1];
  const prev = closes[closes.length - 1 - lookback];
  if (prev <= 0) return 0;
  return (cur - prev) / prev;
}

export function computeIndicators(
  candles1h: Candle[],
  candles15m: Candle[],
  bbStdDev = 2.0,
  relativeStrength24h = 0,
): IndicatorSnapshot | null {
  if (candles1h.length < 55) return null;
  const closes = candles1h.map((c) => c.close);
  const lastIdx = closes.length - 1;
  const price = closes[lastIdx];
  if (!(price > 0)) return null;

  const emaFastArr = ema(closes, 9);
  const emaMidArr = ema(closes, 21);
  const emaSlowArr = ema(closes, 50);
  const sma20Arr = sma(closes, 20);
  const rsiArr = rsi(closes, 14);
  const atrArr = atr(candles1h, 14);
  const adxObj = adx(candles1h, 14);

  // Bollinger bands + historical bandwidth series for squeeze percentile
  const bwSeries: number[] = [];
  let bbMid = price;
  let bbStd = 0;
  for (let i = Math.max(20, closes.length - 100); i < closes.length; i++) {
    const window = closes.slice(i - 19, i + 1);
    const mean = window.reduce((a, b) => a + b, 0) / 20;
    const varSum = window.reduce((a, b) => a + (b - mean) ** 2, 0) / 20;
    const sd = Math.sqrt(varSum);
    const bw = mean > 0 ? (2 * bbStdDev * sd) / mean : 0;
    bwSeries.push(bw);
    if (i === lastIdx) {
      bbMid = mean;
      bbStd = sd;
    }
  }
  const bbUpper = bbMid + bbStdDev * bbStd;
  const bbLower = bbMid - bbStdDev * bbStd;
  const bbBandwidth = bwSeries[bwSeries.length - 1] ?? 0;
  const bbBandwidthPctile = percentileRank(bwSeries.slice(0, -1), bbBandwidth);
  const bbZScore = bbStd > 1e-12 ? (price - bbMid) / bbStd : 0;

  // Volume z-score over last 30 bars
  const vols = candles1h.slice(Math.max(0, candles1h.length - 31), -1).map((c) => c.quoteVolume || c.volume * c.close);
  const curVol = candles1h[lastIdx].quoteVolume || candles1h[lastIdx].volume * price;
  const volMean = vols.length > 0 ? vols.reduce((a, b) => a + b, 0) / vols.length : curVol;
  const volVar = vols.length > 1 ? vols.reduce((a, b) => a + (b - volMean) ** 2, 0) / vols.length : 0;
  const volStd = Math.sqrt(volVar);
  const volumeZ = volStd > 1e-12 ? (curVol - volMean) / volStd : 0;

  // Realized volatility (24h rolling log-return std) & percentile across window
  const logRets: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) logRets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const volSeries: number[] = [];
  for (let i = 24; i <= logRets.length; i++) {
    const slice = logRets.slice(i - 24, i);
    const m = slice.reduce((a, b) => a + b, 0) / slice.length;
    const v = slice.reduce((a, b) => a + (b - m) ** 2, 0) / slice.length;
    volSeries.push(Math.sqrt(v) * Math.sqrt(24)); // daily vol decimal
  }
  const realizedVolPct = volSeries[volSeries.length - 1] ?? 0.02;
  const realizedVolPctile = percentileRank(volSeries.slice(0, -1), realizedVolPct);

  // Breakout checks against prior 20 closed highs/lows
  const prior20 = candles1h.slice(Math.max(0, lastIdx - 20), lastIdx);
  const high20 = Math.max(...prior20.map((c) => c.high));
  const low20 = Math.min(...prior20.map((c) => c.low));
  const lastBar = candles1h[lastIdx];
  const barRange = Math.max(1e-12, lastBar.high - lastBar.low);
  const upperWickRatio = (lastBar.high - Math.max(lastBar.open, lastBar.close)) / barRange;
  const lowerWickRatio = (Math.min(lastBar.open, lastBar.close) - lastBar.low) / barRange;

  const atr14 = Number.isFinite(atrArr[lastIdx]) ? atrArr[lastIdx] : price * 0.015;
  const atrPct = price > 0 ? atr14 / price : 0.015;

  // 15m short momentum & shock bar detection
  let roc15m4 = 0;
  let prevBarRangeAtr = 0;
  if (candles15m.length >= 6) {
    const c15 = candles15m.map((c) => c.close);
    roc15m4 = roc(c15, 4);
    const last15 = candles15m[candles15m.length - 1];
    const r15 = last15.high - last15.low;
    const atr15 = atr14 * 0.5;
    prevBarRangeAtr = atr15 > 1e-12 ? r15 / atr15 : 0;
  } else {
    roc15m4 = roc(closes, 1);
    prevBarRangeAtr = atr14 > 1e-12 ? barRange / atr14 : 0;
  }

  return {
    price,
    emaFast: emaFastArr[lastIdx],
    emaMid: emaMidArr[lastIdx],
    emaSlow: emaSlowArr[lastIdx],
    sma20: sma20Arr[lastIdx],
    rsi14: Number.isFinite(rsiArr[lastIdx]) ? rsiArr[lastIdx] : 50,
    stochK: stochasticK(candles1h, 14),
    bbUpper,
    bbMid,
    bbLower,
    bbBandwidth,
    bbBandwidthPctile,
    bbZScore,
    atr14,
    atrPct,
    adx14: adxObj.adx,
    plusDi: adxObj.plusDi,
    minusDi: adxObj.minusDi,
    roc4h: roc(closes, 4),
    roc6h: roc(closes, 6),
    roc12h: roc(closes, 12),
    roc24h: roc(closes, 24),
    roc72h: roc(closes, Math.min(72, closes.length - 1)),
    roc15m4,
    volumeZ,
    realizedVolPct,
    realizedVolPctile,
    upperWickRatio,
    lowerWickRatio,
    breakoutHigh20: price > high20,
    breakoutLow20: price < low20,
    prevBarRangeAtr,
    relativeStrength12h: 0,
    relativeStrength24h,
  };
}

/** Strictly causal intraday 5m indicator snapshot for the micro-trade sleeve & exhaustion-flip confirmation. */
export function computeMicroIndicators(candles5m: Candle[], bbStdDev = 2.0): MicroIndicatorSnapshot | null {
  if (candles5m.length < 25) return null;
  const closes = candles5m.map((c) => c.close);
  const lastIdx = closes.length - 1;
  const price = closes[lastIdx];
  if (!(price > 0)) return null;

  const ema5Arr = ema(closes, 5);
  const ema13Arr = ema(closes, 13);
  const ema21Arr = ema(closes, 21);
  const rsi9Arr = rsi(closes, 9);
  const atrArr = atr(candles5m, 14);

  const bwSeries: number[] = [];
  let bbMid = price;
  let bbStd = 0;
  for (let i = Math.max(20, closes.length - 60); i < closes.length; i++) {
    const win = closes.slice(i - 19, i + 1);
    const mean = win.reduce((a, b) => a + b, 0) / 20;
    const varSum = win.reduce((a, b) => a + (b - mean) ** 2, 0) / 20;
    const sd = Math.sqrt(varSum);
    bwSeries.push(mean > 0 ? (2 * bbStdDev * sd) / mean : 0);
    if (i === lastIdx) {
      bbMid = mean;
      bbStd = sd;
    }
  }
  const bbUpper = bbMid + bbStdDev * bbStd;
  const bbLower = bbMid - bbStdDev * bbStd;
  const bbBandwidth = bwSeries[bwSeries.length - 1] ?? 0;
  const bbBandwidthPctile = percentileRank(bwSeries.slice(0, -1), bbBandwidth);
  const bbZScore = bbStd > 1e-12 ? (price - bbMid) / bbStd : 0;

  const vols = candles5m.slice(Math.max(0, lastIdx - 24), lastIdx).map((c) => c.quoteVolume || c.volume * c.close);
  const curVol = candles5m[lastIdx].quoteVolume || candles5m[lastIdx].volume * price;
  const volMean = vols.length > 0 ? vols.reduce((a, b) => a + b, 0) / vols.length : curVol;
  const volVar = vols.length > 1 ? vols.reduce((a, b) => a + (b - volMean) ** 2, 0) / vols.length : 0;
  const volStd = Math.sqrt(volVar);
  const volumeZ = volStd > 1e-12 ? (curVol - volMean) / volStd : 0;

  const prior12 = candles5m.slice(Math.max(0, lastIdx - 12), lastIdx);
  const high12 = Math.max(...prior12.map((c) => c.high));
  const low12 = Math.min(...prior12.map((c) => c.low));

  const lastBar = candles5m[lastIdx];
  const barRange = Math.max(1e-12, lastBar.high - lastBar.low);
  const upperWickRatio = (lastBar.high - Math.max(lastBar.open, lastBar.close)) / barRange;
  const lowerWickRatio = (Math.min(lastBar.open, lastBar.close) - lastBar.low) / barRange;

  // Rolling UTC-day VWAP across available 5m bars
  const curDay = new Date(lastBar.timestamp).toISOString().slice(0, 10);
  let pvSum = 0;
  let vSum = 0;
  for (const b of candles5m) {
    if (new Date(b.timestamp).toISOString().slice(0, 10) !== curDay) continue;
    const tp = (b.high + b.low + b.close) / 3;
    const vol = Math.max(0, b.volume);
    pvSum += tp * vol;
    vSum += vol;
  }
  const vwapSession = vSum > 1e-12 ? pvSum / vSum : bbMid;

  const atr5m = Number.isFinite(atrArr[lastIdx]) ? atrArr[lastIdx] : price * 0.0025;
  const atr5mPct = price > 0 ? atr5m / price : 0.0025;

  return {
    price,
    ema5: ema5Arr[lastIdx],
    ema13: ema13Arr[lastIdx],
    ema21: ema21Arr[lastIdx],
    rsi9: Number.isFinite(rsi9Arr[lastIdx]) ? rsi9Arr[lastIdx] : 50,
    bbMid,
    bbUpper,
    bbLower,
    bbZScore,
    bbBandwidthPctile,
    atr5m,
    atr5mPct,
    volumeZ,
    high12,
    low12,
    roc5m1: roc(closes, 1),
    roc5m3: roc(closes, 3),
    roc5m6: roc(closes, 6),
    vwapSession,
    upperWickRatio,
    lowerWickRatio,
    isGreenCandle: lastBar.close > lastBar.open,
    isRedCandle: lastBar.close < lastBar.open,
  };
}
