// Persistent atomic state store & rotating structured JSON logger (capped disk footprint).

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BotState } from '../types.ts';

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_ROTATIONS = 3;

export function createInitialState(commit8: string, startingEquity: number, nowIso: string): BotState {
  return {
    version: 1,
    commit8,
    orderSeq: 0,
    startedAtUtc: nowIso,
    peakEquity: startingEquity,
    currentUtcDay: nowIso.slice(0, 10),
    dailyOpenEquity: startingEquity,
    dailyPeakEquity: startingEquity,
    dailyLocked: false,
    dailyLossHalted: false,
    globalKillSwitch: false,
    shockUntilMs: 0,
    cooldowns: {},
    trackedPositions: {},
    totalAcceptedOrders: 0,
    totalTaggedOrders: 0,
    totalFilledOrders: 0,
    lastEquity: startingEquity,
    lastCash: startingEquity,
    lastBuyingPower: startingEquity,
    lastGrossExposure: 0,
    lastCashReason: 'INITIALIZING',
    lastReconcileMs: 0,
    lastRebalanceMs: 0,
    apiErrorsCount: 0,
    windowMetrics: null,
  };
}

export class StateStore {
  private readonly dir: string;
  private readonly statePath: string;
  private readonly logPath: string;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.statePath = join(dir, 'state.json');
    this.logPath = join(dir, 'events.jsonl');
  }

  load(commit8: string, fallbackEquity: number): BotState {
    if (!existsSync(this.statePath)) {
      return createInitialState(commit8, fallbackEquity, new Date().toISOString());
    }
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as BotState;
      // Preserve sequence & peak tracking across restarts; update commit8 if upgraded
      if (parsed.commit8 !== commit8 && /^[0-9a-f]{8}$/.test(commit8)) {
        parsed.commit8 = commit8;
      }
      parsed.cooldowns ??= {};
      parsed.trackedPositions ??= {};
      return parsed;
    } catch {
      return createInitialState(commit8, fallbackEquity, new Date().toISOString());
    }
  }

  save(state: BotState): void {
    const tmp = `${this.statePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    renameSync(tmp, this.statePath);
  }

  private rotateIfNeeded(): void {
    try {
      if (!existsSync(this.logPath)) return;
      const st = statSync(this.logPath);
      if (st.size < MAX_LOG_BYTES) return;
      for (let i = MAX_ROTATIONS - 1; i >= 1; i--) {
        const src = `${this.logPath}.${i}`;
        const dst = `${this.logPath}.${i + 1}`;
        if (existsSync(src)) renameSync(src, dst);
      }
      renameSync(this.logPath, `${this.logPath}.1`);
    } catch {
      // ignore rotation errors
    }
  }

  log(level: 'INFO' | 'WARN' | 'ERROR' | 'TRADE', event: string, data: Record<string, unknown> = {}): void {
    this.rotateIfNeeded();
    const rec = {
      ts: new Date().toISOString(),
      level,
      event,
      ...data,
    };
    const line = JSON.stringify(rec);
    try {
      appendFileSync(this.logPath, `${line}\n`, 'utf8');
    } catch {
      // non-fatal
    }
    console.log(line);
  }
}
