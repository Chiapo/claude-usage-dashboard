// Inkrementelles JSONL-Lesen: liest nur die seit dem letzten Lauf angehaengten
// Bytes und behandelt eine unvollstaendige letzte Zeile korrekt (die Datei kann
// gerade beschrieben werden, waehrend wir lesen).

import fs from 'node:fs';

/**
 * @param {string} file
 * @param {{size?:number, mtime_ms?:number, offset?:number}|null} state
 * @returns {{skipped:boolean, records:object[], offset:number, size:number, mtimeMs:number, parseErrors:number}}
 */
export function readJsonlDelta(file, state) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return { skipped: true, records: [], offset: state?.offset || 0, size: 0, mtimeMs: 0, parseErrors: 0 };
  }

  const size = st.size;
  const mtimeMs = Math.floor(st.mtimeMs);
  let offset = state?.offset || 0;

  // Unveraendert -> gar nicht anfassen.
  if (state && state.size === size && state.mtime_ms === mtimeMs) {
    return { skipped: true, records: [], offset, size, mtimeMs, parseErrors: 0 };
  }

  // Datei wurde gekuerzt/rotiert -> von vorn lesen.
  if (offset > size) offset = 0;
  if (offset === size) {
    return { skipped: false, records: [], offset, size, mtimeMs, parseErrors: 0 };
  }

  const length = size - offset;
  const buf = Buffer.allocUnsafe(length);
  const fd = fs.openSync(file, 'r');
  let read = 0;
  try {
    read = fs.readSync(fd, buf, 0, length, offset);
  } finally {
    fs.closeSync(fd);
  }

  const text = buf.subarray(0, read).toString('utf8');

  // Letzte Zeile nur verarbeiten, wenn sie mit \n abgeschlossen ist.
  const lastNl = text.lastIndexOf('\n');
  let consumable = text;
  let consumedBytes = read;
  if (lastNl === -1) {
    // Keine vollstaendige Zeile im Delta -> Offset nicht bewegen.
    return { skipped: false, records: [], offset, size, mtimeMs, parseErrors: 0 };
  }
  if (lastNl !== text.length - 1) {
    consumable = text.slice(0, lastNl + 1);
    consumedBytes = Buffer.byteLength(consumable, 'utf8');
  }

  const records = [];
  let parseErrors = 0;
  for (const line of consumable.split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      parseErrors++;
    }
  }

  return {
    skipped: false,
    records,
    offset: offset + consumedBytes,
    size,
    mtimeMs,
    parseErrors,
  };
}
