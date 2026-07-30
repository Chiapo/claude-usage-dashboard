// Orchestrates all sources. Order matters: facts first (transcripts), then
// enrichment (session metadata, audit logs), then quota + residual derivation.

import { resolvePaths, scanSources } from './paths.mjs';
import { openDb, makeStatements, transact, DEFAULT_DB } from './store.mjs';
import { ingestTranscripts } from './sources/transcripts.mjs';
import { ingestCoworkAudit } from './sources/coworkAudit.mjs';
import { ingestSessionMeta } from './sources/sessionmeta.mjs';
import { ingestPlanUsage, rebuildQuotaIntervals } from './sources/planUsage.mjs';

/**
 * @param {object} opts
 * @param {object} [opts.db] reuse an existing connection (live server) - saves
 *   opening the database and re-checking the schema on every cycle.
 */
export function runIngest({ dbFile = DEFAULT_DB, log = console.log, db: existingDb = null } = {}) {
  const paths = resolvePaths();

  if (!paths.appRoots.length) {
    log('  Warning: no Claude desktop data directory found - Cowork and quota are missing.');
  }
  if (!paths.codeTranscriptRoots.length) {
    log('  Warning: ~/.claude/projects not found - no Claude Code data.');
  }

  const db = existingDb || openDb(dbFile);
  const stmts = makeStatements(db);

  // One directory traversal for all sources instead of one per source.
  const scan = scanSources(paths);

  const out = { scanned: scan.transcripts.length + scan.audit.length + scan.sessionMeta.length };
  transact(db, () => {
    out.transcripts = ingestTranscripts(db, stmts, paths, { log, files: scan.transcripts });
    out.sessions = ingestSessionMeta(db, stmts, paths, { log, files: scan.sessionMeta });
    out.audit = ingestCoworkAudit(db, stmts, paths, { log, files: scan.audit });
    out.quota = ingestPlanUsage(db, stmts, paths, { log });
    stmts.setMeta.run('last_ingest_at', String(Date.now()));
  });

  // Residual attribution needs the fully written requests + events. Skipped
  // when neither samples nor requests changed.
  out.intervals = rebuildQuotaIntervals(db, { log });

  if (!existingDb) db.close();
  return { paths, ...out };
}
