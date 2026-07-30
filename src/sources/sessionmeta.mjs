// Quellen B + E: Session-Metadaten der Desktop-App.
//
// Der Join-Key ist `cliSessionId` - er entspricht dem Dateinamen der
// Transkripte und der `sessionId` in den Assistant-Zeilen. Damit bekommen
// Sessions lesbare Titel statt UUID-Pfaden.

import fs from 'node:fs';
import path from 'node:path';
import { scanSources } from '../paths.mjs';
import { projectOf } from '../normalize.mjs';

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function ingestSessionMeta(db, stmts, paths, { log = () => {}, files = null } = {}) {
  const stats = { claude_code: 0, cowork: 0, skipped: 0, titled: 0, unchanged: 0 };

  const entries = files || scanSources(paths).sessionMeta;

  {
    for (const { file, surface } of entries) {
      // Unveraenderte Meta-Dateien nicht neu parsen - im Leerlauf sind das
      // sonst bei jedem Durchlauf ~60 JSON-Dateien ohne jeden Nutzen.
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

      const j = readJson(file);
      if (!j || !j.cliSessionId) {
        stats.skipped++;
        continue;
      }

      // Cowork-Sessions arbeiten in einem internen outputs/-Ordner ohne
      // fachliche Bedeutung. Nur die vom Nutzer gewaehlten Ordner sind ein
      // echtes "Projekt" - fehlt das, bleibt project NULL, damit die
      // Auswertung auf den Session-Titel zurueckfaellt.
      const userFolders = Array.isArray(j.userSelectedFolders) ? j.userSelectedFolders : [];
      const effectiveCwd = surface === 'cowork' ? userFolders[0] || null : j.cwd;

      const origin = j.scheduledTaskId ? 'scheduled' : 'human';

      stmts.upsertSession.run(
        j.cliSessionId,
        surface,
        j.sessionId || path.basename(file, '.json'),
        j.title || null,
        j.titleSource || null,
        projectOf(effectiveCwd),
        effectiveCwd || j.cwd || null,
        j.model || null,
        j.effort || null,
        j.scheduledTaskId || null,
        j.sessionType || null,
        j.spaceId || null,
        origin,
        j.processName || null,
        Number.isFinite(j.createdAt) ? j.createdAt : null,
        Number.isFinite(j.lastActivityAt) ? j.lastActivityAt : null,
        Number.isFinite(j.completedTurns) ? j.completedTurns : null
      );
      stmts.setIngestState.run(file, st.size, Math.floor(st.mtimeMs), 0, 1, Date.now());
      stats[surface]++;
      if (j.title) stats.titled++;
    }
  }

  const touched = stats.claude_code + stats.cowork;
  if (touched > 0) {
    log(
      `  Session-Meta: ${stats.claude_code} Code + ${stats.cowork} Cowork aktualisiert ` +
        `(${stats.titled} mit Titel, ${stats.unchanged} unveraendert)`
    );
  }
  return stats;
}
