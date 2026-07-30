// Orchestriert alle Quellen. Reihenfolge zaehlt: erst Fakten (Transkripte),
// dann Anreicherung (Session-Meta, Audit), dann Quota + Residual-Ableitung.

import { resolvePaths, scanSources } from './paths.mjs';
import { openDb, makeStatements, transact, DEFAULT_DB } from './store.mjs';
import { ingestTranscripts } from './sources/transcripts.mjs';
import { ingestCoworkAudit } from './sources/coworkAudit.mjs';
import { ingestSessionMeta } from './sources/sessionmeta.mjs';
import { ingestPlanUsage, rebuildQuotaIntervals } from './sources/planUsage.mjs';

/**
 * @param {object} opts
 * @param {object} [opts.db] bestehende Verbindung wiederverwenden (Live-Server) -
 *   spart das Oeffnen und die Schema-Pruefung bei jedem Zyklus.
 */
export function runIngest({ dbFile = DEFAULT_DB, log = console.log, db: existingDb = null } = {}) {
  const paths = resolvePaths();

  if (!paths.appRoots.length) {
    log('  Warnung: kein Claude-Desktop-Datenverzeichnis gefunden - Cowork und Quota fehlen.');
  }
  if (!paths.codeTranscriptRoots.length) {
    log('  Warnung: ~/.claude/projects nicht gefunden - keine Claude-Code-Daten.');
  }

  const db = existingDb || openDb(dbFile);
  const stmts = makeStatements(db);

  // Ein Verzeichnisdurchlauf fuer alle Quellen statt einer pro Quelle.
  const scan = scanSources(paths);

  const out = { scanned: scan.transcripts.length + scan.audit.length + scan.sessionMeta.length };
  transact(db, () => {
    out.transcripts = ingestTranscripts(db, stmts, paths, { log, files: scan.transcripts });
    out.sessions = ingestSessionMeta(db, stmts, paths, { log, files: scan.sessionMeta });
    out.audit = ingestCoworkAudit(db, stmts, paths, { log, files: scan.audit });
    out.quota = ingestPlanUsage(db, stmts, paths, { log });
    stmts.setMeta.run('last_ingest_at', String(Date.now()));
  });

  // Residual-Attribution braucht die fertig geschriebenen requests + events.
  // Wird uebersprungen, wenn sich weder Samples noch Requests geaendert haben.
  out.intervals = rebuildQuotaIntervals(db, { log });

  if (!existingDb) db.close();
  return { paths, ...out };
}
