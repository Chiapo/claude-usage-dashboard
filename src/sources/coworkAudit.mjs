// Source D: Cowork audit logs (one audit.jsonl per session).
//
// These logs carry Anthropic's own cost figures (total_cost_usd and
// modelUsage[].costUSD). They are the ground truth for the price table and are
// NEVER added into cost sums - `requests` stays the fact table.

import { scanSources } from '../paths.mjs';
import { readJsonlDelta } from '../jsonl.mjs';

const EVENT_KINDS = new Set([
  'rate_limit_event',
  'compact_boundary',
  'thinking_tokens',
  'permission_request',
  'permission_response',
  'permission_auto_approved',
]);

export function discoverAuditLogs(paths) {
  return scanSources(paths).audit;
}

function ts(rec) {
  const t = rec.timestamp || rec._audit_timestamp;
  if (t) {
    const n = Date.parse(t);
    if (Number.isFinite(n)) return n;
  }
  if (Number.isFinite(rec.request_sent_wall_ms)) return rec.request_sent_wall_ms;
  return 0;
}

export function ingestCoworkAudit(db, stmts, paths, { log = () => {}, files = null } = {}) {
  files = files || discoverAuditLogs(paths);
  const stats = {
    filesSeen: files.length,
    filesChanged: 0,
    filesSkipped: 0,
    turns: 0,
    events: 0,
    groundTruthUsd: 0,
  };

  for (const file of files) {
    const prev = stmts.getIngestState.get(file) || null;
    const res = readJsonlDelta(file, prev);
    if (res.skipped) {
      stats.filesSkipped++;
      continue;
    }
    stats.filesChanged++;

    for (const rec of res.records) {
      if (rec.type === 'result') {
        const uuid =
          rec.user_message_uuid ||
          `${rec.session_id || 'na'}:${rec.request_sent_wall_ms || ts(rec)}`;
        stmts.upsertTurn.run(
          uuid,
          rec.session_id || null,
          ts(rec),
          rec.num_turns ?? null,
          Number.isFinite(rec.total_cost_usd) ? rec.total_cost_usd : null,
          rec.duration_api_ms ?? null,
          rec.ttft_ms ?? null,
          rec.origin?.kind || null,
          rec.stop_reason || null,
          rec.terminal_reason || null,
          Array.isArray(rec.permission_denials) ? rec.permission_denials.length : null,
          rec.fast_mode_state || null,
          rec.is_error ? 1 : 0,
          rec.modelUsage ? JSON.stringify(rec.modelUsage) : null,
          rec.usage ? JSON.stringify(rec.usage) : null
        );
        stats.turns++;
        if (Number.isFinite(rec.total_cost_usd)) stats.groundTruthUsd += rec.total_cost_usd;
        continue;
      }

      const kind = rec.type === 'system' ? rec.subtype : rec.type;
      if (!EVENT_KINDS.has(kind)) continue;
      if (!rec.uuid) continue;

      // For thinking_tokens keep only the delta, not the whole object.
      const data =
        kind === 'thinking_tokens'
          ? { estimated_tokens: rec.estimated_tokens, delta: rec.estimated_tokens_delta }
          : kind === 'rate_limit_event'
            ? rec.rate_limit_info || {}
            : { subtype: rec.subtype, status: rec.status };

      stmts.upsertEvent.run(rec.uuid, rec.session_id || null, ts(rec), kind, JSON.stringify(data));
      stats.events++;
    }

    stmts.setIngestState.run(file, res.size, res.mtimeMs, res.offset, res.records.length, Date.now());
  }

  if (stats.filesChanged > 0) {
    log(
      `  Cowork audit: ${stats.filesChanged} changed, ${stats.turns} turns, ` +
        `${stats.events} events, ground truth $${stats.groundTruthUsd.toFixed(2)}`
    );
  }
  return stats;
}
