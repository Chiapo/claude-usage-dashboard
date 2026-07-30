// Live-Dashboard: laedt periodisch inkrementell nach und liefert die Seite neu
// aus, sobald sich etwas geaendert hat. Der Browser pollt nur eine kleine
// Statusantwort und tauscht den Inhalt aus - kein manuelles "ctm dashboard" mehr.

import http from 'node:http';
import os from 'node:os';
import { runIngest } from './ingest.mjs';
import { openDb, DEFAULT_DB } from './store.mjs';
import { buildDashboardPage } from './dashboard.mjs';

/**
 * Der Prozess laeuft dauerhaft im Hintergrund und soll nie mit dem
 * konkurrieren, woran gerade wirklich gearbeitet wird.
 */
function lowerPriority(log) {
  try {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
    return true;
  } catch {
    // Unter manchen Rechten nicht erlaubt - kein Grund zum Abbruch.
    return false;
  }
}

/**
 * Billiger Fingerabdruck des Datenstands. Aendert er sich, ist die
 * gerenderte Seite veraltet.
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
   * Schaut niemand hin, muss auch nichts nachgeladen werden. Der naechste
   * Seitenaufruf holt das nach - der Nutzer sieht davon nichts, der Prozess
   * schlaeft dafuer, statt im Leerlauf Dateien zu statten.
   */
  const nobodyWatching = () => Date.now() - lastPoll > Math.max(3 * intervalMs, 900000);

  const refresh = ({ force = false } = {}) => {
    if (!force && nobodyWatching()) {
      idleSkips++;
      return;
    }
    if (ingest) {
      try {
        // Bestehende Verbindung wiederverwenden statt sie je Zyklus neu
        // aufzubauen und das Schema erneut zu pruefen.
        runIngest({ dbFile, db, log: () => {} });
        lastIngest = Date.now();
        ingestError = null;
      } catch (e) {
        // Ein fehlgeschlagener Ingest darf den Server nicht umbringen -
        // die Quelldateien werden gerade beschrieben, das kann passieren.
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
  // Der Timer darf den Prozess nicht am Leben halten, wenn sonst nichts laeuft.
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
      // Nach einer Ruhephase einmal nachholen, damit die erste Ansicht
      // nach dem Aufwachen nicht veraltet ist.
      if (nobodyWatching()) refresh({ force: true });
      lastPoll = Date.now();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(render());
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('nicht gefunden');
  });

  server.on('error', (e) => {
    clearInterval(timer);
    if (e.code === 'EADDRINUSE') {
      log(`Port ${port} ist belegt - laeuft das Dashboard schon?`);
      log(`  Anderer Port:  ctm serve --port ${port + 1}`);
    } else {
      log(`Server konnte nicht starten: ${e.message}`);
    }
    try {
      db.close();
    } catch {
      /* egal */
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
        ? `  Prueft alle ${label} auf neue Daten (inkrementell, nur was sich geaendert hat).`
        : `  Aktualisiert alle ${label} aus der Datenbank (ohne Nachladen der Quellen).`
    );
    log(
      `  Ruht, solange kein Browser zuschaut${lowered ? '; Prozesspriorität unter normal' : ''}.`
    );
  });

  const close = () => {
    clearInterval(timer);
    server.close();
    try {
      db.close();
    } catch {
      /* egal */
    }
  };

  return { server, close, getVersion: () => version, refresh };
}
