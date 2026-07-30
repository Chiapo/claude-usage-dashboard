// Quelle F: Plan-Quota-Historie + Residual-Attribution fuer claude.ai-Chat/Design.
//
// Die App pruned plan-usage-history.json (~10 Tage). Deshalb wird hier
// idempotent ins Archiv gemergt - sonst ist die Historie unwiederbringlich weg.
//
// Residual-Idee: `fh`/`sd` messen die Plan-Quota ORG-WEIT ueber alle
// Oberflaechen (Chat, Design, Code, Cowork, Mobile). Was zeitlich nicht auf
// lokale Code-/Cowork-Requests zurueckfuehrbar ist, lief woanders.

import fs from 'node:fs';

/** Sample-Takt der Quelle ist 5 min; darueber gilt ein Fenster als Luecke. */
const SAMPLE_MS = 5 * 60 * 1000;
const GAP_MS = 12 * 60 * 1000;

export function ingestPlanUsage(db, stmts, paths, { log = () => {} } = {}) {
  const stats = { files: 0, samples: 0, orgs: new Set(), unchanged: 0 };

  for (const file of paths.planUsageFiles) {
    // Die Datei ist ~100 kB und enthaelt ueber 1000 Samples. Ohne diese
    // Pruefung wird sie in jedem Leerlauf-Zyklus komplett neu geparst und
    // Zeile fuer Zeile gemergt, obwohl sich nichts geaendert hat.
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
      `  Plan-Quota: ${stats.samples} Samples aus ${stats.files} Datei(en) gemergt, ` +
        `Archiv jetzt ${total} Samples`
    );
  }
  return { ...stats, orgs: [...stats.orgs], archived: total };
}

/**
 * Baut `quota_intervals` neu auf: pro Sample-Paar ein Intervall mit
 * Quota-Delta und Zuordnung.
 *
 * Regeln:
 *  - nur positive Deltas zaehlen (das 5h-Fenster setzt zurueck)
 *  - Sample-Luecken werden als `unknown` markiert, nicht als Null
 *  - kein lokaler Request im Fenster + Delta > 0  ->  `chat_design`
 */
export function rebuildQuotaIntervals(db, { log = () => {}, force = false } = {}) {
  // Primaere Org = die mit den meisten Samples (Mehr-Org-Setups sind selten).
  const orgRow = db
    .prepare('SELECT org, COUNT(*) AS n FROM quota_samples GROUP BY org ORDER BY n DESC LIMIT 1')
    .get();
  if (!orgRow) {
    log('  Quota-Intervalle: keine Samples vorhanden');
    return { intervals: 0, skipped: false };
  }
  const org = orgRow.org;

  // Der Neuaufbau kostet je Intervall eine Aggregatabfrage - bei ueber 1000
  // Intervallen ist das der teuerste Teil des Ingests. Er lohnt nur, wenn
  // wirklich neue Samples oder neue Requests dazugekommen sind.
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
      const prev = samples[i - 1];
      const cur = samples[i];
      const gap = cur.ts - prev.ts;

      if (gap > GAP_MS) {
        // App war zu - in diesem Fenster ist keine Aussage moeglich.
        ins.run(prev.ts, cur.ts, null, 'unknown', null, null, `gap_${Math.round(gap / 60000)}min`);
        counts.unknown++;
        continue;
      }

      const delta = (cur.fh ?? 0) - (prev.fh ?? 0);

      const rows = localAgg.all(prev.ts, cur.ts);
      const toks = rows.reduce((a, r) => a + (r.toks || 0), 0);
      const cost = rows.reduce((a, r) => a + (r.cost || 0), 0);
      const surfaces = rows.filter((r) => (r.toks || 0) > 0).map((r) => r.surface);

      if (delta < 0) {
        // Fenster-Reset: kein Negativverbrauch verbuchen.
        ins.run(prev.ts, cur.ts, 0, 'reset', toks, cost, 'window_reset');
        counts.reset++;
        continue;
      }

      if (delta === 0) {
        ins.run(prev.ts, cur.ts, 0, 'idle', toks, cost, null);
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
      ins.run(prev.ts, cur.ts, delta, attributed, toks, cost, null);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  // Umrechnungsfaktor: Quota-Prozentpunkte pro USD lokaler Kosten.
  // Nur aus Intervallen mit lokaler Aktivitaet gefittet. Ausdruecklich eine
  // Schaetzhilfe - Quota-% ist nicht linear in Tokens.
  const ppPerUsd = costLocal > 0 ? ppLocal / costLocal : null;
  const setMeta = db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  );
  setMeta.run('quota_pp_per_usd', ppPerUsd === null ? '' : String(ppPerUsd));
  setMeta.run('quota_intervals_sig', signature);

  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  log(
    `  Quota-Intervalle: ${total} (lokal ${counts.claude_code + counts.cowork + counts.mixed}, ` +
      `Chat/Design ${counts.chat_design}, idle ${counts.idle}, Reset ${counts.reset}, unbekannt ${counts.unknown})`
  );
  if (ppChat > 0 || ppLocal > 0) {
    log(
      `  Quota-Verbrauch: ${ppLocal.toFixed(0)} pp lokal, ${ppChat.toFixed(0)} pp Chat/Design` +
        (ppPerUsd ? ` (Faktor ${ppPerUsd.toFixed(2)} pp/$)` : '')
    );
  }
  return { intervals: total, counts, ppLocal, ppChat, ppPerUsd, org, skipped: false };
}
