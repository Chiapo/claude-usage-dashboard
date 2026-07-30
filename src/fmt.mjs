// Formatierung fuer die Terminal-Ausgabe.

export const usd = (n) => `$${(n || 0).toFixed(2)}`;

export function toks(n) {
  n = n || 0;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}G`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}k`;
  return String(n);
}

export function pct(n, digits = 1) {
  return `${((n || 0) * 100).toFixed(digits)}%`;
}

export function dt(ms) {
  if (!ms) return '-';
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
}

export function dur(ms) {
  if (!ms || ms < 0) return '-';
  const h = Math.floor(ms / 3600e3);
  const m = Math.floor((ms % 3600e3) / 60000);
  if (h > 0) return `${h}h ${m}min`;
  return `${m}min`;
}

/** Horizontaler Balken aus Blockzeichen. */
export function bar(value, max, width = 24) {
  if (!max || max <= 0) return '';
  const full = Math.max(0, Math.min(width, Math.round((value / max) * width)));
  return '█'.repeat(full) + '·'.repeat(width - full);
}

/**
 * Tabelle mit automatischer Spaltenbreite.
 * @param {Array<{key:string,label:string,align?:'l'|'r'}>} cols
 * @param {Array<object>} rows
 */
export function table(cols, rows) {
  const widths = cols.map((c) =>
    Math.max(c.label.length, ...rows.map((r) => String(r[c.key] ?? '').length))
  );
  const line = (cells) =>
    cells
      .map((cell, i) => {
        const s = String(cell ?? '');
        return cols[i].align === 'r' ? s.padStart(widths[i]) : s.padEnd(widths[i]);
      })
      .join('  ');

  const out = [];
  out.push(line(cols.map((c) => c.label)));
  out.push(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of rows) out.push(line(cols.map((c) => r[c.key])));
  return out.join('\n');
}

/** Kuerzt einen String mittig, damit Anfang und Ende sichtbar bleiben. */
export function ellipsize(s, max) {
  s = String(s ?? '');
  if (s.length <= max) return s;
  const head = Math.ceil((max - 1) / 2);
  const tail = Math.floor((max - 1) / 2);
  return `${s.slice(0, head)}…${s.slice(s.length - tail)}`;
}
