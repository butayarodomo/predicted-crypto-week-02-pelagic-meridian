// Offline sandbox entrypoint for predicted-crypto-week-02 (program/v1, Node 22+, stdlib only).
// Validates PREDICTED.json offline and copies it from /bot to /output/PREDICTED.json with mode 0644.
// Live trading runs externally via src/engine/bot.ts; this entrypoint never touches the network or secrets.

import { chmodSync, copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validatePredictedJson } from './src/execution/bind.ts';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const srcPath = join(BOT_DIR, 'PREDICTED.json');
const dstPath = join(OUTPUT_DIR, 'PREDICTED.json');

try {
  const raw = readFileSync(srcPath, 'utf8');
  const check = validatePredictedJson(raw);
  if (!check.valid) {
    console.error(`PREDICTED.json validation failed: ${check.errors.join('; ')}`);
    process.exit(1);
  }
  mkdirSync(OUTPUT_DIR, { recursive: true, mode: 0o755 });
  chmodSync(OUTPUT_DIR, 0o755);
  copyFileSync(srcPath, dstPath);
  chmodSync(dstPath, 0o644);
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
