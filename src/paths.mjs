// Loest alle Datenquellen-Wurzeln zur Laufzeit auf.
// Bei der Store-Variante steckt das Datenverzeichnis unter einer Paket-ID, die
// sich mit jeder Installation unterscheidet. Sie wird per Glob gesucht und nie
// hart verdrahtet, damit das Tool auf fremden Rechnern und nach App-Updates
// weiter funktioniert.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const HOME = os.homedir();

function existing(...candidates) {
  return candidates.filter((p) => p && fs.existsSync(p));
}

/** Verzeichnisse, die die Claude-Desktop-App als "Roaming/Claude" nutzt. */
function desktopAppRoots() {
  const roots = [];
  const localAppData = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

  // 1) Windows-Store-Variante: %LOCALAPPDATA%\Packages\Claude*\LocalCache\Roaming\Claude
  const packages = path.join(localAppData, 'Packages');
  if (fs.existsSync(packages)) {
    let entries = [];
    try {
      entries = fs.readdirSync(packages, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (!/^Claude[_.-]/i.test(e.name) && !/^AnthropicClaude/i.test(e.name)) continue;
      roots.push(path.join(packages, e.name, 'LocalCache', 'Roaming', 'Claude'));
    }
  }

  // 2) Klassische Electron-Installation
  roots.push(path.join(roaming, 'Claude'));

  // 3) macOS / Linux, falls das Tool mal dort laufen soll
  roots.push(path.join(HOME, 'Library', 'Application Support', 'Claude'));
  roots.push(path.join(HOME, '.config', 'Claude'));

  return dedupeRoots(existing(...roots));
}

/**
 * Bei Windows-Store-Apps ist LocalCache\Roaming\Claude ein Redirect auf
 * %APPDATA%\Claude - beide Pfade zeigen auf dieselben Dateien. Ohne diese
 * Entdopplung wird jede Datei zweimal geparst (Ergebnis bleibt korrekt, weil
 * der Dedup-Key in der DB greift, aber es kostet die doppelte Zeit).
 */
function dedupeRoots(roots) {
  const MARKERS = ['plan-usage-history.json', 'config.json', 'bridge-state.json'];
  const seen = new Map();
  const out = [];

  for (const root of roots) {
    let fp = null;
    for (const marker of MARKERS) {
      const p = path.join(root, marker);
      try {
        const st = fs.statSync(p);
        fp = `${marker}:${st.size}:${Math.floor(st.mtimeMs)}:${Math.floor(st.birthtimeMs)}`;
        break;
      } catch {
        /* naechster Marker */
      }
    }
    if (fp === null) {
      // Keine Marker -> nicht vergleichbar, konservativ behalten.
      out.push(root);
      continue;
    }
    if (seen.has(fp)) continue;
    seen.set(fp, root);
    out.push(root);
  }
  return out;
}

/**
 * Alle Quellpfade. Jedes Feld ist ein Array, weil mehrere Installationen
 * (z.B. Store-App + klassische App) parallel existieren koennen.
 */
export function resolvePaths() {
  const appRoots = desktopAppRoots();

  const claudeHome = path.join(HOME, '.claude');

  return {
    home: HOME,
    claudeHome,
    // A) Claude-Code-Transkripte
    codeTranscriptRoots: existing(path.join(claudeHome, 'projects')),
    // B) Claude-Code-Session-Metadaten
    codeSessionRoots: appRoots
      .map((r) => path.join(r, 'claude-code-sessions'))
      .filter((p) => fs.existsSync(p)),
    // C+D+E) Cowork ("local agent mode")
    coworkRoots: appRoots
      .map((r) => path.join(r, 'local-agent-mode-sessions'))
      .filter((p) => fs.existsSync(p)),
    // F) Plan-Quota-Historie
    planUsageFiles: appRoots
      .map((r) => path.join(r, 'plan-usage-history.json'))
      .filter((p) => fs.existsSync(p)),
    appRoots,
  };
}

/** Rekursiver Datei-Walk mit Tiefenlimit und Verzeichnis-Filter. */
export function walkFiles(root, { maxDepth = 12, match, skipDir } = {}) {
  const out = [];
  if (!root || !fs.existsSync(root)) return out;

  const stack = [[root, 0]];
  while (stack.length) {
    const [dir, depth] = stack.pop();
    if (depth > maxDepth) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (skipDir && skipDir(e.name)) continue;
        stack.push([p, depth + 1]);
      } else if (e.isFile()) {
        if (!match || match(e.name, p)) out.push(p);
      }
    }
  }
  return out;
}

/** Verzeichnisse, die beim Walk nie interessant sind (Chromium-Caches etc.). */
export const SKIP_DIRS = new Set([
  'node_modules',
  'Cache',
  'GPUCache',
  'Code Cache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'blob_storage',
  'IndexedDB',
  'Local Storage',
  'Session Storage',
  'Crashpad',
  'uploads',
  'uploads-tmp',
  '.git',
]);

export const skipDefault = (name) => SKIP_DIRS.has(name);

/**
 * Ein einziger Durchgang durch die Verzeichnisse statt einer pro Quelle.
 * Das Cowork-Verzeichnis enthaelt ueber tausend Dateien - es dreimal zu
 * durchlaufen war der groesste Posten im Leerlauf.
 */
export function scanSources(paths) {
  const out = { transcripts: [], audit: [], sessionMeta: [] };

  const isSessionMeta = (n) => n.startsWith('local_') && n.endsWith('.json');

  const collect = (root, surface, { wantMeta = true, metaDepth = 4 } = {}) => {
    if (!root || !fs.existsSync(root)) return;
    const stack = [[root, 0]];
    while (stack.length) {
      const [dir, depth] = stack.pop();
      if (depth > 12) continue;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (skipDefault(e.name)) continue;
          stack.push([p, depth + 1]);
          continue;
        }
        if (!e.isFile()) continue;
        if (e.name === 'audit.jsonl') out.audit.push(p);
        else if (e.name.endsWith('.jsonl')) out.transcripts.push({ file: p, surface });
        else if (wantMeta && depth <= metaDepth && isSessionMeta(e.name)) {
          out.sessionMeta.push({ file: p, surface });
        }
      }
    }
  };

  for (const root of paths.codeTranscriptRoots) collect(root, 'claude_code', { wantMeta: false });
  for (const root of paths.codeSessionRoots) collect(root, 'claude_code');
  for (const root of paths.coworkRoots) collect(root, 'cowork');

  return out;
}
