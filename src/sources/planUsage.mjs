// Source F: plan quota history + residual attribution for claude.ai chat/Design.
//
// The app prunes the quota history file (~10 days), so this merges into the
// archive idempotently - otherwise the history is gone for good.
//
// The residual idea: `fh`/`sd` measure plan quota ORG-WIDE across all surfaces
// (chat, Design, Code, Cowork, mobile). Whatever cannot be traced in time to
// local Code or Cowork requests happened somewhere else.

import fs from 'node:fs';

/** The source samples every 5 minutes; beyond that a window counts as a gap. */
const SAMPLE_MS = 5 * 60 * 1000;
const GAP_MS = 12 * 60 * 1000;

export function ingestPlanUsage(db, stmts, paths, { log = () => {} } = {}) {
  const stats = { files: 0, samples: 0, orgs: new Set(), unchanged: 0 };

  for (const file of paths.planUsageFiles) {
    // The file is ~100 kB and holds over a thousand samples. Without this
    // check it gets fully re-parsed and merged row by row on every idle
    // cycle, even though nothing changed.
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    const prev = stmts.getIngestState.get(file);
    if (prev && prev.size === st.size && prev.mtime_ms === Math.floor(st.mtimeMs)) {
      stats.unchanged++;
      continue;
    }

    let j;
    try {
      j = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    stats.files++;
    for (const s of j.samples || []) {
      if (!Number.isFinite(s.t)) continue;
      const org = s.org || '';
      stats.orgs.add(org);
      stmts.upsertQuota.run(s.t, org, s.u?.fh ?? null, s.u?.sd ?? null);
      stats.samples++;
    }
    stmts.setIngestState.run(file, st.size, Math.floor(st.mtimeMs), 0, stats.samples, Date.now());
  }

  const total = db.prepare('SELECT COUNT(*) AS n FROM quota_samples').get()?.n ?? 0;
  if (stats.samples > 0) {
    log(
      `  Plan quota: ${stats.samples} samples merged from ${stats.files} file(s), ` +
        `archive now holds ${total}`
    );
  }
  return { ...stats, orgs: [...stats.orgs], archived: total };
}

/**
 * Rebuilds `quota_intervals`: one interval per sample pair, with its quota
 * delta and attribution.
 *
 * Rules:
 *  - only positive deltas count (the 5-hour window resets)
 *  - sample gaps are marked `unknown`, not zero
 *  - no local request in the window + delta > 0  ->  `chat_design`
 */
export function rebuildQuotaIntervals(db, { log = () => {}, force = false } = {}) {
  // Primary org = the one with the most samples (multi-org setups are rare).
  const orgRow = db
    .prepare('SELECT org, COUNT(*) AS n FROM quota_samples GROUP BY org ORDER BY n DESC LIMIT 1')
    .get();
  if (!orgRow) {
    log('  Quota intervals: no samples present');
    return { intervals: 0, skipped: false };
  }
  const org = orgRow.org;

  // The rebuild costs one aggregate query per interval - with over a thousand
  // intervals that is the most expensive part of an ingest. It only pays off
  // when samples or requests actually changed.
  const fp = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM quota_samples WHERE org = ?) AS qn,
              (SELECT COALESCE(MAX(ts),0) FROM quota_samples WHERE org = ?) AS qm,
              (SELECT COUNT(*) FROM requests) AS rn,
              (SELECT COALESCE(MAX(ts),0) FROM requests) AS rm`
    )
    .get(org, org);
  const signature = `${fp.qn}:${fp.qm}:${fp.rn}:${fp.rm}`;
  const prev = db.prepare("SELECT value FROM meta WHERE key='quota_intervals_sig'").get()?.value;
  if (!force && prev === signature) {
    return { intervals: null, skipped: true };
  }

  const samples = db
    .prepare('SELECT ts, five_hour_pct AS fh FROM quota_samples WHERE org = ? ORDER BY ts')
    .all(org);

  const localAgg = db.prepare(`
    SELECT surface,
           SUM(tok_input + tok_output + tok_cache_read + tok_cache_write_1h + tok_cache_write_5m) AS toks,
           SUM(cost_usd) AS cost
    FROM requests
    WHERE ts >= ? AND ts < ?
    GROUP BY surface
  `);

  const ins = db.prepare(`
    INSERT INTO quota_intervals (ts_start, ts_end, delta_pp, attributed, local_tokens, local_cost, note)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(ts_start) DO UPDATE SET
      ts_end = excluded.ts_end, delta_pp = excluded.delta_pp,
      attributed = excluded.attributed, local_tokens = excluded.local_tokens,
      local_cost = excluded.local_cost, note = excluded.note
  `);

  db.exec('DELETE FROM quota_intervals');

  const counts = { claude_code: 0, cowork: 0, mixed: 0, chat_design: 0, idle: 0, unknown: 0, reset: 0 };
  let ppLocal = 0;
  let costLocal = 0;
  let ppChat = 0;

  db.exec('BEGIN');
  try {
    for (let i = 1; i < samples.length; i++) {
      const prevSample = samples[i - 1];
      const cur = samples[i];
      const gap = cur.ts - prevSample.ts;

      if (gap > GAP_MS) {
        // The app was closed - nothing can be said about this window.
        ins.run(prevSample.ts, cur.ts, null, 'unknown', null, null, `gap_${Math.round(gap / 60000)}min`);
        counts.unknown++;
        continue;
      }

      const delta = (cur.fh ?? 0) - (prevSample.fh ?? 0);

      const rows = localAgg.all(prevSample.ts, cur.ts);
      const toks = rows.reduce((a, r) => a + (r.toks || 0), 0);
      const cost = rows.reduce((a, r) => a + (r.cost || 0), 0);
      const surfaces = rows.filter((r) => (r.toks || 0) > 0).map((r) => r.surface);

      if (delta < 0) {
        // Window reset: never book negative consumption.
        ins.run(prevSample.ts, cur.ts, 0, 'reset', toks, cost, 'window_reset');
        counts.reset++;
        continue;
      }

      if (delta === 0) {
        ins.run(prevSample.ts, cur.ts, 0, 'idle', toks, cost, null);
        counts.idle++;
        continue;
      }

      let attributed;
      if (surfaces.length === 0) {
        attributed = 'chat_design';
        ppChat += delta;
      } else if (surfaces.length > 1) {
        attributed = 'mixed';
        ppLocal += delta;
        costLocal += cost;
      } else {
        attributed = surfaces[0];
        ppLocal += delta;
        costLocal += cost;
      }
      counts[attributed]++;
      ins.run(prevSample.ts, cur.ts, delta, attributed, toks, cost, null);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  // Conversion factor: quota percentage points per USD of local cost. Fitted
  // only from intervals with local activity. Explicitly an estimation aid -
  // quota % is not linear in tokens.
  const ppPerUsd = costLocal > 0 ? ppLocal / costLocal : null;
  const setMeta = db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  );
  setMeta.run('quota_pp_per_usd', ppPerUsd === null ? '' : String(ppPerUsd));
  setMeta.run('quota_intervals_sig', signature);

  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  log(
    `  Quota intervals: ${total} (local ${counts.claude_code + counts.cowork + counts.mixed}, ` +
      `chat/Design ${counts.chat_design}, idle ${counts.idle}, reset ${counts.reset}, unknown ${counts.unknown})`
  );
  if (ppChat > 0 || ppLocal > 0) {
    log(
      `  Quota consumed: ${ppLocal.toFixed(0)} pp local, ${ppChat.toFixed(0)} pp chat/Design` +
        (ppPerUsd ? ` (factor ${ppPerUsd.toFixed(2)} pp/$)` : '')
    );
  }
  return { intervals: total, counts, ppLocal, ppChat, ppPerUsd, org, skipped: false };
}
