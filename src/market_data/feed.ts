// Multi-source verified market data engine (Hyperliquid Perps L2 + 5m/15m/1h + Kraken Spot + Binance fallback).
// Enforces timestamp freshness, top-5 L2 book imbalance, and cross-venue price divergence guards.

import type { AssetMarketSnapshot, Candle, LiveTicker, StrategyConfig } from '../types.ts';

async function fetchJsonWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 10000): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithRetry(url: string, init: RequestInit = {}, retries = 2): Promise<unknown> {
  let lastErr: unknown;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fetchJsonWithTimeout(url, init, 10000);
    } catch (err) {
      lastErr = err;
      if (i < retries) await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw lastErr;
}

export function parseHyperliquidCandles(raw: unknown): Candle[] {
  if (!Array.isArray(raw)) return [];
  const out: Candle[] = [];
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const t = Number(r.t);
    const T = Number(r.T ?? t);
    const o = Number(r.o);
    const h = Number(r.h);
    const l = Number(r.l);
    const c = Number(r.c);
    const v = Number(r.v ?? 0);
    if (!Number.isFinite(t) || !(c > 0) || !(h >= l)) continue;
    out.push({
      timestamp: t,
      closeTime: T,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: v,
      quoteVolume: v * c,
    });
  }
  out.sort((a, b) => a.timestamp - b.timestamp);
  return out;
}

export function parseKrakenOhlc(raw: unknown): Candle[] {
  if (!Array.isArray(raw)) return [];
  const out: Candle[] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 7) continue;
    const t = Number(row[0]) * 1000;
    const o = Number(row[1]);
    const h = Number(row[2]);
    const l = Number(row[3]);
    const c = Number(row[4]);
    const v = Number(row[6]);
    if (!Number.isFinite(t) || !(c > 0) || !(h >= l)) continue;
    out.push({
      timestamp: t,
      closeTime: t + 3600_000,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: v,
      quoteVolume: v * c,
    });
  }
  out.sort((a, b) => a.timestamp - b.timestamp);
  return out;
}

export async function fetchHyperliquidMetaCtxs(): Promise<Map<string, LiveTicker>> {
  const resp = (await fetchWithRetry('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
  })) as [Record<string, unknown>, Record<string, unknown>[]];

  const universe = (resp[0]?.universe as { name: string }[]) ?? [];
  const ctxs = resp[1] ?? [];
  const now = Date.now();
  const map = new Map<string, LiveTicker>();

  for (let i = 0; i < Math.min(universe.length, ctxs.length); i++) {
    const coin = universe[i].name;
    const ctx = ctxs[i];
    const markPrice = Number(ctx.markPx ?? ctx.midPx ?? 0);
    const midPrice = Number(ctx.midPx ?? markPrice);
    if (!(markPrice > 0)) continue;
    const impactPxs = Array.isArray(ctx.impactPxs) ? ctx.impactPxs : [];
    const bid = impactPxs[0] ? Number(impactPxs[0]) : midPrice * 0.9997;
    const ask = impactPxs[1] ? Number(impactPxs[1]) : midPrice * 1.0003;
    const spreadBps = midPrice > 0 ? Math.max(0.1, ((ask - bid) / midPrice) * 10000) : 5;
    const dayVol = Number(ctx.dayNtlVlm ?? 0);
    const oiBase = Number(ctx.openInterest ?? 0);
    const estDepth = Math.max(150000, dayVol * 0.005);
    map.set(coin, {
      coin,
      symbol: `${coin}-PERP.HYPERLIQUID`,
      venue: 'HYPERLIQUID',
      instrumentType: 'perp',
      price: midPrice,
      bid,
      ask,
      spreadBps,
      markPrice,
      fundingRatePerHour: Number(ctx.funding ?? 0),
      openInterestUsd: oiBase * markPrice,
      premium: Number(ctx.premium ?? 0),
      dayVolumeUsd: dayVol,
      lastMinuteVolumeUsd: dayVol / 1440,
      topBookUsd: Math.max(25000, dayVol * 0.0005),
      totalShownBookUsd: estDepth,
      bidDepthUsd: estDepth,
      askDepthUsd: estDepth,
      bookImbalance: 0,
      timestampMs: now,
    });
  }
  return map;
}

export async function fetchHyperliquidBook(coin: string): Promise<{
  bid: number;
  ask: number;
  totalShownBookUsd: number;
  topBookUsd: number;
  bidDepthUsd: number;
  askDepthUsd: number;
  bookImbalance: number;
} | null> {
  try {
    const resp = (await fetchJsonWithTimeout(
      'https://api.hyperliquid.xyz/info',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'l2Book', coin }),
      },
      6000,
    )) as { levels?: [{ px: string; sz: string }[], { px: string; sz: string }[]] };
    const bids = resp?.levels?.[0] ?? [];
    const asks = resp?.levels?.[1] ?? [];
    if (bids.length === 0 || asks.length === 0) return null;
    const bid = Number(bids[0].px);
    const ask = Number(asks[0].px);
    const topBookUsd = Math.min(Number(bids[0].sz) * bid, Number(asks[0].sz) * ask);
    const top5Bids = bids.slice(0, 5);
    const top5Asks = asks.slice(0, 5);
    const bidDepthUsd = top5Bids.reduce((a, lv) => a + Number(lv.px) * Number(lv.sz), 0);
    const askDepthUsd = top5Asks.reduce((a, lv) => a + Number(lv.px) * Number(lv.sz), 0);
    const totalBidAll = bids.reduce((a, lv) => a + Number(lv.px) * Number(lv.sz), 0);
    const totalAskAll = asks.reduce((a, lv) => a + Number(lv.px) * Number(lv.sz), 0);
    const bookImbalance = (bidDepthUsd - askDepthUsd) / Math.max(1, bidDepthUsd + askDepthUsd);
    return {
      bid,
      ask,
      topBookUsd,
      totalShownBookUsd: Math.min(totalBidAll, totalAskAll),
      bidDepthUsd,
      askDepthUsd,
      bookImbalance,
    };
  } catch {
    return null;
  }
}

export async function fetchHyperliquidCandles(
  coin: string,
  interval: '15m' | '1h' | '5m' | '4h',
  lookbackHours: number,
): Promise<Candle[]> {
  const endTime = Date.now();
  const startTime = endTime - lookbackHours * 3600_000;
  const raw = await fetchWithRetry('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'candleSnapshot',
      req: { coin, interval, startTime, endTime },
    }),
  });
  return parseHyperliquidCandles(raw);
}

export async function fetchHyperliquidFundingHistory(
  coin: string,
  lookbackHours: number,
): Promise<{ time: number; rate: number; premium: number }[]> {
  const startTime = Date.now() - lookbackHours * 3600_000;
  const raw = await fetchWithRetry('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'fundingHistory', coin, startTime }),
  });
  if (!Array.isArray(raw)) return [];
  return raw
    .map((r) => ({
      time: Number((r as Record<string, unknown>).time ?? 0),
      rate: Number((r as Record<string, unknown>).fundingRate ?? 0),
      premium: Number((r as Record<string, unknown>).premium ?? 0),
    }))
    .filter((x) => Number.isFinite(x.time) && Number.isFinite(x.rate))
    .sort((a, b) => a.time - b.time);
}

export async function fetchKrakenTickers(spotToKrakenPair: Record<string, string>): Promise<Map<string, LiveTicker>> {
  const pairs = Object.values(spotToKrakenPair).join(',');
  if (!pairs) return new Map();
  const resp = (await fetchWithRetry(`https://api.kraken.com/0/public/Ticker?pair=${encodeURIComponent(pairs)}`)) as {
    error?: string[];
    result?: Record<string, { a: string[]; b: string[]; c: string[]; v: string[]; p: string[] }>;
  };
  if (resp.error && resp.error.length > 0 && !resp.result) {
    throw new Error(`Kraken ticker error: ${resp.error.join(', ')}`);
  }
  const result = resp.result ?? {};
  const pairToSymbol = new Map<string, string>();
  for (const [sym, kr] of Object.entries(spotToKrakenPair)) {
    pairToSymbol.set(kr, sym);
  }
  const now = Date.now();
  const map = new Map<string, LiveTicker>();
  for (const [krPair, data] of Object.entries(result)) {
    const sym = pairToSymbol.get(krPair) ?? krPair;
    const coin = sym.replace(/-USD$/, '');
    const last = Number(data.c?.[0] ?? 0);
    const bid = Number(data.b?.[0] ?? last);
    const ask = Number(data.a?.[0] ?? last);
    const bidSz = Number(data.b?.[2] ?? data.b?.[1] ?? 0);
    const askSz = Number(data.a?.[2] ?? data.a?.[1] ?? 0);
    const vol24Base = Number(data.v?.[1] ?? 0);
    if (!(last > 0)) continue;
    const spreadBps = ((ask - bid) / last) * 10000;
    const dayVolUsd = vol24Base * last;
    const bidDepthUsd = Math.max(5000, bidSz * bid);
    const askDepthUsd = Math.max(5000, askSz * ask);
    const topUsd = Math.min(bidDepthUsd, askDepthUsd);
    map.set(coin, {
      coin,
      symbol: sym,
      venue: 'KRAKEN',
      instrumentType: 'spot',
      price: last,
      bid,
      ask,
      spreadBps: Math.max(0.05, spreadBps),
      markPrice: (bid + ask) / 2,
      fundingRatePerHour: 0,
      openInterestUsd: 0,
      premium: 0,
      dayVolumeUsd: dayVolUsd,
      lastMinuteVolumeUsd: dayVolUsd / 1440,
      topBookUsd: topUsd,
      totalShownBookUsd: topUsd * 4,
      bidDepthUsd,
      askDepthUsd,
      bookImbalance: (bidDepthUsd - askDepthUsd) / Math.max(1, bidDepthUsd + askDepthUsd),
      timestampMs: now,
    });
  }
  return map;
}

export async function fetchKrakenOhlc(krakenPair: string, intervalMinutes = 60): Promise<Candle[]> {
  const resp = (await fetchWithRetry(
    `https://api.kraken.com/0/public/OHLC?pair=${encodeURIComponent(krakenPair)}&interval=${intervalMinutes}`,
  )) as { error?: string[]; result?: Record<string, unknown> };
  const result = resp.result ?? {};
  const arrKey = Object.keys(result).find((k) => k !== 'last');
  if (!arrKey) return [];
  return parseKrakenOhlc(result[arrKey]);
}

export async function fetchBinanceFallbackCandles(
  coin: string,
  interval: '5m' | '15m' | '1h',
  limit = 160,
): Promise<Candle[]> {
  const pair = `${coin}USDT`;
  const resp = (await fetchWithRetry(
    `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(pair)}&interval=${interval}&limit=${limit}`,
  )) as unknown[][];
  if (!Array.isArray(resp)) return [];
  return resp
    .map((r) => ({
      timestamp: Number(r[0]),
      closeTime: Number(r[6]),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5]),
      quoteVolume: Number(r[7] ?? Number(r[5]) * Number(r[4])),
    }))
    .filter((c) => Number.isFinite(c.timestamp) && c.close > 0);
}

/** Collect live validated market snapshots across the full crypto universe.
 *  When `fastOnly` is true, refreshes live tickers, L2 depth, and 5m candles while reusing cached 1h/15m candles.
 */
export async function fetchMarketSnapshots(
  cfg: StrategyConfig,
  allowedCoins?: Set<string>,
  options: { fastOnly?: boolean; prevSnapshots?: Map<string, AssetMarketSnapshot> } = {},
): Promise<Map<string, AssetMarketSnapshot>> {
  const now = Date.now();
  const [hlResult, krResult] = await Promise.allSettled([
    fetchHyperliquidMetaCtxs(),
    options.fastOnly && options.prevSnapshots ? Promise.resolve(new Map<string, LiveTicker>()) : fetchKrakenTickers(cfg.universe.spotToKrakenPair),
  ]);

  const hlMap = hlResult.status === 'fulfilled' ? hlResult.value : new Map<string, LiveTicker>();
  const krMap = krResult.status === 'fulfilled' ? krResult.value : new Map<string, LiveTicker>();

  const coinSet = new Set<string>([...cfg.universe.perps, cfg.universe.defensiveSpotSymbol.replace(/-USD$/, '')]);
  const coins = [...coinSet].filter((c) => !allowedCoins || allowedCoins.has(c));

  const out = new Map<string, AssetMarketSnapshot>();
  await Promise.all(
    coins.map(async (coin) => {
      const prev = options.prevSnapshots?.get(coin);
      const perp = hlMap.get(coin) ?? null;
      const spot = krMap.get(coin) ?? prev?.spot ?? null;
      let candles1h: Candle[] = prev?.candles1h ?? [];
      let candles15m: Candle[] = prev?.candles15m ?? [];
      let candles5m: Candle[] = prev?.candles5m ?? [];
      let source = prev?.source ?? 'none';

      // Always refresh real L2 top-5 book depth & imbalance for Hyperliquid perps
      if (perp) {
        const bk = await fetchHyperliquidBook(coin);
        if (bk && bk.bid > 0 && bk.ask > 0) {
          perp.bid = bk.bid;
          perp.ask = bk.ask;
          perp.spreadBps = Math.max(0.1, ((bk.ask - bk.bid) / perp.price) * 10000);
          perp.topBookUsd = bk.topBookUsd;
          perp.totalShownBookUsd = bk.totalShownBookUsd;
          perp.bidDepthUsd = bk.bidDepthUsd;
          perp.askDepthUsd = bk.askDepthUsd;
          perp.bookImbalance = bk.bookImbalance;
        }
      }

      const needFullCandles = !options.fastOnly || candles1h.length < 55 || candles15m.length < 10;
      try {
        if (perp) {
          if (needFullCandles) {
            [candles1h, candles15m, candles5m] = await Promise.all([
              fetchHyperliquidCandles(coin, '1h', 160),
              fetchHyperliquidCandles(coin, '15m', 36),
              fetchHyperliquidCandles(coin, '5m', 12),
            ]);
          } else {
            candles5m = await fetchHyperliquidCandles(coin, '5m', 12);
          }
          source = 'hyperliquid';
        } else if (needFullCandles && cfg.universe.spotToKrakenPair[`${coin}-USD`]) {
          const kp = cfg.universe.spotToKrakenPair[`${coin}-USD`];
          [candles1h, candles15m] = await Promise.all([fetchKrakenOhlc(kp, 60), fetchKrakenOhlc(kp, 15)]);
          source = 'kraken';
        }
      } catch {
        // fallback to Binance
        try {
          if (needFullCandles) {
            [candles1h, candles15m, candles5m] = await Promise.all([
              fetchBinanceFallbackCandles(coin, '1h', 160),
              fetchBinanceFallbackCandles(coin, '15m', 120),
              fetchBinanceFallbackCandles(coin, '5m', 144),
            ]);
          } else {
            candles5m = await fetchBinanceFallbackCandles(coin, '5m', 144);
          }
          source = 'binance-fallback';
        } catch {
          source = prev ? prev.source : 'unavailable';
        }
      }

      // Cross-venue divergence & staleness checks
      let divergencePct = 0;
      if (perp && spot && perp.price > 0 && spot.price > 0) {
        divergencePct = Math.abs(perp.price - spot.price) / Math.min(perp.price, spot.price);
      }
      const refTicker = perp ?? spot;
      const lastBar = candles1h[candles1h.length - 1];
      const quoteStale = !refTicker || now - refTicker.timestampMs > cfg.staleQuoteMaxMs;
      const barStale = !lastBar || now - lastBar.timestamp > 3 * 3600_000;
      const divergent = divergencePct > cfg.crossVenueDivergenceMaxPct;

      out.set(coin, {
        coin,
        perp,
        spot,
        candles1h,
        candles15m,
        candles5m,
        fundingHistory: [],
        source,
        fetchedAtMs: now,
        stale: quoteStale || barStale || divergent || candles1h.length < 55,
        divergencePct,
      });
    }),
  );

  return out;
}
