// Kostenberechnung. Die Preistabelle ist gegen Anthropics eigene
// total_cost_usd-Angaben aus den Cowork-Audit-Logs kalibrierbar (ctm calibrate),
// damit nichts geraten wird.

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
 * Normalisiertes Token-Bundle aus einem rohen `usage`-Objekt.
 * Trennt Cache-Writes nach Laufzeit - 1h kostet 2x, 5m nur 1.25x.
 * Faellt auf den Aggregatwert zurueck, wenn der Split fehlt (aeltere Versionen).
 */
export function tokensOf(usage = {}) {
  const cc = usage.cache_creation || {};
  const w1h = cc.ephemeral_1h_input_tokens || 0;
  const w5m = cc.ephemeral_5m_input_tokens || 0;
  const ccTotal = usage.cache_creation_input_tokens || 0;
  // Wenn kein Split vorliegt, den Gesamtwert konservativ als 5m verbuchen.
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

/** Effektiver Preiseintrag fuer ein Modell (kalibriert schlaegt statisch). */
export function priceFor(model, pricing = loadPricing()) {
  return pricing.calibrated?.[model] || pricing.models?.[model] || null;
}

/**
 * Kosten in USD. Gibt {usd, priced} zurueck - `priced: false` heisst, das
 * Modell ist unbekannt und faellt in der Bilanz auf 0, statt still zu raten.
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
 * Least-Squares-Fit von (input, output) je Modell aus Ground-Truth-Records.
 * Modell: cost = B*X + O*Y  mit
 *   X = (input + 0.1*cacheRead + 2*write1h + 1.25*write5m) / 1e6
 *   Y = output / 1e6
 * Loest die 2x2-Normalgleichungen.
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

/** Runde auf saubere Preisstufen, wenn der Fit sehr nah dran liegt. */
export function snapPrice(value) {
  const steps = [0.25, 0.5, 0.8, 1, 1.5, 2, 2.5, 3, 4, 5, 6, 7.5, 10, 12.5, 15, 22.5, 25, 30, 75];
  for (const s of steps) {
    if (Math.abs(value - s) / s < 0.02) return s;
  }
  return Math.round(value * 100) / 100;
}
