// OTLP-Dekodierung fuer Logs (Events). Unterstuetzt beide Transportformate,
// weil nicht sicher ist, welches die CLI verwendet: http/protobuf ist der
// Standard, http/json erlaubt die Spezifikation ebenfalls.

import { decodeMessage, attrsOf, anyValue, fixed64, str } from './protobuf.mjs';

/**
 * @typedef {{ts:number, name:string, attrs:object, body:any, resource:object}} OtlpLogRecord
 */

/** opentelemetry.proto.logs.v1.LogsData (protobuf) */
export function decodeLogsProtobuf(buf) {
  const out = [];
  const root = decodeMessage(buf);
  for (const rl of root[1] || []) {
    // ResourceLogs: resource = 1, scope_logs = 2
    const rlf = decodeMessage(rl);
    const resource = rlf[1] ? attrsOf(decodeMessage(rlf[1][0])[1]) : {};
    for (const sl of rlf[2] || []) {
      // ScopeLogs: scope = 1, log_records = 2
      const slf = decodeMessage(sl);
      for (const lr of slf[2] || []) {
        // LogRecord: time = 1, body = 5, attributes = 6, observed_time = 11
        const f = decodeMessage(lr);
        const attrs = attrsOf(f[6]);
        const tNano = f[1] ? fixed64(f[1][0]) : f[11] ? fixed64(f[11][0]) : null;
        const body = f[5] ? anyValue(f[5][0]) : null;
        out.push({
          ts: tNano !== null ? Number(tNano / 1000000n) : 0,
          name: attrs['event.name'] || (typeof body === 'string' ? body : '') || '',
          attrs,
          body,
          resource,
        });
      }
    }
  }
  return out;
}

/** OTLP/JSON verwendet camelCase und getypte Value-Objekte. */
function jsonAttrs(list) {
  const o = {};
  for (const kv of list || []) {
    if (!kv || !kv.key) continue;
    o[kv.key] = jsonValue(kv.value);
  }
  return o;
}

function jsonValue(v) {
  if (v === null || v === undefined) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('intValue' in v) return Number(v.intValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('boolValue' in v) return v.boolValue;
  if ('arrayValue' in v) return (v.arrayValue?.values || []).map(jsonValue);
  if ('kvlistValue' in v) return jsonAttrs(v.kvlistValue?.values);
  if ('bytesValue' in v) return v.bytesValue;
  return null;
}

export function decodeLogsJson(obj) {
  const out = [];
  for (const rl of obj?.resourceLogs || []) {
    const resource = jsonAttrs(rl.resource?.attributes);
    for (const sl of rl.scopeLogs || []) {
      for (const lr of sl.logRecords || []) {
        const attrs = jsonAttrs(lr.attributes);
        const nano = lr.timeUnixNano || lr.observedTimeUnixNano;
        const body = lr.body ? jsonValue(lr.body) : null;
        out.push({
          ts: nano ? Math.floor(Number(nano) / 1e6) : 0,
          name: attrs['event.name'] || (typeof body === 'string' ? body : '') || '',
          attrs,
          body,
          resource,
        });
      }
    }
  }
  return out;
}

/** Waehlt anhand des Content-Type das Format. */
export function decodeLogs(buf, contentType = '') {
  const ct = String(contentType).toLowerCase();
  if (ct.includes('json')) {
    return decodeLogsJson(JSON.parse(buf.toString('utf8')));
  }
  if (ct.includes('protobuf') || ct.includes('x-protobuf') || ct === '') {
    return decodeLogsProtobuf(buf);
  }
  // Unbekannter Typ: erst JSON versuchen, dann protobuf.
  try {
    return decodeLogsJson(JSON.parse(buf.toString('utf8')));
  } catch {
    return decodeLogsProtobuf(buf);
  }
}

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

/**
 * Formt einen api_request-Event in eine Zeile fuer `otel_requests`.
 * Die Attributnamen stammen aus der Claude-Code-Telemetriedoku.
 */
export function toOtelRequestRow(rec) {
  const a = rec.attrs || {};
  const r = rec.resource || {};
  const requestId = a.request_id || a['request.id'] || null;
  if (!requestId) return null;

  const costMicros = num(a.cost_usd_micros);
  const cost = costMicros !== null ? costMicros / 1e6 : num(a.cost_usd);

  return [
    requestId,
    a.client_request_id || null,
    a['session.id'] || a.session_id || r['session.id'] || null,
    rec.ts || (a['event.timestamp'] ? Date.parse(a['event.timestamp']) : 0),
    a.model || null,
    cost,
    num(a.duration_ms),
    num(a.input_tokens) ?? 0,
    num(a.output_tokens) ?? 0,
    num(a.cache_read_tokens) ?? 0,
    num(a.cache_creation_tokens) ?? 0,
    a.query_source || null,
    a.effort || null,
    a.speed || null,
    a['agent.name'] || null,
    a['skill.name'] || null,
    a['plugin.name'] || null,
    a['marketplace.name'] || null,
    a['mcp_server.name'] || null,
    a['mcp_tool.name'] || null,
    JSON.stringify(a),
  ];
}

/** Stabile ID fuer sonstige Events, damit ein erneuter Export nicht dupliziert. */
export function eventUuid(rec) {
  const a = rec.attrs || {};
  const sid = a['session.id'] || a.session_id || 'na';
  if (a['event.sequence'] !== undefined && a['event.sequence'] !== null) {
    return `${sid}:${a['event.sequence']}:${rec.name}`;
  }
  return `${sid}:${rec.ts}:${rec.name}`;
}
