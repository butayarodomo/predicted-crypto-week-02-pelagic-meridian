// HTTP client for predicted.gg with decimal-string precision, mf1.<commit8>.<n> tagging,
// Retry-After handling for 429/503, Hyperliquid 5-sig-fig price rounding, and receipt persistence.

import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AccountSnapshot, InstrumentSpec, OrderSnapshot, PositionSnapshot } from '../types.ts';

export interface PlaceOrderInput {
  client_order_id: string;
  symbol: string;
  asset_class: 'crypto';
  side: 'buy' | 'sell';
  type: 'market' | 'limit' | 'stop' | 'stop_limit';
  qty?: string;
  notional?: string;
  limit_price?: string;
  stop_price?: string;
  time_in_force: 'gtc' | 'ioc' | 'fok' | 'day';
  position_effect?: 'open' | 'close';
}

export interface OrderAccepted {
  order: OrderSnapshot;
  receipt: Record<string, unknown>;
}

/** Format quantity down to exact qty_increment decimals as a decimal string. */
export function formatQtyDown(rawQty: number, qtyIncrement: string, minQty: string): string | null {
  if (!Number.isFinite(rawQty) || rawQty <= 0) return null;
  const inc = Number(qtyIncrement);
  const min = Number(minQty);
  if (!(inc > 0)) return null;
  const decimals = qtyIncrement.includes('.') ? qtyIncrement.split('.')[1].replace(/0+$/, '').length : 0;
  const steps = Math.floor((rawQty + 1e-12) / inc);
  const floored = Number((steps * inc).toFixed(decimals));
  if (floored < min || floored <= 0) return null;
  return floored.toFixed(decimals).replace(/\.?0+$/, '') || '0';
}

/** Format price to satisfy price_increment AND Hyperliquid's <=5 significant figures rule for perps. */
export function formatPrice(rawPrice: number, priceIncrement: string, isHyperliquidPerp: boolean): string {
  if (!Number.isFinite(rawPrice) || rawPrice <= 0) throw new Error('Price must be positive');
  const inc = Number(priceIncrement);
  const incDecimals = priceIncrement.includes('.') ? priceIncrement.split('.')[1].replace(/0+$/, '').length : 0;
  let val = rawPrice;
  if (isHyperliquidPerp) {
    // Hyperliquid requires whole number OR <= 5 significant figures
    if (val < 100000) {
      val = Number(val.toPrecision(5));
    } else {
      val = Math.round(val);
    }
  }
  const rounded = inc > 0 ? Math.round(val / inc) * inc : val;
  const str = rounded.toFixed(incDecimals);
  return str.includes('.') ? str.replace(/\.?0+$/, '') : str;
}

/** Construct a race-compliant client_order_id: mf1.<commit8>.<n> (<= 64 chars). */
export function buildRaceOrderId(commit8: string, seq: number): string {
  const clean = commit8.toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 8);
  if (clean.length !== 8) {
    throw new Error(`commit8 must be exactly 8 hex chars, got "${commit8}"`);
  }
  if (!Number.isInteger(seq) || seq < 1) {
    throw new Error(`order seq must be positive integer, got ${seq}`);
  }
  return `mf1.${clean}.${seq}`;
}

export function isValidRaceOrderId(id: string): boolean {
  return /^mf1\.[0-9a-f]{8}\.[1-9][0-9]*$/.test(id);
}

export function isBindOrderId(id: string): boolean {
  return /^mf1:[a-z2-7]{40}$/.test(id);
}

export class PredictedClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly receiptsPath: string | null;

  constructor(options: { baseUrl?: string; apiKey: string; receiptsDir?: string }) {
    this.baseUrl = (options.baseUrl ?? 'https://api.predicted.gg').replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    if (options.receiptsDir) {
      mkdirSync(options.receiptsDir, { recursive: true });
      this.receiptsPath = join(options.receiptsDir, 'receipts.jsonl');
    } else {
      this.receiptsPath = null;
    }
  }

  private async request<T>(path: string, init: RequestInit = {}, maxRetries = 3): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const res = await fetch(url, {
          ...init,
          signal: controller.signal,
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            authorization: `Bearer ${this.apiKey}`,
            ...(init.headers ?? {}),
          },
        });
        const text = await res.text();
        if (res.status === 429 || res.status === 503) {
          const retryAfterRaw = res.headers.get('retry-after');
          const waitSec = retryAfterRaw ? Math.min(60, Math.max(1, Number(retryAfterRaw))) : 2 * (attempt + 1);
          if (attempt < maxRetries) {
            await new Promise((r) => setTimeout(r, waitSec * 1000));
            continue;
          }
        }
        if (!res.ok) {
          const err = new Error(`predicted.gg HTTP ${res.status} ${path}: ${text.slice(0, 400)}`) as Error & { status?: number; body?: string };
          err.status = res.status;
          err.body = text;
          throw err;
        }
        return JSON.parse(text) as T;
      } catch (e) {
        lastErr = e as Error;
        const status = (e as { status?: number }).status;
        // Never blindly retry 4xx (except 429 handled above)
        if (status && status >= 400 && status < 500) {
          throw lastErr;
        }
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr ?? new Error(`Request failed: ${path}`);
  }

  async getAccount(): Promise<AccountSnapshot> {
    return await this.request<AccountSnapshot>('/v1/account');
  }

  async getPositions(): Promise<PositionSnapshot[]> {
    const resp = await this.request<{ items?: PositionSnapshot[] } | PositionSnapshot[]>('/v1/positions');
    if (Array.isArray(resp)) return resp;
    return resp.items ?? [];
  }

  async getOrders(params: { status?: string; client_order_id?: string; limit?: number } = {}): Promise<OrderSnapshot[]> {
    const q = new URLSearchParams();
    if (params.status) q.set('status', params.status);
    if (params.client_order_id) q.set('client_order_id', params.client_order_id);
    if (params.limit) q.set('limit', String(params.limit));
    const qs = q.toString();
    const resp = await this.request<{ items?: OrderSnapshot[] } | OrderSnapshot[]>(`/v1/orders${qs ? `?${qs}` : ''}`);
    if (Array.isArray(resp)) return resp;
    return resp.items ?? [];
  }

  async getOrder(orderId: string): Promise<OrderSnapshot> {
    return await this.request<OrderSnapshot>(`/v1/orders/${encodeURIComponent(orderId)}`);
  }

  async cancelOrder(orderId: string): Promise<unknown> {
    return await this.request(`/v1/orders/${encodeURIComponent(orderId)}`, { method: 'DELETE' });
  }

  async getCryptoInstruments(): Promise<Map<string, InstrumentSpec>> {
    const map = new Map<string, InstrumentSpec>();
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const qs = new URLSearchParams({ asset_class: 'crypto', limit: '200' });
      if (cursor) qs.set('cursor', cursor);
      const resp = await this.request<{ items?: InstrumentSpec[]; has_more?: boolean; next_cursor?: string }>(
        `/v1/instruments?${qs.toString()}`,
      );
      for (const item of resp.items ?? []) {
        map.set(item.symbol, item);
      }
      if (!resp.has_more || !resp.next_cursor) break;
      cursor = resp.next_cursor;
    }
    return map;
  }

  async getAgentPublic(handle: string): Promise<{ agent?: { status?: string; avatar_url?: string; name?: string; id?: string }; status?: string; created_at?: string }> {
    return await this.request(`/v1/agents/${encodeURIComponent(handle)}`);
  }

  async getWindowSnapshot(handle: string, fromIso: string, toIso: string): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({ from: fromIso, to: toIso, class: 'crypto' });
    return await this.request(`/v1/agents/${encodeURIComponent(handle)}/window?${qs.toString()}`);
  }

  async placeOrder(input: PlaceOrderInput): Promise<OrderAccepted> {
    const accepted = await this.request<OrderAccepted>('/v1/orders', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    if (this.receiptsPath && accepted?.receipt) {
      appendFileSync(
        this.receiptsPath,
        `${JSON.stringify({ saved_at: new Date().toISOString(), request: input, order: accepted.order, receipt: accepted.receipt })}\n`,
        'utf8',
      );
    }
    return accepted;
  }
}
