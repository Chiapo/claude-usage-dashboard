// OTLP/HTTP-Receiver. Claude Code hat keinen File-Exporter (nur otlp,
// prometheus, console, none), also nimmt dieser Server die Events direkt
// entgegen und schreibt sie in dieselbe Datenbank.
//
// Angenommen werden http/protobuf und http/json, jeweils optional gzip-komprimiert.

import http from 'node:http';
import zlib from 'node:zlib';
import os from 'node:os';
import { openDb, makeStatements, DEFAULT_DB } from './store.mjs';
import { decodeLogs, toOtelRequestRow, eventUuid } from './otlp.mjs';

const MAX_BODY = 32 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('Body zu gross'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function decompress(buf, encoding) {
  const enc = String(encoding || '').toLowerCase();
  if (enc.includes('gzip')) return zlib.gunzipSync(buf);
  if (enc.includes('deflate')) return zlib.inflateSync(buf);
  return buf;
}

export function startOtelReceiver({
  port = 4318,
  dbFile = DEFAULT_DB,
  log = console.log,
  onStats = null,
  onError = null,
} = {}) {
  const db = openDb(dbFile);
  const stmts = makeStatements(db);

  // Laeuft dauerhaft im Hintergrund und soll nie mit Vordergrundarbeit
  // konkurrieren.
  try {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    /* unter manchen Rechten nicht erlaubt */
  }

  const stats = { logs: 0, apiRequests: 0, events: 0, metrics: 0, traces: 0, errors: 0 };

  const server = http.createServer(async (req, res) => {
    const url = (req.url || '').split('?')[0];

    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'text/plain' });
      res.end('nur POST');
      return;
    }

    const isJson = String(req.headers['content-type'] || '').includes('json');
    const ok = () => {
      // Leerer Body ist eine gueltige Export*ServiceResponse (keine Felder gesetzt).
      if (isJson) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      } else {
        res.writeHead(200, { 'content-type': 'application/x-protobuf' });
        res.end(Buffer.alloc(0));
      }
    };

    try {
      const raw = await readBody(req);
      const buf = decompress(raw, req.headers['content-encoding']);

      if (url.endsWith('/v1/metrics')) {
        // Metriken sind Aggregate; die Attribution steckt in den Log-Events.
        stats.metrics++;
        ok();
        return;
      }
      if (url.endsWith('/v1/traces')) {
        stats.traces++;
        ok();
        return;
      }
      if (!url.endsWith('/v1/logs')) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('unbekannter Pfad');
        return;
      }

      const records = decodeLogs(buf, req.headers['content-type']);
      stats.logs += records.length;

      db.exec('BEGIN');
      try {
        for (const rec of records) {
          if (rec.name === 'api_request' || rec.name === 'claude_code.api_request') {
            const row = toOtelRequestRow(rec);
            if (row) {
              stmts.upsertOtelRequest.run(...row);
              stats.apiRequests++;
              continue;
            }
          }
          stmts.upsertOtelEvent.run(
            eventUuid(rec),
            rec.ts || 0,
            rec.attrs?.['session.id'] || rec.attrs?.session_id || null,
            rec.name || '(ohne Namen)',
            JSON.stringify(rec.attrs || {})
          );
          stats.events++;
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }

      if (onStats) onStats(stats);
      ok();
    } catch (e) {
      stats.errors++;
      log(`  OTEL-Fehler: ${e.message}`);
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end(String(e.message));
    }
  });

  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      log(`Port ${port} ist belegt - vermutlich laeuft schon ein Receiver.`);
      log(`  Pruefen:  netstat -ano | findstr :${port}`);
      log(`  Oder anderen Port nehmen:  ctm otel --port ${port + 1}`);
      log(`  (dann auch "ctm otel-setup --write --port ${port + 1}" neu ausfuehren)`);
    } else if (e.code === 'EACCES') {
      log(`Keine Berechtigung fuer Port ${port}. Port ueber 1024 waehlen.`);
    } else {
      log(`Receiver konnte nicht starten: ${e.message}`);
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
    log(`OTLP-Receiver laeuft auf http://localhost:${port}`);
    log(`  Endpunkte: /v1/logs (ausgewertet), /v1/metrics und /v1/traces (quittiert)`);
  });

  return { server, db, stats };
}
