// Resolves all data source roots at runtime.
// On the store variant the data directory sits under a package id that differs
// per installation. It is found by glob and never hard-coded, so the tool keeps
// working on other machines and after app updates.


import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const HOME = os.homedir();

function existing(...candidates) {
  return candidates.filter((p) => p && fs.existsSync(p));
}

/** Directories the Claude desktop app uses as its "Roaming/Claude" folder. */
function desktopAppRoots() {
  const roots = [];
  const localAppData = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

  // 1) Windows store variant: under %LOCALAPPDATA%\Packages\Claude*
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

  // 2) Classic Electron installation
  roots.push(path.join(roaming, 'Claude'));

  // 3) macOS / Linux, in case the tool should run there some day
  roots.push(path.join(HOME, 'Library', 'Application Support', 'Claude'));
  roots.push(path.join(HOME, '.config', 'Claude'));

  return dedupeRoots(existing(...roots));
}

/**
 * On Windows store apps two different paths point at the same files. Without
 * this de-duplication every file would be parsed twice (the result stays
 * correct because the dedup key in the database catches it, but it costs
 * twice the runtime).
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
        /* try the next marker */
      }
    }
    if (fp === null) {
      // No markers -> not comparable, keep it to be safe.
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
 * All source paths. Every field is an array because several installations
 * (e.g. store app + classic app) can exist side by side.
 */
export function resolvePaths() {
  const appRoots = desktopAppRoots();

  const claudeHome = path.join(HOME, '.claude');

  return {
    home: HOME,
    claudeHome,
    // A) Claude Code transcripts
    codeTranscriptRoots: existing(path.join(claudeHome, 'projects')),
    // B) Claude Code session metadata
    codeSessionRoots: appRoots
      .map((r) => path.join(r, 'claude-code-sessions'))
      .filter((p) => fs.existsSync(p)),
    // C+D+E) Cowork ("local agent mode")
    coworkRoots: appRoots
      .map((r) => path.join(r, 'local-agent-mode-sessions'))
      .filter((p) => fs.existsSync(p)),
    // F) plan quota history
    planUsageFiles: appRoots
      .map((r) => path.join(r, 'plan-usage-history.json'))
      .filter((p) => fs.existsSync(p)),
    appRoots,
  };
}

/** Recursive file walk with a depth limit and a directory filter. */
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

/** Directories that are never interesting during a walk (Chromium caches etc.). */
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
 * A single pass over the directories instead of one per source. The Cowork
 * directory holds over a thousand files - traversing it three times was the
 * biggest cost while idle.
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
