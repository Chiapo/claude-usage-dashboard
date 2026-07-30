// Incremental JSONL reading: reads only the bytes appended since the last run
// and handles an incomplete final line correctly (the file may be written to
// while we are reading it).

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

  // Unchanged -> do not touch it at all.
  if (state && state.size === size && state.mtime_ms === mtimeMs) {
    return { skipped: true, records: [], offset, size, mtimeMs, parseErrors: 0 };
  }

  // File was truncated or rotated -> read from the start.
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

  // Only process the last line when it is terminated by \n.
  const lastNl = text.lastIndexOf('\n');
  let consumable = text;
  let consumedBytes = read;
  if (lastNl === -1) {
    // No complete line in the delta -> do not advance the offset.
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
