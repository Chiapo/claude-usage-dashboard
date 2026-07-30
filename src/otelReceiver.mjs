// OTLP/HTTP receiver. Claude Code has no file exporter (only otlp, prometheus,
// console, none), so this server accepts the events itself and writes them
// into the same database.
//
// Accepts http/protobuf and http/json, each optionally gzip-compressed.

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
        reject(new Error('Body too large'));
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

  // Runs continuously in the background and must never compete with
  // foreground work.
  try {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    /* not permitted under some privilege settings */
  }

  const stats = { logs: 0, apiRequests: 0, events: 0, metrics: 0, traces: 0, errors: 0 };

  const server = http.createServer(async (req, res) => {
    const url = (req.url || '').split('?')[0];

    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'text/plain' });
      res.end('POST only');
      return;
    }

    const isJson = String(req.headers['content-type'] || '').includes('json');
    const ok = () => {
      // An empty body is a valid Export*ServiceResponse (no fields set).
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
        // Metrics are aggregates; the attribution lives in the log events.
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
        res.end('unknown path');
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
            rec.name || '(unnamed)',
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
      log(`  OTEL error: ${e.message}`);
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end(String(e.message));
    }
  });

  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      log(`Port ${port} is in use - a receiver is probably already running.`);
      log(`  Check with:  netstat -ano | findstr :${port}`);
      log(`  Or use another port:  ctm otel --port ${port + 1}`);
      log(`  (then re-run "ctm otel-setup --write --port ${port + 1}" as well)`);
    } else if (e.code === 'EACCES') {
      log(`No permission for port ${port}. Pick a port above 1024.`);
    } else {
      log(`Receiver could not start: ${e.message}`);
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
    log(`OTLP receiver listening on http://localhost:${port}`);
    log(`  Endpoints: /v1/logs (processed), /v1/metrics and /v1/traces (acknowledged)`);
  });

  return { server, db, stats };
}
