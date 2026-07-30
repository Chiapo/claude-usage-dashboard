// Tests the OTLP receiver end to end: JSON, protobuf, gzip.
// The protobuf encoder here is hand-written on purpose and its tag bytes are
// checked against the specification - otherwise the test would only confirm
// that my own decoder agrees with itself.

import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startOtelReceiver } from '../src/otelReceiver.mjs';
import { openDb } from '../src/store.mjs';
import { decodeLogsProtobuf } from '../src/otlp.mjs';

/* ---------- minimal protobuf encoder (test only) ---------- */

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

/* ---------- test data ---------- */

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

/* ---------- helpers ---------- */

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

/* ---------- run ---------- */

const dbFile = path.join(os.tmpdir(), `ctm-otel-test-${Date.now()}.db`);
const PORT = 4399;

console.log('OTLP receiver tests\n');

// 1) Check tag bytes against the specification (not against my decoder).
check('protobuf tags match the specification', () => {
  assert.equal(tag(1, 2)[0], 0x0a, 'field 1, length-delimited must be 0x0A');
  assert.equal(tag(2, 2)[0], 0x12, 'field 2, length-delimited must be 0x12');
  assert.equal(tag(6, 2)[0], 0x32, 'field 6, length-delimited must be 0x32');
  assert.equal(tag(1, 1)[0], 0x09, 'field 1, 64 bit must be 0x09');
  assert.equal(tag(3, 0)[0], 0x18, 'field 3, varint must be 0x18');
  assert.equal(tag(4, 1)[0], 0x21, 'field 4, 64 bit must be 0x21');
  // Multi-byte varint encoding: 300 -> 0xAC 0x02
  assert.deepEqual([...varint(300)], [0xac, 0x02]);
});

// 2) Decoder against the hand-built bytes
check('protobuf decoder reads the expected attributes', () => {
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

// 3) protobuf over HTTP
const pbBody = logsData([logRecord(TS, API_REQUEST_ATTRS)]);
const r1 = await post(PORT, '/v1/logs', pbBody, {
  'content-type': 'application/x-protobuf',
  'content-length': pbBody.length,
});
check('protobuf: HTTP 200', () => assert.equal(r1.status, 200));

// 4) JSON over HTTP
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

// 6) metrics/traces are acknowledged, not rejected
const r4 = await post(PORT, '/v1/metrics', Buffer.alloc(0), { 'content-type': 'application/x-protobuf' });
check('metrics endpoint acknowledges', () => assert.equal(r4.status, 200));

await new Promise((r) => setTimeout(r, 150));

// 7) database contents
const db = openDb(dbFile);
const rows = db.prepare('SELECT * FROM otel_requests ORDER BY request_id').all();
const events = db.prepare('SELECT * FROM otel_events').all();

check('both api_request events stored', () => assert.equal(rows.length, 2));

check('protobuf row complete', () => {
  const r = rows.find((x) => x.request_id === 'req_TESTPROTO001');
  assert.ok(r, 'row missing');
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

check('JSON row complete', () => {
  const r = rows.find((x) => x.request_id === 'req_TESTJSON001');
  assert.ok(r, 'row missing');
  assert.equal(r.model, 'claude-sonnet-5');
  assert.equal(r.skill_name, 'pdf');
  assert.equal(r.query_source, 'subagent');
  assert.equal(r.tok_output, 900);
  assert.ok(Math.abs(r.cost_usd - 0.25) < 1e-9);
});

check('non-api_request event lands in otel_events', () => {
  const e = events.find((x) => x.name === 'skill_activated');
  assert.ok(e, 'skill_activated missing');
  assert.equal(e.session_id, 'sess-json');
});

check('repeated gzip export does not duplicate (upsert on request_id)', () => {
  const n = db.prepare("SELECT COUNT(*) n FROM otel_requests WHERE request_id='req_TESTPROTO001'").get().n;
  assert.equal(n, 1);
});

db.close();
recvDb.close();
server.close();
try {
  fs.unlinkSync(dbFile);
} catch {
  /* Windows may still hold the file open */
}

console.log(`\n${failures === 0 ? 'ALL TESTS PASSED' : `${failures} TEST(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
