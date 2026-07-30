// Live dashboard: reloads incrementally on a timer and serves a fresh page as
// soon as something changed. The browser polls only a small status response
// and swaps the content - no more manual "ctm dashboard".

import http from 'node:http';
import os from 'node:os';
import { runIngest } from './ingest.mjs';
import { openDb, DEFAULT_DB } from './store.mjs';
import { buildDashboardPage } from './dashboard.mjs';

/**
 * The process runs continuously in the background and must never compete
 * with whatever is actually being worked on.
 */
function lowerPriority(log) {
  try {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
    return true;
  } catch {
    // Not permitted under some privilege settings - no reason to abort.
    return false;
  }
}

/**
 * Cheap fingerprint of the data state. When it changes, the rendered page
 * is stale.
 */
function signature(db) {
  const r = db
    .prepare('SELECT COUNT(*) AS n, COALESCE(MAX(ts),0) AS m, ROUND(COALESCE(SUM(cost_usd),0),6) AS c FROM requests')
    .get();
  const q = db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(ts),0) AS m FROM quota_samples').get();
  const o = db.prepare('SELECT COUNT(*) AS n FROM otel_requests').get();
  return `${r.n}:${r.m}:${r.c}:${q.n}:${q.m}:${o.n}`;
}

export function startDashboardServer({
  port = 8791,
  dbFile = DEFAULT_DB,
  since = 'all',
  intervalMs = 300000,
  ingest = true,
  log = console.log,
  onError = null,
} = {}) {
  const db = openDb(dbFile);
  const lowered = lowerPriority();

  let version = 0;
  let sig = signature(db);
  let html = null;
  let htmlVersion = -1;
  let lastIngest = 0;
  let ingestError = null;
  let lastPoll = Date.now();
  let idleSkips = 0;

  const render = () => {
    if (html !== null && htmlVersion === version) return html;
    html = buildDashboardPage(db, { since, live: true, version, intervalMs });
    htmlVersion = version;
    return html;
  };

  /**
   * If nobody is watching, nothing needs reloading. The next page view
   * catches up - the user never notices, and the process sleeps instead of
   * stat-ing files while idle.
   */
  const nobodyWatching = () => Date.now() - lastPoll > Math.max(3 * intervalMs, 900000);

  const refresh = ({ force = false } = {}) => {
    if (!force && nobodyWatching()) {
      idleSkips++;
      return;
    }
    if (ingest) {
      try {
        // Reuse the existing connection instead of rebuilding it and
        // re-checking the schema on every cycle.
        runIngest({ dbFile, db, log: () => {} });
        lastIngest = Date.now();
        ingestError = null;
      } catch (e) {
        // A failed ingest must not kill the server - the source files are
        // being written to right now, which happens.
        ingestError = e.message;
      }
    }
    const next = signature(db);
    if (next !== sig) {
      sig = next;
      version++;
      html = null;
    }
  };

  refresh({ force: true });
  const timer = setInterval(() => refresh(), intervalMs);
  // The timer must not keep the process alive when nothing else is running.
  if (typeof timer.unref === 'function') timer.unref();

  const server = http.createServer((req, res) => {
    const url = (req.url || '/').split('?')[0];

    if (url === '/api/state') {
      lastPoll = Date.now();
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(
        JSON.stringify({
          version,
          lastIngest,
          intervalMs,
          ingestError,
        })
      );
      return;
    }

    if (url === '/' || url === '/index.html') {
      // Catch up once after a sleep phase, so the first view after waking
      // up is not stale.
      if (nobodyWatching()) refresh({ force: true });
      lastPoll = Date.now();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(render());
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });

  server.on('error', (e) => {
    clearInterval(timer);
    if (e.code === 'EADDRINUSE') {
      log(`Port ${port} is in use - is the dashboard already running?`);
      log(`  Different port:  ctm serve --port ${port + 1}`);
    } else {
      log(`Server could not start: ${e.message}`);
    }
    try {
      db.close();
    } catch {
      /* does not matter */
    }
    if (onError) onError(e);
    else process.exitCode = 1;
  });

  server.listen(port, () => {
    const min = Math.round(intervalMs / 60000);
    const label = min >= 1 ? `${min} min` : `${Math.round(intervalMs / 1000)} s`;
    log(`Dashboard: http://localhost:${port}`);
    log(
      ingest
        ? `  Checks every ${label} for new data (incremental, only what changed).`
        : `  Refreshes every ${label} from the database (without re-reading sources).`
    );
    log(
      `  Sleeps while no browser is watching${lowered ? '; process priority below normal' : ''}.`
    );
  });

  const close = () => {
    clearInterval(timer);
    server.close();
    try {
      db.close();
    } catch {
      /* does not matter */
    }
  };

  return { server, close, getVersion: () => version, refresh };
}
