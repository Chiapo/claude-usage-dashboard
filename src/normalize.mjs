// Turns raw transcript lines into fact-table rows.

import { tokensOf, costOf } from './pricing.mjs';

/** Synthetic models are local error messages - no real cost. */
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
 * The dedup key. Transcripts append the same assistant message more than once
 * (measured: 2855 lines -> 1484 unique). requestId+messageId is globally
 * unique; messageId alone is not enough, and neither is requestId alone.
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

/** Derive a project name from a cwd (last two path segments). */
export function projectOf(cwd) {
  if (!cwd) return null;
  const parts = String(cwd).split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return null;
  return parts.slice(-2).join('/');
}

/**
 * @param {object} rec  raw transcript line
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
