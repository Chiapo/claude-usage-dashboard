// Cost calculation. The price table can be calibrated against Anthropic's own
// total_cost_usd figures from the Cowork audit logs (ctm calibrate), so that
// nothing has to be guessed.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRICING_FILE = path.join(HERE, '..', 'pricing.json');

let cache = null;

export function loadPricing({ reload = false } = {}) {
  if (cache && !reload) return cache;
  const raw = JSON.parse(fs.readFileSync(PRICING_FILE, 'utf8'));
  cache = raw;
  return cache;
}

export function savePricing(pricing) {
  fs.writeFileSync(PRICING_FILE, JSON.stringify(pricing, null, 2) + '\n');
  cache = pricing;
}

/**
 * Normalised token bundle from a raw `usage` object.
 * Separates cache writes by lifetime - 1h costs 2x, 5m only 1.25x. Falls back
 * to the aggregate value when the split is missing (older versions).
 */
export function tokensOf(usage = {}) {
  const cc = usage.cache_creation || {};
  const w1h = cc.ephemeral_1h_input_tokens || 0;
  const w5m = cc.ephemeral_5m_input_tokens || 0;
  const ccTotal = usage.cache_creation_input_tokens || 0;
  // With no split available, book the total conservatively as 5m.
  const split = w1h + w5m;
  return {
    input: usage.input_tokens || 0,
    output: usage.output_tokens || 0,
    cacheRead: usage.cache_read_input_tokens || 0,
    cacheWrite1h: split > 0 ? w1h : 0,
    cacheWrite5m: split > 0 ? w5m : ccTotal,
    webSearch: usage.server_tool_use?.web_search_requests || 0,
    webFetch: usage.server_tool_use?.web_fetch_requests || 0,
  };
}

/** Effective price entry for a model (calibrated beats static). */
export function priceFor(model, pricing = loadPricing()) {
  return pricing.calibrated?.[model] || pricing.models?.[model] || null;
}

/**
 * Cost in USD. Returns {usd, priced} - `priced: false` means the model is
 * unknown and counts as 0 rather than being silently guessed.
 */
export function costOf(model, tokens, pricing = loadPricing()) {
  const p = priceFor(model, pricing);
  if (!p) return { usd: 0, priced: false };
  const m = pricing.multipliers;
  const usd =
    (tokens.input * p.input +
      tokens.output * p.output +
      tokens.cacheRead * p.input * m.cacheRead +
      tokens.cacheWrite1h * p.input * m.cacheWrite1h +
      tokens.cacheWrite5m * p.input * m.cacheWrite5m) /
    1e6;
  return { usd, priced: true };
}

/**
 * Least-squares fit of (input, output) per model from ground-truth records.
 * Model: cost = B*X + O*Y  where
 *   X = (input + 0.1*cacheRead + 2*write1h + 1.25*write5m) / 1e6
 *   Y = output / 1e6
 * Solves the 2x2 normal equations.
 */
export function fitModelPrice(samples, multipliers) {
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  let sxc = 0;
  let syc = 0;
  for (const s of samples) {
    const X =
      (s.input +
        multipliers.cacheRead * s.cacheRead +
        multipliers.cacheWrite1h * s.cacheWrite1h +
        multipliers.cacheWrite5m * s.cacheWrite5m) /
      1e6;
    const Y = s.output / 1e6;
    sxx += X * X;
    sxy += X * Y;
    syy += Y * Y;
    sxc += X * s.cost;
    syc += Y * s.cost;
  }
  const det = sxx * syy - sxy * sxy;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-18) return null;
  const input = (sxc * syy - syc * sxy) / det;
  const output = (syc * sxx - sxc * sxy) / det;
  if (!(input > 0) || !(output > 0)) return null;
  return { input, output };
}

/** Snap to clean price steps when the fit lands very close to one. */
export function snapPrice(value) {
  const steps = [0.25, 0.5, 0.8, 1, 1.5, 2, 2.5, 3, 4, 5, 6, 7.5, 10, 12.5, 15, 22.5, 25, 30, 75];
  for (const s of steps) {
    if (Math.abs(value - s) / s < 0.02) return s;
  }
  return Math.round(value * 100) / 100;
}
