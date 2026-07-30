// Testet den OTLP-Receiver end-to-end: JSON, protobuf, gzip.
// Der Protobuf-Encoder hier ist absichtlich handgeschrieben und die Tag-Bytes
// werden gegen die Spezifikation geprueft - sonst wuerde der Test nur die
// Konsistenz meines eigenen Decoders mit sich selbst bestaetigen.

import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startOtelReceiver } from '../src/otelReceiver.mjs';
import { openDb } from '../src/store.mjs';
import { decodeLogsProtobuf } from '../src/otlp.mjs';

/* ---------- minimaler Protobuf-Encoder (nur fuer den Test) ---------- */

function varint(n) {
  const out = [];
  let v = BigInt(n);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Buffer.from(out);
}
const tag = (field, wire) => varint((field << 3) | wire);
const lenDelim = (field, payload) => Buffer.concat([tag(field, 2), varint(payload.length), payload]);
const fixed64 = (field, big) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(big));
  return Buffer.concat([tag(field, 1), b]);
};
const varintField = (field, n) => Buffer.concat([tag(field, 0), varint(n)]);
const doubleField = (field, d) => {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(d);
  return Buffer.concat([tag(field, 1), b]);
};

const anyStr = (s) => lenDelim(1, Buffer.from(s, 'utf8'));
const anyInt = (n) => varintField(3, n);
const anyDouble = (d) => doubleField(4, d);

const kv = (key, anyValueBuf) =>
  Buffer.concat([lenDelim(1, Buffer.from(key, 'utf8')), lenDelim(2, anyValueBuf)]);

function logRecord(tsMs, attrs) {
  const parts = [fixed64(1, BigInt(tsMs) * 1000000n)];
  for (const [k, v] of attrs) parts.push(lenDelim(6, kv(k, v)));
  return Buffer.concat(parts);
}

function logsData(records) {
  const scopeLogs = Buffer.concat(records.map((r) => lenDelim(2, r)));
  const resourceLogs = lenDelim(2, scopeLogs);
  return lenDelim(1, resourceLogs);
}

/* ---------- Testdaten ---------- */

const TS = Date.parse('2026-07-30T12:00:00Z');

const API_REQUEST_ATTRS = [
  ['event.name', anyStr('api_request')],
  ['model', anyStr('claude-opus-5')],
  ['request_id', anyStr('req_TESTPROTO001')],
  ['session.id', anyStr('sess-abc')],
  ['cost_usd_micros', anyInt(1234567)],
  ['duration_ms', anyInt(4200)],
  ['input_tokens', anyInt(12)],
  ['output_tokens', anyInt(3400)],
  ['cache_read_tokens', anyInt(500000)],
  ['cache_creation_tokens', anyInt(20000)],
  ['query_source', anyStr('main')],
  ['effort', anyStr('high')],
  ['skill.name', anyStr('dataviz')],
  ['agent.name', anyStr('Explore')],
  ['mcp_server.name', anyStr('Cloudflare')],
  ['mcp_tool.name', anyStr('workers_list')],
  ['plugin.name', anyStr('data')],
];

const jsonPayload = {
  resourceLogs: [
    {
      resource: { attributes: [{ key: 'service.name', value: { stringValue: 'claude-code' } }] },
      scopeLogs: [
        {
          logRecords: [
            {
              timeUnixNano: String(BigInt(TS) * 1000000n),
              attributes: [
                { key: 'event.name', value: { stringValue: 'api_request' } },
                { key: 'model', value: { stringValue: 'claude-sonnet-5' } },
                { key: 'request_id', value: { stringValue: 'req_TESTJSON001' } },
                { key: 'session.id', value: { stringValue: 'sess-json' } },
                { key: 'cost_usd', value: { doubleValue: 0.25 } },
                { key: 'input_tokens', value: { intValue: '7' } },
                { key: 'output_tokens', value: { intValue: '900' } },
                { key: 'cache_read_tokens', value: { intValue: '100000' } },
                { key: 'cache_creation_tokens', value: { intValue: '5000' } },
                { key: 'skill.name', value: { stringValue: 'pdf' } },
                { key: 'query_source', value: { stringValue: 'subagent' } },
              ],
            },
            {
              timeUnixNano: String(BigInt(TS + 1000) * 1000000n),
              attributes: [
                { key: 'event.name', value: { stringValue: 'skill_activated' } },
                { key: 'session.id', value: { stringValue: 'sess-json' } },
                { key: 'event.sequence', value: { intValue: '42' } },
                { key: 'skill.name', value: { stringValue: 'pdf' } },
              ],
            },
          ],
        },
      ],
    },
  ],
};

/* ---------- Hilfen ---------- */

function post(port, urlPath, body, headers) {
  return new Promise((resolve, reject) => {
    import('node:http').then(({ default: http }) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: urlPath, method: 'POST', headers },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
        }
      );
      req.on('error', reject);
      req.end(body);
    });
  });
}

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  OK   ${name}`);
  } catch (e) {
    failures++;
    console.log(`  FAIL ${name}\n       ${e.message}`);
  }
}

/* ---------- Lauf ---------- */

const dbFile = path.join(os.tmpdir(), `ctm-otel-test-${Date.now()}.db`);
const PORT = 4399;

console.log('OTLP-Receiver-Tests\n');

// 1) Tag-Bytes gegen die Spezifikation pruefen (nicht gegen meinen Decoder).
check('Protobuf-Tags entsprechen der Spezifikation', () => {
  assert.equal(tag(1, 2)[0], 0x0a, 'Feld 1, laengenbegrenzt muss 0x0A sein');
  assert.equal(tag(2, 2)[0], 0x12, 'Feld 2, laengenbegrenzt muss 0x12 sein');
  assert.equal(tag(6, 2)[0], 0x32, 'Feld 6, laengenbegrenzt muss 0x32 sein');
  assert.equal(tag(1, 1)[0], 0x09, 'Feld 1, 64 Bit muss 0x09 sein');
  assert.equal(tag(3, 0)[0], 0x18, 'Feld 3, Varint muss 0x18 sein');
  assert.equal(tag(4, 1)[0], 0x21, 'Feld 4, 64 Bit muss 0x21 sein');
  // Varint mit Mehrbyte-Kodierung: 300 -> 0xAC 0x02
  assert.deepEqual([...varint(300)], [0xac, 0x02]);
});

// 2) Decoder gegen die handgebauten Bytes
check('Protobuf-Decoder liest die erwarteten Attribute', () => {
  const buf = logsData([logRecord(TS, API_REQUEST_ATTRS)]);
  const recs = decodeLogsProtobuf(buf);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].name, 'api_request');
  assert.equal(recs[0].ts, TS);
  assert.equal(recs[0].attrs['skill.name'], 'dataviz');
  assert.equal(recs[0].attrs.output_tokens, 3400);
  assert.equal(recs[0].attrs.cost_usd_micros, 1234567);
});

const { server, db: recvDb } = startOtelReceiver({ port: PORT, dbFile, log: () => {} });
await new Promise((r) => setTimeout(r, 250));

// 3) protobuf ueber HTTP
const pbBody = logsData([logRecord(TS, API_REQUEST_ATTRS)]);
const r1 = await post(PORT, '/v1/logs', pbBody, {
  'content-type': 'application/x-protobuf',
  'content-length': pbBody.length,
});
check('protobuf: HTTP 200', () => assert.equal(r1.status, 200));

// 4) JSON ueber HTTP
const jsonBody = Buffer.from(JSON.stringify(jsonPayload), 'utf8');
const r2 = await post(PORT, '/v1/logs', jsonBody, {
  'content-type': 'application/json',
  'content-length': jsonBody.length,
});
check('JSON: HTTP 200', () => assert.equal(r2.status, 200));

// 5) gzip
const gz = zlib.gzipSync(pbBody);
const r3 = await post(PORT, '/v1/logs', gz, {
  'content-type': 'application/x-protobuf',
  'content-encoding': 'gzip',
  'content-length': gz.length,
});
check('gzip: HTTP 200', () => assert.equal(r3.status, 200));

// 6) Metrics/Traces werden quittiert, nicht abgelehnt
const r4 = await post(PORT, '/v1/metrics', Buffer.alloc(0), { 'content-type': 'application/x-protobuf' });
check('metrics-Endpunkt quittiert', () => assert.equal(r4.status, 200));

await new Promise((r) => setTimeout(r, 150));

// 7) Datenbankinhalt
const db = openDb(dbFile);
const rows = db.prepare('SELECT * FROM otel_requests ORDER BY request_id').all();
const events = db.prepare('SELECT * FROM otel_events').all();

check('beide api_request-Events gespeichert', () => assert.equal(rows.length, 2));

check('protobuf-Zeile vollstaendig', () => {
  const r = rows.find((x) => x.request_id === 'req_TESTPROTO001');
  assert.ok(r, 'Zeile fehlt');
  assert.equal(r.model, 'claude-opus-5');
  assert.equal(r.skill_name, 'dataviz');
  assert.equal(r.agent_name, 'Explore');
  assert.equal(r.mcp_server, 'Cloudflare');
  assert.equal(r.mcp_tool, 'workers_list');
  assert.equal(r.query_source, 'main');
  assert.equal(r.effort, 'high');
  assert.equal(r.tok_output, 3400);
  assert.equal(r.tok_cache_read, 500000);
  // cost_usd_micros -> USD
  assert.ok(Math.abs(r.cost_usd - 1.234567) < 1e-9, `cost ${r.cost_usd}`);
  assert.equal(r.ts, TS);
});

check('JSON-Zeile vollstaendig', () => {
  const r = rows.find((x) => x.request_id === 'req_TESTJSON001');
  assert.ok(r, 'Zeile fehlt');
  assert.equal(r.model, 'claude-sonnet-5');
  assert.equal(r.skill_name, 'pdf');
  assert.equal(r.query_source, 'subagent');
  assert.equal(r.tok_output, 900);
  assert.ok(Math.abs(r.cost_usd - 0.25) < 1e-9);
});

check('Nicht-api_request-Event landet in otel_events', () => {
  const e = events.find((x) => x.name === 'skill_activated');
  assert.ok(e, 'skill_activated fehlt');
  assert.equal(e.session_id, 'sess-json');
});

check('gzip-Wiederholung dupliziert nicht (Upsert auf request_id)', () => {
  const n = db.prepare("SELECT COUNT(*) n FROM otel_requests WHERE request_id='req_TESTPROTO001'").get().n;
  assert.equal(n, 1);
});

db.close();
recvDb.close();
server.close();
try {
  fs.unlinkSync(dbFile);
} catch {
  /* Windows haelt die Datei evtl. noch */
}

console.log(`\n${failures === 0 ? 'ALLE TESTS BESTANDEN' : `${failures} TEST(S) FEHLGESCHLAGEN`}`);
process.exit(failures === 0 ? 0 : 1);
