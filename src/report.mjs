// Aggregations for CLI and dashboard. One source of truth for both, so the
// numbers cannot drift apart.

// Qualified because otel_requests has token columns with the same names as
// requests. Every query using this must alias the fact table as `r`.
const TOK_SUM =
  'r.tok_input + r.tok_output + r.tok_cache_read + r.tok_cache_write_1h + r.tok_cache_write_5m';

/** '7d' | '24h' | '30d' | 'all' -> lower bound in epoch ms */
export function sinceToMs(since) {
  if (!since || since === 'all') return 0;
  const m = /^(\d+)([hdwm])$/.exec(String(since).trim());
  if (!m) return 0;
  const n = Number(m[1]);
  const unit = { h: 3600e3, d: 86400e3, w: 604800e3, m: 2592000e3 }[m[2]];
  return Date.now() - n * unit;
}

const DIMENSIONS = {
  surface: { sql: 'r.surface', label: 'Surface' },
  model: { sql: 'r.model', label: 'Model' },
  effort: { sql: "COALESCE(r.effort,'(none)')", label: 'Effort' },
  // Cowork sessions run inside an internal outputs/ folder with no meaningful
  // identity. Without a user-selected folder the session title is the sensible
  // grouping.
  project: {
    sql: `COALESCE(
            s.project,
            CASE WHEN r.surface = 'cowork'
                 THEN 'Cowork · ' || COALESCE(s.title, '(untitled)')
                 END,
            CASE WHEN r.cwd LIKE '%local-agent-mode-sessions%'
                 THEN 'Cowork · (no session metadata)'
                 END,
            s.cwd, r.cwd, '(unknown)')`,
    label: 'Project',
  },
  session: {
    sql: "COALESCE(s.title, r.session_id, '(unknown)')",
    label: 'Session',
  },
  day: { sql: "date(r.ts/1000,'unixepoch','localtime')", label: 'Day' },
  hour: { sql: "strftime('%H',r.ts/1000,'unixepoch','localtime')", label: 'Hour' },
  week: { sql: "strftime('%Y-W%W',r.ts/1000,'unixepoch','localtime')", label: 'Week' },
  branch: { sql: "COALESCE(r.git_branch,'(none)')", label: 'Branch' },
  origin: { sql: "COALESCE(s.origin,'(unknown)')", label: 'Origin' },

  // These dimensions only exist with OTEL data - transcripts carry no skill,
  // agent or MCP attribution. Without the receiver everything falls into the
  // placeholder.
  skill: { sql: "COALESCE(o.skill_name,'(no skill)')", label: 'Skill', needsOtel: true },
  agent: { sql: "COALESCE(o.agent_name,'(main thread)')", label: 'Agent', needsOtel: true },
  mcp: { sql: "COALESCE(o.mcp_server,'(no MCP)')", label: 'MCP server', needsOtel: true },
  mcptool: { sql: "COALESCE(o.mcp_tool,'(no MCP tool)')", label: 'MCP tool', needsOtel: true },
  source: { sql: "COALESCE(o.query_source,'(unknown)')", label: 'Query source', needsOtel: true },
  plugin: { sql: "COALESCE(o.plugin_name,'(no plugin)')", label: 'Plugin', needsOtel: true },
};

export function dimensionNames() {
  return Object.keys(DIMENSIONS);
}

export function dimensionNeedsOtel(dim) {
  return !!DIMENSIONS[dim]?.needsOtel;
}

/** How many requests have a matching OTEL record? */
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

/** Aggregate over one dimension. */
export function byDimension(db, dim, { since = 'all', surface = null, limit = 0 } = {}) {
  const d = DIMENSIONS[dim];
  if (!d) throw new Error(`Unknown dimension: ${dim}`);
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

/** Tool usage (approximation: cost of the message the call appears in). */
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

/** Overall totals. */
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
 * Cache analysis. The expensive item is the 1h cache (2x base price), so the
 * surcharge over a 5m scenario is computed explicitly - that is where the
 * savings potential sits.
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

/** Current quota state + burn rate + residual breakdown. */
export function quotaReport(db, { since = 'all' } = {}) {
  const latest = db.prepare('SELECT * FROM quota_samples ORDER BY ts DESC LIMIT 1').get();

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

  // Burn rate: quota percentage points over the last 60 minutes.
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

/** Time series for charts: cost/tokens per day, split by surface. */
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

/** Hour heatmap: weekday x hour. */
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

/** Quota time series for the dashboard. */
export function quotaSeries(db, { since = 'all' } = {}) {
  const ms = sinceToMs(since);
  return db
    .prepare(
      `SELECT ts, five_hour_pct AS fh, seven_day_pct AS sd
       FROM quota_samples WHERE ts >= ? ORDER BY ts`
    )
    .all(ms);
}

/** Residual time series: quota pp per day by attribution. */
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

/** Top sessions with readable titles. */
export function topSessions(db, { since = 'all', limit = 20 } = {}) {
  const ms = sinceToMs(since);
  return db
    .prepare(
      `SELECT r.session_id,
              COALESCE(s.title,'(untitled)') AS title,
              r.surface,
              COALESCE(s.project, s.cwd, r.cwd) AS project,
              COALESCE(s.origin,'(unknown)') AS origin,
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
