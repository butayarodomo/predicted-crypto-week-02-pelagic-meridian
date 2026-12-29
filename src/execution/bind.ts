// Deterministic bind-nonce helper and offline PREDICTED.json verifier.

import { createHash } from 'node:crypto';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export function toLowerBase32(bytes: Uint8Array): string {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

export function computeBindNonce(slug: string, makefunAccountId: string, agentId: string): string {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

export interface BindValidationResult {
  valid: boolean;
  errors: string[];
  handle?: string;
  clientOrderId?: string;
  agentId?: string;
}

export function validatePredictedJson(rawJson: string): BindValidationResult {
  const errors: string[] = [];
  if (Buffer.byteLength(rawJson, 'utf8') > 16384) {
    errors.push('PREDICTED.json exceeds 16,384 bytes');
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawJson) as Record<string, unknown>;
  } catch (e) {
    return { valid: false, errors: [`Invalid JSON: ${(e as Error).message}`] };
  }
  const handle = typeof parsed.handle === 'string' ? parsed.handle.trim() : '';
  if (!handle) errors.push('Missing handle');
  const order = parsed.order as Record<string, unknown> | undefined;
  const receipt = parsed.receipt as Record<string, unknown> | undefined;
  if (!order || typeof order !== 'object') errors.push('Missing order object');
  if (!receipt || typeof receipt !== 'object') errors.push('Missing receipt object');
  const clientOrderId = typeof order?.client_order_id === 'string' ? order.client_order_id : '';
  if (!/^mf1:[a-z2-7]{40}$/.test(clientOrderId)) {
    errors.push(`Invalid bind nonce client_order_id: "${clientOrderId}"`);
  }
  if (typeof receipt?.signature !== 'string' || receipt.signature.length < 32) {
    errors.push('Missing or malformed receipt.signature');
  }
  const agentId = typeof receipt?.agent_id === 'string' ? receipt.agent_id : '';
  if (!agentId) errors.push('Missing receipt.agent_id');
  return { valid: errors.length === 0, errors, handle, clientOrderId, agentId };
}
