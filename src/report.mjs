// Aggregationen fuer CLI und Dashboard. Eine Quelle der Wahrheit fuer beide,
// damit die Zahlen nicht auseinanderlaufen.

// Qualifiziert, weil otel_requests gleichnamige Spalten hat. Jede Abfrage,
// die das benutzt, muss die Faktentabelle als `r` aliasen.
const TOK_SUM =
  'r.tok_input + r.tok_output + r.tok_cache_read + r.tok_cache_write_1h + r.tok_cache_write_5m';

/** '7d' | '24h' | '30d' | 'all' -> Epoch-ms-Untergrenze */
export function sinceToMs(since) {
  if (!since || since === 'all') return 0;
  const m = /^(\d+)([hdwm])$/.exec(String(since).trim());
  if (!m) return 0;
  const n = Number(m[1]);
  const unit = { h: 3600e3, d: 86400e3, w: 604800e3, m: 2592000e3 }[m[2]];
  return Date.now() - n * unit;
}

const DIMENSIONS = {
  surface: { sql: 'r.surface', label: 'Oberflaeche' },
  model: { sql: 'r.model', label: 'Modell' },
  effort: { sql: "COALESCE(r.effort,'(keiner)')", label: 'Effort' },
  // Cowork-Sessions arbeiten in einem internen outputs/-Ordner ohne fachliche
  // Bedeutung. Wenn kein vom Nutzer gewaehlter Ordner vorliegt, ist der
  // Session-Titel die sinnvolle Gruppierung.
  project: {
    sql: `COALESCE(
            s.project,
            CASE WHEN r.surface = 'cowork'
                 THEN 'Cowork · ' || COALESCE(s.title, '(ohne Titel)')
                 END,
            CASE WHEN r.cwd LIKE '%local-agent-mode-sessions%'
                 THEN 'Cowork · (ohne Session-Meta)'
                 END,
            s.cwd, r.cwd, '(unbekannt)')`,
    label: 'Projekt',
  },
  session: {
    sql: "COALESCE(s.title, r.session_id, '(unbekannt)')",
    label: 'Session',
  },
  day: { sql: "date(r.ts/1000,'unixepoch','localtime')", label: 'Tag' },
  hour: { sql: "strftime('%H',r.ts/1000,'unixepoch','localtime')", label: 'Stunde' },
  week: { sql: "strftime('%Y-W%W',r.ts/1000,'unixepoch','localtime')", label: 'Woche' },
  branch: { sql: "COALESCE(r.git_branch,'(keiner)')", label: 'Branch' },
  origin: { sql: "COALESCE(s.origin,'(unbekannt)')", label: 'Herkunft' },

  // Diese Dimensionen existieren nur mit OTEL-Daten - die Transkripte tragen
  // keine Skill-/Agent-/MCP-Zuordnung. Ohne Receiver bleibt alles im Platzhalter.
  skill: { sql: "COALESCE(o.skill_name,'(kein Skill)')", label: 'Skill', needsOtel: true },
  agent: { sql: "COALESCE(o.agent_name,'(Hauptthread)')", label: 'Agent', needsOtel: true },
  mcp: { sql: "COALESCE(o.mcp_server,'(kein MCP)')", label: 'MCP-Server', needsOtel: true },
  mcptool: { sql: "COALESCE(o.mcp_tool,'(kein MCP-Tool)')", label: 'MCP-Tool', needsOtel: true },
  source: { sql: "COALESCE(o.query_source,'(unbekannt)')", label: 'Ursprung', needsOtel: true },
  plugin: { sql: "COALESCE(o.plugin_name,'(kein Plugin)')", label: 'Plugin', needsOtel: true },
};

export function dimensionNeedsOtel(dim) {
  return !!DIMENSIONS[dim]?.needsOtel;
}

/** Wie viele Requests haben eine OTEL-Entsprechung? */
export function otelCoverage(db, { since = 'all' } = {}) {
  const ms = sinceToMs(since);
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN o.request_id IS NOT NULL THEN 1 ELSE 0 END) AS matched
       FROM requests r
       LEFT JOIN otel_requests o ON o.request_id = r.request_id
       WHERE r.ts >= ?`
    )
    .get(ms);
  const otelTotal = db.prepare('SELECT COUNT(*) AS n FROM otel_requests').get()?.n ?? 0;
  const events = db.prepare('SELECT COUNT(*) AS n FROM otel_events').get()?.n ?? 0;
  return {
    total: row?.total ?? 0,
    matched: row?.matched ?? 0,
    share: row?.total ? (row.matched || 0) / row.total : 0,
    otelRows: otelTotal,
    otelEvents: events,
  };
}

export function dimensionNames() {
  return Object.keys(DIMENSIONS);
}

/** Aggregation ueber eine Dimension. */
export function byDimension(db, dim, { since = 'all', surface = null, limit = 0 } = {}) {
  const d = DIMENSIONS[dim];
  if (!d) throw new Error(`Unbekannte Dimension: ${dim}`);
  const ms = sinceToMs(since);

  const where = ['r.ts >= ?'];
  const args = [ms];
  if (surface) {
    where.push('r.surface = ?');
    args.push(surface);
  }

  const sql = `
    SELECT ${d.sql} AS key,
           COUNT(*)                    AS requests,
           SUM(r.tok_input)            AS tok_in,
           SUM(r.tok_output)           AS tok_out,
           SUM(r.tok_cache_read)       AS tok_cache_read,
           SUM(r.tok_cache_write_1h)   AS tok_w1h,
           SUM(r.tok_cache_write_5m)   AS tok_w5m,
           SUM(${TOK_SUM})             AS tok_total,
           SUM(r.cost_usd)             AS usd,
           SUM(CASE WHEN r.is_sidechain=1 THEN r.cost_usd ELSE 0 END) AS usd_sub,
           MIN(r.ts) AS first_ts, MAX(r.ts) AS last_ts
    FROM requests r
    LEFT JOIN sessions s ON s.session_id = r.session_id
    LEFT JOIN otel_requests o ON o.request_id = r.request_id
    WHERE ${where.join(' AND ')}
    GROUP BY key
    ORDER BY usd DESC
    ${limit ? `LIMIT ${Number(limit)}` : ''}
  `;
  return db.prepare(sql).all(...args);
}

/** Tool-Nutzung (Naeherung: Kosten der Message, in der der Aufruf steht). */
export function byTool(db, { since = 'all', limit = 25 } = {}) {
  const ms = sinceToMs(since);
  return db
    .prepare(
      `SELECT t.tool_name AS key,
              COUNT(*) AS calls,
              COUNT(DISTINCT t.dedup_key) AS requests,
              SUM(r.cost_usd) AS usd,
              SUM(r.tok_input) AS tok_in,
              SUM(r.tok_output) AS tok_out,
              SUM(r.tok_cache_read) AS tok_cache_read,
              SUM(r.tok_cache_write_1h + r.tok_cache_write_5m) AS tok_cache_write,
              SUM(${TOK_SUM}) AS tok_total
       FROM tool_uses t
       JOIN requests r ON r.dedup_key = t.dedup_key
       WHERE r.ts >= ?
       GROUP BY t.tool_name
       ORDER BY calls DESC
       LIMIT ${Number(limit)}`
    )
    .all(ms);
}

/** Gesamtsummen. */
export function summary(db, { since = 'all' } = {}) {
  const ms = sinceToMs(since);
  const row = db
    .prepare(
      `SELECT COUNT(*) AS requests,
              COUNT(DISTINCT r.session_id) AS sessions,
              SUM(r.tok_input) AS tok_in, SUM(r.tok_output) AS tok_out,
              SUM(r.tok_cache_read) AS tok_cache_read,
              SUM(r.tok_cache_write_1h) AS tok_w1h, SUM(r.tok_cache_write_5m) AS tok_w5m,
              SUM(${TOK_SUM}) AS tok_total,
              SUM(r.cost_usd) AS usd,
              SUM(CASE WHEN r.is_sidechain=1 THEN r.cost_usd ELSE 0 END) AS usd_sub,
              SUM(r.web_search) AS web_search, SUM(r.web_fetch) AS web_fetch,
              MIN(r.ts) AS first_ts, MAX(r.ts) AS last_ts
       FROM requests r WHERE r.ts >= ?`
    )
    .get(ms);
  return row;
}

/**
 * Cache-Analyse. Der teure Posten ist der 1h-Cache (2x Basispreis) - hier
 * liegt das groesste Sparpotenzial, deshalb wird der Mehrpreis explizit
 * gegen ein 5m-Szenario gerechnet.
 */
export function cacheReport(db, { since = 'all' } = {}) {
  const ms = sinceToMs(since);
  const rows = db
    .prepare(
      `SELECT model,
              SUM(tok_cache_read) AS cr,
              SUM(tok_cache_write_1h) AS w1h,
              SUM(tok_cache_write_5m) AS w5m,
              SUM(tok_input) AS ti,
              SUM(tok_output) AS to_,
              SUM(cost_usd) AS usd
       FROM requests WHERE ts >= ? GROUP BY model ORDER BY usd DESC`
    )
    .all(ms);

  const compactions = db
    .prepare(`SELECT COUNT(*) AS n FROM events WHERE kind='compact_boundary' AND ts >= ?`)
    .get(ms)?.n ?? 0;

  const thinking = db
    .prepare(
      `SELECT SUM(json_extract(data_json,'$.delta')) AS t
       FROM events WHERE kind='thinking_tokens' AND ts >= ?`
    )
    .get(ms)?.t ?? 0;

  return { rows, compactions, thinkingTokens: thinking || 0 };
}

/** Aktueller Quota-Stand + Burn-Rate + Residual-Aufteilung. */
export function quotaReport(db, { since = 'all' } = {}) {
  const latest = db
    .prepare('SELECT * FROM quota_samples ORDER BY ts DESC LIMIT 1')
    .get();

  const rl = db
    .prepare(
      `SELECT ts, data_json FROM events WHERE kind='rate_limit_event' ORDER BY ts DESC LIMIT 1`
    )
    .get();
  let rateLimit = null;
  if (rl) {
    try {
      rateLimit = { ts: rl.ts, ...JSON.parse(rl.data_json) };
    } catch {
      rateLimit = null;
    }
  }

  // Burn-Rate: Quota-Prozentpunkte pro Stunde in den letzten 60 Minuten.
  const hourAgo = Date.now() - 3600e3;
  const burn = db
    .prepare(
      `SELECT MIN(five_hour_pct) AS lo, MAX(five_hour_pct) AS hi, COUNT(*) AS n
       FROM quota_samples WHERE ts >= ?`
    )
    .get(hourAgo);

  const ms = sinceToMs(since);
  const split = db
    .prepare(
      `SELECT attributed AS key, COUNT(*) AS intervals,
              SUM(COALESCE(delta_pp,0)) AS pp,
              SUM(COALESCE(local_cost,0)) AS usd,
              SUM(COALESCE(local_tokens,0)) AS toks
       FROM quota_intervals WHERE ts_start >= ?
       GROUP BY attributed ORDER BY pp DESC`
    )
    .all(ms);

  const ppPerUsd = Number(
    db.prepare(`SELECT value FROM meta WHERE key='quota_pp_per_usd'`).get()?.value || 0
  );

  const range = db
    .prepare('SELECT MIN(ts) AS first_ts, MAX(ts) AS last_ts, COUNT(*) AS n FROM quota_samples')
    .get();

  return { latest, rateLimit, burn, split, ppPerUsd, range };
}

/** Zeitreihe fuer Charts: Kosten/Tokens je Tag, aufgeteilt nach Surface. */
export function dailySeries(db, { since = 'all' } = {}) {
  const ms = sinceToMs(since);
  return db
    .prepare(
      `SELECT date(r.ts/1000,'unixepoch','localtime') AS day,
              r.surface AS surface,
              SUM(r.cost_usd) AS usd,
              SUM(${TOK_SUM}) AS toks,
              COUNT(*) AS requests
       FROM requests r WHERE r.ts >= ?
       GROUP BY day, surface ORDER BY day`
    )
    .all(ms);
}

/** Stunden-Heatmap: Wochentag x Stunde. */
export function hourHeatmap(db, { since = 'all' } = {}) {
  const ms = sinceToMs(since);
  return db
    .prepare(
      `SELECT CAST(strftime('%w',ts/1000,'unixepoch','localtime') AS INTEGER) AS dow,
              CAST(strftime('%H',ts/1000,'unixepoch','localtime') AS INTEGER) AS hour,
              SUM(cost_usd) AS usd, COUNT(*) AS requests
       FROM requests WHERE ts >= ?
       GROUP BY dow, hour`
    )
    .all(ms);
}

/** Quota-Zeitreihe fuer das Dashboard. */
export function quotaSeries(db, { since = 'all' } = {}) {
  const ms = sinceToMs(since);
  return db
    .prepare(
      `SELECT ts, five_hour_pct AS fh, seven_day_pct AS sd
       FROM quota_samples WHERE ts >= ? ORDER BY ts`
    )
    .all(ms);
}

/** Residual-Zeitreihe: Quota-pp je Tag nach Zuordnung. */
export function residualSeries(db, { since = 'all' } = {}) {
  const ms = sinceToMs(since);
  return db
    .prepare(
      `SELECT date(ts_start/1000,'unixepoch','localtime') AS day,
              attributed,
              SUM(COALESCE(delta_pp,0)) AS pp,
              COUNT(*) AS intervals
       FROM quota_intervals WHERE ts_start >= ?
       GROUP BY day, attributed ORDER BY day`
    )
    .all(ms);
}

/** Top-Sessions mit lesbaren Titeln. */
export function topSessions(db, { since = 'all', limit = 20 } = {}) {
  const ms = sinceToMs(since);
  return db
    .prepare(
      `SELECT r.session_id,
              COALESCE(s.title,'(kein Titel)') AS title,
              r.surface,
              COALESCE(s.project, s.cwd, r.cwd) AS project,
              COALESCE(s.origin,'(unbekannt)') AS origin,
              s.model AS session_model,
              COUNT(*) AS requests,
              SUM(r.cost_usd) AS usd,
              SUM(${TOK_SUM}) AS toks,
              MIN(r.ts) AS first_ts, MAX(r.ts) AS last_ts
       FROM requests r
       LEFT JOIN sessions s ON s.session_id = r.session_id
       WHERE r.ts >= ?
       GROUP BY r.session_id
       ORDER BY usd DESC
       LIMIT ${Number(limit)}`
    )
    .all(ms);
}
