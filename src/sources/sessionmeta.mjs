// Sources B + E: session metadata written by the desktop app.
//
// The join key is `cliSessionId` - it matches the transcript file name and the
// `sessionId` field inside assistant lines. That is what turns UUID paths into
// readable session titles.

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

  for (const { file, surface } of entries) {
    // Don't re-parse unchanged metadata files - while idle that would be
    // ~60 JSON files per cycle for no benefit at all.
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

    // Cowork sessions work inside an internal outputs/ folder with no
    // meaningful identity. Only the folders the user picked count as a real
    // "project" - without one, project stays NULL so reports fall back to the
    // session title.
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

  const touched = stats.claude_code + stats.cowork;
  if (touched > 0) {
    log(
      `  Session metadata: ${stats.claude_code} Code + ${stats.cowork} Cowork updated ` +
        `(${stats.titled} with a title, ${stats.unchanged} unchanged)`
    );
  }
  return stats;
}
