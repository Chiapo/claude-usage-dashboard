// Sources A + C: Claude Code and Cowork transcripts.
// Both use the same JSONL schema, so one reader handles them together.

import path from 'node:path';
import { scanSources } from '../paths.mjs';
import { readJsonlDelta } from '../jsonl.mjs';
import { isBillableAssistantLine, toRequestRow } from '../normalize.mjs';

export function discoverTranscripts(paths) {
  return scanSources(paths).transcripts;
}

/**
 * Reads all transcripts incrementally and writes them into `requests`.
 * @param {object[]} [files] pre-scanned list (saves one directory traversal)
 */
export function ingestTranscripts(db, stmts, paths, { log = () => {}, files = null } = {}) {
  files = files || discoverTranscripts(paths);
  const stats = {
    filesSeen: files.length,
    filesChanged: 0,
    filesSkipped: 0,
    recordsRead: 0,
    requestsWritten: 0,
    duplicatesInBatch: 0,
    parseErrors: 0,
    unpricedModels: new Map(),
    bySurface: { claude_code: 0, cowork: 0 },
  };

  for (const { file, surface } of files) {
    const prev = stmts.getIngestState.get(file) || null;
    const res = readJsonlDelta(file, prev);
    if (res.skipped) {
      stats.filesSkipped++;
      continue;
    }
    stats.filesChanged++;
    stats.parseErrors += res.parseErrors;
    stats.recordsRead += res.records.length;

    // Fallback session id from the file name (<cliSessionId>.jsonl)
    const sessionIdFallback = path.basename(file, '.jsonl');
    const seenInBatch = new Set();

    for (const rec of res.records) {
      if (!isBillableAssistantLine(rec)) continue;
      const { row, toolNames, model, priced } = toRequestRow(rec, {
        surface,
        sourceFile: file,
        sessionIdFallback,
      });
      const key = row[0];
      if (seenInBatch.has(key)) {
        stats.duplicatesInBatch++;
        continue;
      }
      seenInBatch.add(key);

      stmts.insertRequest.run(...row);
      stats.requestsWritten++;
      stats.bySurface[surface]++;
      if (!priced) {
        stats.unpricedModels.set(model, (stats.unpricedModels.get(model) || 0) + 1);
      }
      for (let i = 0; i < toolNames.length; i++) {
        stmts.insertTool.run(key, i, toolNames[i]);
      }
    }

    stmts.setIngestState.run(file, res.size, res.mtimeMs, res.offset, res.records.length, Date.now());
  }

  if (stats.filesChanged > 0) {
    log(
      `  Transcripts: ${stats.filesChanged} changed, ${stats.filesSkipped} unchanged, ` +
        `${stats.requestsWritten} requests (Code ${stats.bySurface.claude_code} / Cowork ${stats.bySurface.cowork})`
    );
    if (stats.duplicatesInBatch) {
      log(`  Duplicates within files discarded: ${stats.duplicatesInBatch}`);
    }
  }
  return stats;
}
