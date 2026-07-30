// Das Korrektheits-Gate: rechnet unsere Preistabelle gegen Anthropics eigene
// Kostenangaben aus den Cowork-Audit-Logs. Ohne diesen Abgleich sind alle
// $-Zahlen im Dashboard Behauptungen.

import { loadPricing, savePricing, priceFor, fitModelPrice, snapPrice, costOf } from './pricing.mjs';

/**
 * Extrahiert Ground-Truth-Stichproben aus `turns`.
 * Nur Turns mit genau EINEM Modell, weil der 1h/5m-Cache-Split nur im
 * Aggregat-`usage` steht und sich bei Mehr-Modell-Turns nicht sauber zuordnen laesst.
 */
export function groundTruthSamples(db, { pricing = loadPricing() } = {}) {
  const rows = db
    .prepare(
      `SELECT uuid, session_id, ts, cost_usd_reported, model_usage_json, usage_json
       FROM turns
       WHERE model_usage_json IS NOT NULL AND cost_usd_reported IS NOT NULL`
    )
    .all();

  // Records vor diesem Stichtag stammen von einer CLI-Version mit anderer
  // Preisbasis (siehe pricing.json/_groundTruthNote) und sind nicht belastbar.
  const cutoff = pricing._groundTruthFrom ? Date.parse(pricing._groundTruthFrom) : 0;

  const byModel = new Map();
  let multiModel = 0;
  let preCutoff = 0;

  for (const r of rows) {
    if (cutoff && r.ts && r.ts < cutoff) {
      preCutoff++;
      continue;
    }
    let mu;
    let ag;
    try {
      mu = JSON.parse(r.model_usage_json);
      ag = r.usage_json ? JSON.parse(r.usage_json) : {};
    } catch {
      continue;
    }
    const models = Object.keys(mu);
    if (models.length !== 1) {
      multiModel++;
      continue;
    }
    const m = models[0];
    const u = mu[m];
    if (!Number.isFinite(u.costUSD)) continue;

    const cc = ag.cache_creation || {};
    const t1 = cc.ephemeral_1h_input_tokens || 0;
    const t5 = cc.ephemeral_5m_input_tokens || 0;
    const splitTotal = t1 + t5;
    const modelCC = u.cacheCreationInputTokens || 0;
    // Anteile aus dem Aggregat auf die Modell-Tokens uebertragen.
    const f1h = splitTotal > 0 ? t1 / splitTotal : 0;

    const sample = {
      uuid: r.uuid,
      ts: r.ts,
      cost: u.costUSD,
      input: u.inputTokens || 0,
      output: u.outputTokens || 0,
      cacheRead: u.cacheReadInputTokens || 0,
      cacheWrite1h: Math.round(modelCC * f1h),
      cacheWrite5m: modelCC - Math.round(modelCC * f1h),
      contextWindow: u.contextWindow,
    };
    if (!byModel.has(m)) byModel.set(m, []);
    byModel.get(m).push(sample);
  }

  return { byModel, multiModel, preCutoff, cutoff, totalTurns: rows.length };
}

function computeCost(sample, price, multipliers) {
  return (
    (sample.input * price.input +
      sample.output * price.output +
      sample.cacheRead * price.input * multipliers.cacheRead +
      sample.cacheWrite1h * price.input * multipliers.cacheWrite1h +
      sample.cacheWrite5m * price.input * multipliers.cacheWrite5m) /
    1e6
  );
}

/**
 * Vergleicht berechnet vs. gemeldet je Modell.
 * @returns {{results:Array, pass:boolean}}
 */
export function verifyPricing(db, { tolerance = 0.005, minSamples = 5 } = {}) {
  const pricing = loadPricing({ reload: true });
  const { byModel, multiModel, preCutoff, cutoff, totalTurns } = groundTruthSamples(db, { pricing });
  const results = [];

  for (const [model, samples] of [...byModel.entries()].sort((a, b) => b[1].length - a[1].length)) {
    const price = priceFor(model, pricing);
    if (!price) {
      results.push({
        model,
        n: samples.length,
        status: 'NO_PRICE',
        reportedUsd: samples.reduce((a, s) => a + s.cost, 0),
        computedUsd: 0,
        deltaPct: null,
        gated: samples.length >= minSamples,
      });
      continue;
    }
    let reported = 0;
    let computed = 0;
    let worst = 0;
    for (const s of samples) {
      const c = computeCost(s, price, pricing.multipliers);
      reported += s.cost;
      computed += c;
      const denom = Math.max(s.cost, 1e-9);
      worst = Math.max(worst, Math.abs(c - s.cost) / denom);
    }
    const deltaPct = reported > 0 ? (computed / reported - 1) : 0;
    const gated = samples.length >= minSamples;
    const ok = Math.abs(deltaPct) <= tolerance;
    results.push({
      model,
      n: samples.length,
      status: ok ? 'OK' : 'MISMATCH',
      source: price.source || 'calibrated',
      reportedUsd: reported,
      computedUsd: computed,
      deltaPct,
      worstPct: worst,
      gated,
    });
  }

  const pass = results.every((r) => !r.gated || r.status === 'OK');
  return { results, pass, multiModel, preCutoff, cutoff, totalTurns, tolerance, minSamples };
}

/**
 * Rechnet die Kosten aller gespeicherten Requests mit der aktuellen
 * Preistabelle neu - ohne die Quelldateien erneut zu lesen. Notwendig nach
 * jeder Preisaenderung, weil der Ingest unveraenderte Dateien ueberspringt.
 */
export function recost(db, { log = () => {} } = {}) {
  const pricing = loadPricing({ reload: true });
  const rows = db
    .prepare(
      `SELECT dedup_key, model, tok_input, tok_output, tok_cache_read,
              tok_cache_write_1h, tok_cache_write_5m, cost_usd
       FROM requests`
    )
    .all();
  const upd = db.prepare('UPDATE requests SET cost_usd = ?, priced = ? WHERE dedup_key = ?');

  let changed = 0;
  let before = 0;
  let after = 0;
  const unpriced = new Map();

  db.exec('BEGIN');
  try {
    for (const r of rows) {
      const tokens = {
        input: r.tok_input,
        output: r.tok_output,
        cacheRead: r.tok_cache_read,
        cacheWrite1h: r.tok_cache_write_1h,
        cacheWrite5m: r.tok_cache_write_5m,
      };
      const { usd, priced } = costOf(r.model, tokens, pricing);
      before += r.cost_usd;
      after += usd;
      if (!priced) unpriced.set(r.model, (unpriced.get(r.model) || 0) + 1);
      if (Math.abs(usd - r.cost_usd) > 1e-9) {
        upd.run(usd, priced ? 1 : 0, r.dedup_key);
        changed++;
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  log(
    `  Neu bepreist: ${changed} von ${rows.length} Requests, ` +
      `Summe $${before.toFixed(2)} -> $${after.toFixed(2)}`
  );
  return { changed, total: rows.length, before, after, unpriced };
}

/**
 * Fittet (input, output) fuer Modelle, die noch nicht gegen Ground Truth
 * verifiziert sind, und schreibt das Ergebnis nach pricing.calibrated.
 */
export function calibratePricing(db, { minSamples = 3, force = false } = {}) {
  const pricing = loadPricing({ reload: true });
  const { byModel } = groundTruthSamples(db);
  const changes = [];

  pricing.calibrated = pricing.calibrated || {};

  for (const [model, samples] of byModel.entries()) {
    const known = pricing.models?.[model];
    const isVerified = known?.source === 'ground-truth';
    if (isVerified && !force) continue;
    if (samples.length < minSamples) continue;

    const fit = fitModelPrice(samples, pricing.multipliers);
    if (!fit) continue;

    const snapped = { input: snapPrice(fit.input), output: snapPrice(fit.output) };

    // Nur uebernehmen, wenn der Fit die Stichproben wirklich besser erklaert.
    const err = (price) => {
      let e = 0;
      for (const s of samples) {
        const c = computeCost(s, price, pricing.multipliers);
        e += Math.abs(c - s.cost);
      }
      return e / samples.length;
    };
    const errFit = err(snapped);
    const errOld = known ? err(known) : Infinity;
    if (errFit >= errOld && !force) continue;

    pricing.calibrated[model] = {
      ...snapped,
      source: 'calibrated',
      samples: samples.length,
      rawFit: { input: Math.round(fit.input * 1000) / 1000, output: Math.round(fit.output * 1000) / 1000 },
      meanAbsErrUsd: Math.round(errFit * 1e6) / 1e6,
    };
    changes.push({ model, from: known || null, to: snapped, n: samples.length, errFit, errOld });
  }

  if (changes.length) savePricing(pricing);
  return { changes, pricing };
}
