// Wandelt rohe Transkript-Zeilen in Faktentabellen-Zeilen um.

import { tokensOf, costOf } from './pricing.mjs';

/** Synthetische Modelle sind lokale Fehlermeldungen - keine echten Kosten. */
export const SYNTHETIC_MODEL = '<synthetic>';

export function isBillableAssistantLine(rec) {
  return (
    rec &&
    rec.type === 'assistant' &&
    rec.message &&
    rec.message.usage &&
    rec.message.model &&
    rec.message.model !== SYNTHETIC_MODEL
  );
}

/**
 * Der Dedup-Key. Transkripte haengen dieselbe Assistant-Message mehrfach an
 * (gemessen: 2855 Zeilen -> 1484 eindeutige). requestId+messageId ist global
 * eindeutig; messageId allein reicht nicht, requestId allein auch nicht.
 */
export function dedupKey(rec) {
  const rid = rec.requestId || '-';
  const mid = rec.message?.id || '-';
  return `${rid}|${mid}`;
}

function toEpochMs(ts) {
  if (!ts) return 0;
  const n = Date.parse(ts);
  return Number.isFinite(n) ? n : 0;
}

/** Projektname aus einem cwd ableiten (letzte zwei Pfadsegmente). */
export function projectOf(cwd) {
  if (!cwd) return null;
  const parts = String(cwd).split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return null;
  return parts.slice(-2).join('/');
}

/**
 * @param {object} rec  rohe Transkript-Zeile
 * @param {{surface:string, sourceFile:string, sessionIdFallback?:string}} ctx
 */
export function toRequestRow(rec, ctx) {
  const usage = rec.message.usage;
  const tokens = tokensOf(usage);
  const model = rec.message.model;
  const { usd, priced } = costOf(model, tokens);

  const toolNames = [];
  for (const c of rec.message.content || []) {
    if (c && c.type === 'tool_use' && c.name) toolNames.push(c.name);
  }

  return {
    row: [
      dedupKey(rec),
      rec.requestId || null,
      rec.message.id || null,
      ctx.surface,
      rec.sessionId || ctx.sessionIdFallback || null,
      toEpochMs(rec.timestamp),
      model,
      rec.effort || null,
      rec.isSidechain ? 1 : 0,
      rec.cwd || null,
      rec.gitBranch || null,
      rec.version || null,
      tokens.input,
      tokens.output,
      tokens.cacheRead,
      tokens.cacheWrite1h,
      tokens.cacheWrite5m,
      tokens.webSearch,
      tokens.webFetch,
      usd,
      priced ? 1 : 0,
      usage.service_tier || null,
      usage.speed || null,
      ctx.sourceFile,
    ],
    toolNames,
    model,
    priced,
  };
}
