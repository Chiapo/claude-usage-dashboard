// SQLite-Persistenz auf Basis von node:sqlite (Node >= 22.5) - keine Dependencies.

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DB = path.join(HERE, '..', 'data', 'ctm.db');

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

-- Faktentabelle: eine Zeile pro API-Request.
-- dedup_key = requestId|messageId. Ohne diese Deduplizierung sind die
-- Output-Tokens ueber 100% zu hoch, weil Transkripte Messages mehrfach anhaengen.
CREATE TABLE IF NOT EXISTS requests (
  dedup_key           TEXT PRIMARY KEY,
  request_id          TEXT,
  message_id          TEXT,
  surface             TEXT NOT NULL,
  session_id          TEXT,
  ts                  INTEGER NOT NULL,
  model               TEXT,
  effort              TEXT,
  is_sidechain        INTEGER NOT NULL DEFAULT 0,
  cwd                 TEXT,
  git_branch          TEXT,
  app_version         TEXT,
  tok_input           INTEGER NOT NULL DEFAULT 0,
  tok_output          INTEGER NOT NULL DEFAULT 0,
  tok_cache_read      INTEGER NOT NULL DEFAULT 0,
  tok_cache_write_1h  INTEGER NOT NULL DEFAULT 0,
  tok_cache_write_5m  INTEGER NOT NULL DEFAULT 0,
  web_search          INTEGER NOT NULL DEFAULT 0,
  web_fetch           INTEGER NOT NULL DEFAULT 0,
  cost_usd            REAL NOT NULL DEFAULT 0,
  priced              INTEGER NOT NULL DEFAULT 0,
  service_tier        TEXT,
  speed               TEXT,
  source_file         TEXT
);
CREATE INDEX IF NOT EXISTS idx_req_ts       ON requests(ts);
CREATE INDEX IF NOT EXISTS idx_req_surface  ON requests(surface);
CREATE INDEX IF NOT EXISTS idx_req_session  ON requests(session_id);
CREATE INDEX IF NOT EXISTS idx_req_model    ON requests(model);

-- Tool-Aufrufe je Request (Naeherung fuer Tool-Attribution ohne OTEL).
CREATE TABLE IF NOT EXISTS tool_uses (
  dedup_key  TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  tool_name  TEXT NOT NULL,
  PRIMARY KEY (dedup_key, seq)
);
CREATE INDEX IF NOT EXISTS idx_tool_name ON tool_uses(tool_name);

-- Session-Metadaten aus den Desktop-Stores (lesbare Titel statt UUIDs).
CREATE TABLE IF NOT EXISTS sessions (
  session_id        TEXT PRIMARY KEY,
  surface           TEXT,
  ui_session_id     TEXT,
  title             TEXT,
  title_source      TEXT,
  project           TEXT,
  cwd               TEXT,
  model             TEXT,
  effort            TEXT,
  scheduled_task_id TEXT,
  session_type      TEXT,
  space_id          TEXT,
  origin            TEXT,
  process_name      TEXT,
  created_at        INTEGER,
  last_activity_at  INTEGER,
  completed_turns   INTEGER
);

-- Turn-Aggregate aus den Cowork-Audit-Logs. Enthaelt Anthropics eigene
-- Kostenrechnung und dient als Ground Truth - wird NIE in Kostensummen addiert.
CREATE TABLE IF NOT EXISTS turns (
  uuid               TEXT PRIMARY KEY,
  session_id         TEXT,
  ts                 INTEGER,
  num_turns          INTEGER,
  cost_usd_reported  REAL,
  duration_api_ms    INTEGER,
  ttft_ms            INTEGER,
  origin_kind        TEXT,
  stop_reason        TEXT,
  terminal_reason    TEXT,
  permission_denials INTEGER,
  fast_mode          TEXT,
  is_error           INTEGER,
  model_usage_json   TEXT,
  usage_json         TEXT
);
CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id);
CREATE INDEX IF NOT EXISTS idx_turns_ts      ON turns(ts);

-- Rate-Limit-Events, Compaction-Grenzen, Thinking-Tokens.
CREATE TABLE IF NOT EXISTS events (
  uuid       TEXT PRIMARY KEY,
  session_id TEXT,
  ts         INTEGER,
  kind       TEXT,
  data_json  TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_kind ON events(kind);
CREATE INDEX IF NOT EXISTS idx_events_ts   ON events(ts);

-- Archiv der Plan-Quota. Die Quelldatei wird von der App gepruned (~10 Tage),
-- daher muss hier gemergt werden, sonst ist die Historie verloren.
CREATE TABLE IF NOT EXISTS quota_samples (
  ts             INTEGER NOT NULL,
  org            TEXT NOT NULL DEFAULT '',
  five_hour_pct  INTEGER,
  seven_day_pct  INTEGER,
  PRIMARY KEY (ts, org)
);

-- Abgeleitete Intervalle fuer die Residual-Attribution (Chat/Design).
CREATE TABLE IF NOT EXISTS quota_intervals (
  ts_start     INTEGER PRIMARY KEY,
  ts_end       INTEGER,
  delta_pp     REAL,
  attributed   TEXT,
  local_tokens INTEGER,
  local_cost   REAL,
  note         TEXT
);

-- Inkrementeller Ingest: Byte-Offset je Datei, damit 294 MB Cowork-Daten
-- nicht bei jedem Lauf komplett neu geparst werden.
CREATE TABLE IF NOT EXISTS ingest_state (
  file       TEXT PRIMARY KEY,
  size       INTEGER,
  mtime_ms   INTEGER,
  offset     INTEGER,
  lines      INTEGER,
  updated_at INTEGER
);

-- OpenTelemetry: das Event claude_code.api_request traegt die Skill-, Agent-
-- und MCP-Zuordnung, die in den Transkripten nicht enthalten ist.
-- Join an requests ueber request_id (Anthropics Request-ID aus dem Header).
CREATE TABLE IF NOT EXISTS otel_requests (
  request_id        TEXT PRIMARY KEY,
  client_request_id TEXT,
  session_id        TEXT,
  ts                INTEGER,
  model             TEXT,
  cost_usd          REAL,
  duration_ms       INTEGER,
  tok_input         INTEGER,
  tok_output        INTEGER,
  tok_cache_read    INTEGER,
  tok_cache_write   INTEGER,
  query_source      TEXT,
  effort            TEXT,
  speed             TEXT,
  agent_name        TEXT,
  skill_name        TEXT,
  plugin_name       TEXT,
  marketplace_name  TEXT,
  mcp_server        TEXT,
  mcp_tool          TEXT,
  attrs_json        TEXT
);
CREATE INDEX IF NOT EXISTS idx_otel_skill   ON otel_requests(skill_name);
CREATE INDEX IF NOT EXISTS idx_otel_mcp     ON otel_requests(mcp_server);
CREATE INDEX IF NOT EXISTS idx_otel_ts      ON otel_requests(ts);

-- Alle uebrigen claude_code.*-Events (Skill-Aktivierung, Compaction,
-- Tool-Entscheidungen, API-Fehler).
CREATE TABLE IF NOT EXISTS otel_events (
  uuid       TEXT PRIMARY KEY,
  ts         INTEGER,
  session_id TEXT,
  name       TEXT,
  attrs_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_otel_ev_name ON otel_events(name);
CREATE INDEX IF NOT EXISTS idx_otel_ev_ts   ON otel_events(ts);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
`;

export function openDb(file = DEFAULT_DB) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  return db;
}

export function makeStatements(db) {
  return {
    insertRequest: db.prepare(`
      INSERT INTO requests (
        dedup_key, request_id, message_id, surface, session_id, ts, model, effort,
        is_sidechain, cwd, git_branch, app_version,
        tok_input, tok_output, tok_cache_read, tok_cache_write_1h, tok_cache_write_5m,
        web_search, web_fetch, cost_usd, priced, service_tier, speed, source_file
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(dedup_key) DO UPDATE SET
        cost_usd = excluded.cost_usd,
        priced   = excluded.priced,
        model    = excluded.model
    `),
    insertTool: db.prepare(`
      INSERT INTO tool_uses (dedup_key, seq, tool_name) VALUES (?,?,?)
      ON CONFLICT(dedup_key, seq) DO NOTHING
    `),
    upsertSession: db.prepare(`
      INSERT INTO sessions (
        session_id, surface, ui_session_id, title, title_source, project, cwd,
        model, effort, scheduled_task_id, session_type, space_id, origin,
        process_name, created_at, last_activity_at, completed_turns
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET
        surface           = COALESCE(excluded.surface, sessions.surface),
        ui_session_id     = COALESCE(excluded.ui_session_id, sessions.ui_session_id),
        title             = COALESCE(excluded.title, sessions.title),
        title_source      = COALESCE(excluded.title_source, sessions.title_source),
        -- project ist bewusst autoritativ (kein COALESCE): die Meta-Datei ist
        -- die einzige Quelle, und NULL bedeutet hier "kein echtes Projekt".
        project           = excluded.project,
        cwd               = COALESCE(excluded.cwd, sessions.cwd),
        model             = COALESCE(excluded.model, sessions.model),
        effort            = COALESCE(excluded.effort, sessions.effort),
        scheduled_task_id = COALESCE(excluded.scheduled_task_id, sessions.scheduled_task_id),
        session_type      = COALESCE(excluded.session_type, sessions.session_type),
        space_id          = COALESCE(excluded.space_id, sessions.space_id),
        origin            = COALESCE(excluded.origin, sessions.origin),
        process_name      = COALESCE(excluded.process_name, sessions.process_name),
        created_at        = COALESCE(excluded.created_at, sessions.created_at),
        last_activity_at  = MAX(COALESCE(excluded.last_activity_at,0), COALESCE(sessions.last_activity_at,0)),
        completed_turns   = COALESCE(excluded.completed_turns, sessions.completed_turns)
    `),
    upsertTurn: db.prepare(`
      INSERT INTO turns (
        uuid, session_id, ts, num_turns, cost_usd_reported, duration_api_ms, ttft_ms,
        origin_kind, stop_reason, terminal_reason, permission_denials, fast_mode,
        is_error, model_usage_json, usage_json
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(uuid) DO NOTHING
    `),
    upsertEvent: db.prepare(`
      INSERT INTO events (uuid, session_id, ts, kind, data_json) VALUES (?,?,?,?,?)
      ON CONFLICT(uuid) DO NOTHING
    `),
    upsertQuota: db.prepare(`
      INSERT INTO quota_samples (ts, org, five_hour_pct, seven_day_pct) VALUES (?,?,?,?)
      ON CONFLICT(ts, org) DO UPDATE SET
        five_hour_pct = excluded.five_hour_pct,
        seven_day_pct = excluded.seven_day_pct
    `),
    getIngestState: db.prepare('SELECT * FROM ingest_state WHERE file = ?'),
    setIngestState: db.prepare(`
      INSERT INTO ingest_state (file, size, mtime_ms, offset, lines, updated_at)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(file) DO UPDATE SET
        size = excluded.size, mtime_ms = excluded.mtime_ms,
        offset = excluded.offset, lines = excluded.lines,
        updated_at = excluded.updated_at
    `),
    upsertOtelRequest: db.prepare(`
      INSERT INTO otel_requests (
        request_id, client_request_id, session_id, ts, model, cost_usd, duration_ms,
        tok_input, tok_output, tok_cache_read, tok_cache_write,
        query_source, effort, speed, agent_name, skill_name, plugin_name,
        marketplace_name, mcp_server, mcp_tool, attrs_json
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(request_id) DO UPDATE SET
        skill_name = COALESCE(excluded.skill_name, otel_requests.skill_name),
        agent_name = COALESCE(excluded.agent_name, otel_requests.agent_name),
        mcp_server = COALESCE(excluded.mcp_server, otel_requests.mcp_server),
        mcp_tool   = COALESCE(excluded.mcp_tool, otel_requests.mcp_tool),
        cost_usd   = COALESCE(excluded.cost_usd, otel_requests.cost_usd)
    `),
    upsertOtelEvent: db.prepare(`
      INSERT INTO otel_events (uuid, ts, session_id, name, attrs_json) VALUES (?,?,?,?,?)
      ON CONFLICT(uuid) DO NOTHING
    `),
    setMeta: db.prepare(`
      INSERT INTO meta (key, value) VALUES (?,?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `),
    getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
  };
}

/** Fuehrt fn in einer Transaktion aus. */
export function transact(db, fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw e;
  }
}
