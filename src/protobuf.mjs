// Minimaler Protobuf-Wire-Reader. Reicht genau fuer OTLP, kein Schema noetig:
// dekodiert generisch nach {feldnummer: [rohwerte]} und laesst die Zuordnung
// der Aufrufstelle. Kein Dependency-Baum fuer eine Handvoll Feldtypen.

const WIRE_VARINT = 0;
const WIRE_64 = 1;
const WIRE_LEN = 2;
const WIRE_32 = 5;

function readVarint(buf, p) {
  let result = 0n;
  let shift = 0n;
  let byte;
  do {
    if (p.i >= buf.length) throw new Error('Protobuf: Varint laeuft ueber das Pufferende hinaus');
    byte = buf[p.i++];
    result |= BigInt(byte & 0x7f) << shift;
    shift += 7n;
    if (shift > 70n) throw new Error('Protobuf: Varint zu lang');
  } while (byte & 0x80);
  return result;
}

/**
 * Dekodiert eine Message zu {feldnummer: [wert, ...]}.
 * Werte sind BigInt (varint) oder Buffer (laengenbegrenzt / 32 / 64 Bit).
 */
export function decodeMessage(buf, start = 0, end = buf.length) {
  const out = Object.create(null);
  const p = { i: start };
  while (p.i < end) {
    const tag = readVarint(buf, p);
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    let val;
    switch (wire) {
      case WIRE_VARINT:
        val = readVarint(buf, p);
        break;
      case WIRE_64:
        val = buf.subarray(p.i, p.i + 8);
        p.i += 8;
        break;
      case WIRE_LEN: {
        const len = Number(readVarint(buf, p));
        if (len < 0 || p.i + len > end) throw new Error('Protobuf: ungueltige Laenge');
        val = buf.subarray(p.i, p.i + len);
        p.i += len;
        break;
      }
      case WIRE_32:
        val = buf.subarray(p.i, p.i + 4);
        p.i += 4;
        break;
      default:
        throw new Error(`Protobuf: nicht unterstuetzter Wire-Type ${wire}`);
    }
    if (out[field]) out[field].push(val);
    else out[field] = [val];
  }
  return out;
}

export const str = (b) => (b ? Buffer.from(b).toString('utf8') : '');

/** int64 als Number - Tokenzahlen und Mikro-Betraege passen sicher hinein. */
export function int64(v) {
  if (v === undefined || v === null) return null;
  const signed = BigInt.asIntN(64, BigInt(v));
  return Number(signed);
}

export const f64 = (b) => (b && b.length >= 8 ? Buffer.from(b).readDoubleLE(0) : null);
export const fixed64 = (b) => (b && b.length >= 8 ? Buffer.from(b).readBigUInt64LE(0) : null);

/** opentelemetry.proto.common.v1.AnyValue */
export function anyValue(buf) {
  const f = decodeMessage(buf);
  if (f[1]) return str(f[1][0]);
  if (f[2]) return Number(f[2][0]) !== 0;
  if (f[3]) return int64(f[3][0]);
  if (f[4]) return f64(f[4][0]);
  if (f[5]) {
    // ArrayValue.values = 1
    const arr = decodeMessage(f[5][0]);
    return (arr[1] || []).map((v) => anyValue(v));
  }
  if (f[6]) {
    // KvlistValue.values = 1 (repeated KeyValue)
    const kv = decodeMessage(f[6][0]);
    const o = {};
    for (const e of kv[1] || []) {
      const [k, v] = keyValue(e);
      o[k] = v;
    }
    return o;
  }
  if (f[7]) return Buffer.from(f[7][0]).toString('base64');
  return null;
}

/** opentelemetry.proto.common.v1.KeyValue -> [key, value] */
export function keyValue(buf) {
  const f = decodeMessage(buf);
  const key = f[1] ? str(f[1][0]) : '';
  const value = f[2] ? anyValue(f[2][0]) : null;
  return [key, value];
}

/** Sammelt repeated KeyValue zu einem flachen Objekt. */
export function attrsOf(list) {
  const o = {};
  for (const b of list || []) {
    const [k, v] = keyValue(b);
    if (k) o[k] = v;
  }
  return o;
}
