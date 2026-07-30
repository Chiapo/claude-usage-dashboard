// Self-contained HTML-Dashboard. Keine externen Assets, kein CDN, inline-SVG.
// Farbrollen folgen der validierten Referenz-Palette (Slots 1-3 blau/orange/aqua,
// gegen Light- und Dark-Surface geprueft).

import {
  summary,
  byDimension,
  dailySeries,
  residualSeries,
  hourHeatmap,
  quotaReport,
  cacheReport,
  topSessions,
  otelCoverage,
} from './report.mjs';
import { loadPricing } from './pricing.mjs';

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const usd = (n) => `$${(n || 0).toFixed(2)}`;
const usd0 = (n) => `$${Math.round(n || 0)}`;
const toks = (n) => {
  n = n || 0;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} Mrd`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} Mio`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
};
const pctOf = (part, whole) => `${Math.round((100 * (part || 0)) / Math.max(1, whole || 1))} %`;
const deDate = (iso) => {
  const [y, m, d] = String(iso).split('-');
  return `${d}.${m}.`;
};

/* ---------- SVG-Bausteine ---------- */

const CHART_W = 920;

/**
 * Gestapelte Saeulen. 2px Luecke zwischen Segmenten und zwischen Saeulen,
 * 4px gerundete Datenenden am oberen Segment.
 */
function stackedBars({ days, series, values, height = 230, yLabel, fmt = usd, unitLabel = '', extra = null, extraFmt = (v) => `${toks(v)} Tokens` }) {
  const padL = 52;
  const padR = 12;
  const padT = 14;
  const padB = 34;
  const plotW = CHART_W - padL - padR;
  const plotH = height - padT - padB;

  const totals = days.map((d) => series.reduce((a, s) => a + (values[s.key]?.[d] || 0), 0));
  const max = Math.max(...totals, 0) || 1;
  const niceMax = niceCeil(max);

  const step = plotW / Math.max(1, days.length);
  const bw = Math.max(3, Math.min(26, step - 2));

  const y = (v) => padT + plotH - (v / niceMax) * plotH;

  let out = '';

  // Gridlines + Y-Achse
  const ticks = 4;
  for (let i = 0; i <= ticks; i++) {
    const v = (niceMax / ticks) * i;
    const yy = y(v);
    out += `<line class="grid" x1="${padL}" y1="${yy.toFixed(1)}" x2="${CHART_W - padR}" y2="${yy.toFixed(1)}"/>`;
    out += `<text class="tick" x="${padL - 8}" y="${(yy + 4).toFixed(1)}" text-anchor="end">${esc(fmt(v))}</text>`;
  }

  // Saeulen
  days.forEach((d, i) => {
    const x = padL + i * step + (step - bw) / 2;
    let acc = 0;
    const segs = [];
    for (const s of series) {
      const v = values[s.key]?.[d] || 0;
      if (v <= 0) continue;
      segs.push({ s, v, from: acc });
      acc += v;
    }
    segs.forEach((seg, idx) => {
      const isTop = idx === segs.length - 1;
      const y0 = y(seg.from + seg.v);
      const y1 = y(seg.from);
      // 2px Surface-Gap zwischen Segmenten
      const h = Math.max(1, y1 - y0 - (idx > 0 ? 2 : 0));
      const r = isTop ? Math.min(4, h / 2, bw / 2) : 0;
      const ex = extra?.[seg.s.key]?.[d];
      const tip =
        `${deDate(d)} · ${seg.s.label}: ${fmt(seg.v)}${unitLabel}` +
        (ex ? ` · ${extraFmt(ex)}` : '');
      out +=
        `<rect class="seg" x="${x.toFixed(1)}" y="${y0.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" ` +
        `rx="${r.toFixed(1)}" fill="var(${seg.s.varName})" data-tip="${esc(tip)}"/>`;
    });
    // X-Labels ausgeduennt
    const everyN = Math.ceil(days.length / 14);
    if (i % everyN === 0) {
      out += `<text class="tick" x="${(x + bw / 2).toFixed(1)}" y="${height - 12}" text-anchor="middle">${esc(deDate(d))}</text>`;
    }
  });

  // Basislinie
  out += `<line class="axis" x1="${padL}" y1="${y(0).toFixed(1)}" x2="${CHART_W - padR}" y2="${y(0).toFixed(1)}"/>`;
  if (yLabel) {
    out += `<text class="axis-label" x="4" y="${padT - 2}">${esc(yLabel)}</text>`;
  }

  return `<svg class="chart" viewBox="0 0 ${CHART_W} ${height}" role="img" preserveAspectRatio="xMidYMid meet">${out}</svg>`;
}

/**
 * Horizontale Balken mit direkten Labels (Reliefregel fuer kontrastarme Slots).
 * Zeigt Kosten UND Tokenmenge, damit ein $-Wert immer in Tokens einzuordnen ist.
 */
function hBars({ rows, valueKey = 'usd', labelKey = 'key', fmt = usd, varName = '--series-1', maxRows = 12 }) {
  const data = rows.slice(0, maxRows);
  const max = Math.max(...data.map((r) => r[valueKey]), 0) || 1;
  const rowH = 26;
  const height = data.length * rowH + 8;
  const labelW = 286;
  const valueW = 74;
  const tokW = 96;
  const plotW = CHART_W - labelW - valueW - tokW - 12;

  let out = '';
  data.forEach((r, i) => {
    const yy = i * rowH + 4;
    const w = Math.max(2, (r[valueKey] / max) * plotW);
    const label = String(r[labelKey]);
    const tk = r.tok_total || 0;
    out += `<text class="row-label" x="0" y="${yy + 16}">${esc(trunc(label, 42))}</text>`;
    out +=
      `<rect class="seg" x="${labelW}" y="${yy + 5}" width="${w.toFixed(1)}" height="14" rx="4" ` +
      `fill="var(${varName})" data-tip="${esc(
        `${label}: ${fmt(r[valueKey])} · ${toks(tk)} Tokens` +
          (r.tok_output ? ` (${toks(r.tok_output)} Output)` : '')
      )}"/>`;
    out += `<text class="row-value" x="${labelW + plotW + valueW}" y="${yy + 16}" text-anchor="end">${esc(fmt(r[valueKey]))}</text>`;
    out += `<text class="row-sub" x="${labelW + plotW + valueW + tokW}" y="${yy + 16}" text-anchor="end">${esc(toks(tk))} Tok</text>`;
  });
  return `<svg class="chart" viewBox="0 0 ${CHART_W} ${height}" role="img" preserveAspectRatio="xMidYMid meet">${out}</svg>`;
}

/** Heatmap Wochentag x Stunde, sequentielle Blau-Rampe. */
function heatmap(cells) {
  const RAMP = ['--seq-100', '--seq-200', '--seq-300', '--seq-400', '--seq-500', '--seq-600', '--seq-700'];
  const DOW = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
  const grid = new Map();
  let max = 0;
  for (const c of cells) {
    grid.set(`${c.dow}:${c.hour}`, c.usd);
    max = Math.max(max, c.usd);
  }
  const cw = 34;
  const ch = 24;
  const padL = 34;
  const padT = 18;
  const height = padT + 7 * ch + 8;
  let out = '';

  for (let h = 0; h < 24; h += 2) {
    out += `<text class="tick" x="${padL + h * cw + cw / 2}" y="${padT - 6}" text-anchor="middle">${h}</text>`;
  }
  for (let d = 0; d < 7; d++) {
    out += `<text class="tick" x="${padL - 8}" y="${padT + d * ch + 16}" text-anchor="end">${DOW[d]}</text>`;
    for (let h = 0; h < 24; h++) {
      const v = grid.get(`${d}:${h}`) || 0;
      const x = padL + h * cw;
      const yy = padT + d * ch;
      if (v <= 0) {
        out += `<rect class="cell-empty" x="${x + 1}" y="${yy + 1}" width="${cw - 2}" height="${ch - 2}" rx="3"/>`;
      } else {
        const idx = Math.min(RAMP.length - 1, Math.floor((v / max) * (RAMP.length - 1) + 0.5));
        out +=
          `<rect class="seg" x="${x + 1}" y="${yy + 1}" width="${cw - 2}" height="${ch - 2}" rx="3" ` +
          `fill="var(${RAMP[idx]})" data-tip="${esc(`${DOW[d]} ${h}:00 — ${usd(v)}`)}"/>`;
      }
    }
  }
  const w = padL + 24 * cw + 8;
  return `<svg class="chart" viewBox="0 0 ${w} ${height}" role="img" preserveAspectRatio="xMidYMid meet">${out}</svg>`;
}

function trunc(s, n) {
  s = String(s ?? '');
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}

function niceCeil(v) {
  if (v <= 0) return 1;
  const mag = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 7.5, 10]) {
    if (v <= m * mag) return m * mag;
  }
  return 10 * mag;
}

function legend(series) {
  if (series.length < 2) return '';
  return `<div class="legend">${series
    .map(
      (s) =>
        `<span class="lg"><span class="sw" style="background:var(${s.varName})"></span>${esc(s.label)}</span>`
    )
    .join('')}</div>`;
}

function dayRange(from, to) {
  const out = [];
  const d = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (d <= end) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/* ---------- Seite ---------- */

export function buildDashboard(db, opts = {}) {
  const { since = 'all' } = opts;
  const s = summary(db, { since });
  if (!s || !s.requests) {
    return `<h1>Claude Token Monitor</h1><p>Keine Daten. Erst <code>ctm ingest</code> laufen lassen.</p>`;
  }

  const pricing = loadPricing();
  const q = quotaReport(db, { since });
  const daily = dailySeries(db, { since });
  const resid = residualSeries(db, { since });
  const heat = hourHeatmap(db, { since });
  const projects = byDimension(db, 'project', { since });
  const models = byDimension(db, 'model', { since });
  const sessions = topSessions(db, { since, limit: 15 });
  const cache = cacheReport(db, { since });
  const otel = otelCoverage(db, { since });
  const skills = otel.matched > 0 ? byDimension(db, 'skill', { since }) : [];
  const mcps = otel.matched > 0 ? byDimension(db, 'mcp', { since }) : [];
  const agents = otel.matched > 0 ? byDimension(db, 'agent', { since }) : [];

  // --- Kosten pro Tag ---
  const costSeries = [
    { key: 'claude_code', label: 'Claude Code', varName: '--series-1' },
    { key: 'cowork', label: 'Cowork', varName: '--series-2' },
  ];
  const costValues = { claude_code: {}, cowork: {} };
  const costToks = { claude_code: {}, cowork: {} };
  for (const r of daily) {
    if (costValues[r.surface]) {
      costValues[r.surface][r.day] = r.usd;
      costToks[r.surface][r.day] = r.toks;
    }
  }
  const allDays = daily.map((r) => r.day).sort();
  const days = allDays.length ? dayRange(allDays[0], allDays[allDays.length - 1]) : [];

  // --- Quota pro Tag ---
  const ppSeries = [
    { key: 'claude_code', label: 'Claude Code', varName: '--series-1' },
    { key: 'cowork', label: 'Cowork', varName: '--series-2' },
    { key: 'chat_design', label: 'claude.ai Chat / Design (Residual)', varName: '--series-3' },
    { key: 'mixed', label: 'Code + Cowork gleichzeitig', varName: '--muted-fill' },
  ];
  const ppValues = { claude_code: {}, cowork: {}, chat_design: {}, mixed: {} };
  const unknownDays = new Set();
  for (const r of resid) {
    if (r.attributed === 'unknown') {
      if (r.intervals > 0) unknownDays.add(r.day);
      continue;
    }
    if (ppValues[r.attributed]) ppValues[r.attributed][r.day] = r.pp;
  }
  const ppDays = resid.map((r) => r.day).sort();
  const qDays = ppDays.length ? dayRange(ppDays[0], ppDays[ppDays.length - 1]) : [];

  // --- Kennzahlen ---
  const cacheWrites = s.tok_w1h + s.tok_w5m;
  const cacheHit = s.tok_cache_read / Math.max(1, s.tok_cache_read + cacheWrites);
  const share1h = s.tok_w1h / Math.max(1, cacheWrites);
  // Mehrpreis 1h gegenueber 5m: (2.0 - 1.25) = 0.75 x Basispreis je Token.
  const m = pricing.multipliers;
  let extra1h = 0;
  for (const r of cache.rows) {
    const p = pricing.calibrated?.[r.model] || pricing.models?.[r.model];
    if (!p) continue;
    extra1h += (r.w1h * p.input * (m.cacheWrite1h - m.cacheWrite5m)) / 1e6;
  }

  const fh = q.latest?.five_hour_pct ?? null;
  const sd = q.latest?.seven_day_pct ?? null;
  const resetsAt = q.rateLimit?.resetsAt ? q.rateLimit.resetsAt * 1000 : null;
  const chatPp = q.split.find((r) => r.key === 'chat_design')?.pp || 0;
  const chatUsdEst = q.ppPerUsd > 0 ? chatPp / q.ppPerUsd : null;

  const quotaTile = (label, value, hint) => {
    if (value === null) {
      return tile(label, '–', 'keine Daten', null);
    }
    const status = value >= 90 ? 'critical' : value >= 75 ? 'warning' : 'ok';
    return `<div class="tile">
      <div class="tile-label">${esc(label)}</div>
      <div class="tile-value">${value}<span class="unit">%</span></div>
      <div class="meter"><div class="meter-fill ${status}" style="width:${Math.min(100, value)}%"></div></div>
      <div class="tile-hint">${esc(hint)}</div>
    </div>`;
  };

  const tile = (label, value, hint, extra) => `<div class="tile">
      <div class="tile-label">${esc(label)}</div>
      <div class="tile-value">${esc(value)}</div>
      ${extra ? `<div class="tile-extra">${esc(extra)}</div>` : '<div class="tile-extra"></div>'}
      <div class="tile-hint">${esc(hint)}</div>
    </div>`;

  const sessionRows = sessions
    .map(
      (r) => `<tr>
      <td class="num">${esc(usd(r.usd))}</td>
      <td>${esc(trunc(r.title, 52))}</td>
      <td><span class="pill ${r.surface}">${r.surface === 'cowork' ? 'Cowork' : 'Code'}</span></td>
      <td>${esc(r.origin === 'scheduled' ? 'automatisch' : r.origin === 'human' ? 'interaktiv' : '–')}</td>
      <td class="num">${esc(String(r.requests))}</td>
      <td class="num">${esc(toks(r.toks))}</td>
      <td class="num">${esc(new Date(r.last_ts).toLocaleDateString('de-DE'))}</td>
    </tr>`
    )
    .join('');

  const modelRows = cache.rows
    .map((r) => {
      const w = r.w1h + r.w5m;
      return `<tr>
        <td>${esc(r.model)}</td>
        <td class="num">${esc(toks(r.cr))}</td>
        <td class="num">${esc(toks(w))}</td>
        <td class="num">${w > 0 ? `${(r.cr / w).toFixed(1)}:1` : '–'}</td>
        <td class="num">${w > 0 ? `${Math.round((r.w1h / w) * 100)}%` : '–'}</td>
        <td class="num">${esc(usd(r.usd))}</td>
      </tr>`;
    })
    .join('');

  const verifiedModels = Object.entries(pricing.models || {})
    .filter(([, v]) => v.source === 'ground-truth')
    .map(([k]) => k);

  return `
<h1>Claude Token Monitor</h1>
<p class="sub">${esc(new Date(s.first_ts).toLocaleDateString('de-DE'))} – ${esc(
    new Date(s.last_ts).toLocaleDateString('de-DE')
  )} · ${s.requests.toLocaleString('de-DE')} Requests · ${s.sessions} Sessions${
    opts.live
      ? ` · <span class="live"><span id="livedot" class="dot"></span>live, Stand <span id="livestamp">–</span></span>`
      : ` · erzeugt ${esc(new Date().toLocaleString('de-DE'))}`
  }</p>

<div class="tiles">
  ${quotaTile(
    '5-Stunden-Fenster',
    fh,
    resetsAt ? `Reset ${new Date(resetsAt).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}` : 'Plan-Quota'
  )}
  ${quotaTile('7-Tage-Fenster', sd, 'Wochenlimit')}
  ${tile('API-Äquivalent', usd0(s.usd), 'was dieser Verbrauch über die API gekostet hätte', `${toks(s.tok_total)} Tokens`)}
  ${tile('Cache-Trefferquote', `${Math.round(cacheHit * 100)}%`, `${Math.round(share1h * 100)}% der Writes sind 1h-Cache`, `Read ${toks(s.tok_cache_read)}`)}
</div>

<section>
  <h2>Tokens</h2>
  <p class="note">
    Woraus sich die Kosten zusammensetzen. Output ist am teuersten (5× Input-Preis),
    Cache-Read am günstigsten (0,1×) – deshalb dominiert Cache-Read die Menge, aber nicht den Preis.
  </p>
  <div class="tiles small">
    ${tile('Input', toks(s.tok_in), `${pctOf(s.tok_in, s.tok_total)} der Tokens`, '1× Basispreis')}
    ${tile('Output', toks(s.tok_out), `${pctOf(s.tok_out, s.tok_total)} der Tokens`, '5× Basispreis')}
    ${tile('Cache-Read', toks(s.tok_cache_read), `${pctOf(s.tok_cache_read, s.tok_total)} der Tokens`, '0,1× Basispreis')}
    ${tile('Cache-Write', toks(cacheWrites), `${pctOf(cacheWrites, s.tok_total)} der Tokens`, '2× (1h) bzw. 1,25× (5m)')}
  </div>
</section>

<section>
  <h2>Kosten pro Tag</h2>
  <p class="note">API-Äquivalent, gestapelt nach Oberfläche.</p>
  ${legend(costSeries)}
  ${days.length ? stackedBars({ days, series: costSeries, values: costValues, extra: costToks }) : '<p class="note">Keine Daten.</p>'}
</section>

<section>
  <h2>Plan-Quota: wohin die Prozentpunkte gehen</h2>
  <p class="note">
    Die Quota zählt org-weit über <em>alle</em> Oberflächen. Was zeitlich nicht auf lokale
    Code-/Cowork-Requests zurückführbar ist, lief in claude.ai-Chat oder Design – das ist die
    dritte Spur. Einheit sind Quota-Prozentpunkte, keine Tokens: Quota-% ist nicht linear in Tokens.
  </p>
  ${legend(ppSeries)}
  ${qDays.length ? stackedBars({ days: qDays, series: ppSeries, values: ppValues, yLabel: 'pp', fmt: (v) => String(Math.round(v)), unitLabel: ' pp' }) : '<p class="note">Keine Quota-Daten.</p>'}
  ${
    unknownDays.size
      ? `<p class="warn">An ${unknownDays.size} Tag(en) gibt es Messlücken (Desktop-App war zu). In diesen Fenstern ist keine Aussage möglich – weder lokal noch Chat.</p>`
      : ''
  }
  ${
    chatUsdEst !== null
      ? `<p class="note"><strong>Hochrechnung:</strong> ${Math.round(chatPp)} pp Chat/Design entsprechen grob
         ${esc(usd0(chatUsdEst))} API-Äquivalent (Faktor ${q.ppPerUsd.toFixed(2)} pp/$, gefittet aus rein lokalen
         Intervallen). Schätzwert, kein Messwert.</p>`
      : ''
  }
</section>

<section>
  <h2>Wohin der Verbrauch geht</h2>
  <p class="note">Projekt bei Claude Code, Session-Titel bei Cowork.</p>
  ${hBars({ rows: projects, maxRows: 12 })}
</section>

<section>
  <h2>Modelle</h2>
  ${hBars({ rows: models, varName: '--series-2', maxRows: 8 })}
</section>

<section>
  <h2>Skills, Agenten und MCP-Server</h2>
  ${
    otel.matched > 0
      ? `<p class="note">
           Aus OpenTelemetry-Events. Abdeckung: ${otel.matched} von ${otel.total} Requests
           (${Math.round(otel.share * 100)} %) – erfasst wird erst ab Aktivierung des Receivers,
           rückwirkend geht nicht. Nur Claude Code, nicht Cowork.
         </p>
         <h3>Nach Skill</h3>
         ${hBars({ rows: skills, maxRows: 10 })}
         <h3>Nach MCP-Server</h3>
         ${hBars({ rows: mcps, varName: '--series-3', maxRows: 8 })}
         <h3>Nach Agent</h3>
         ${hBars({ rows: agents, varName: '--series-2', maxRows: 8 })}`
      : `<p class="note">
           Noch keine OpenTelemetry-Daten. Die Transkripte enthalten keine Skill-, Agent- oder
           MCP-Zuordnung – die gibt es nur über das Event <code>claude_code.api_request</code>.
         </p>
         <p class="note">Einschalten:</p>
         <pre class="cmd">ctm otel-setup --write   # env-Block in ~/.claude/settings.json
ctm otel                 # Receiver starten, dann Claude Code neu starten</pre>
         <p class="note">
           Erfasst wird ab Aktivierung und nur für Claude Code. Cowork läuft in einer VM,
           die diese Konfiguration nicht erbt.
         </p>`
  }
</section>

<section>
  <h2>Wann verbraucht wird</h2>
  <p class="note">Kosten je Wochentag und Stunde (lokale Zeit). Dunkler = teurer.</p>
  ${heatmap(heat)}
</section>

<section>
  <h2>Cache-Effizienz</h2>
  <p class="note">
    Ein hoher Read:Write-Wert ist gut – der Kontext wird wiederverwendet statt neu aufgebaut.
    1h-Cache kostet das Doppelte des Basispreises, 5m nur das 1,25-fache.
  </p>
  <div class="tiles small">
    ${tile('Read : Write', cacheWrites > 0 ? `${(s.tok_cache_read / cacheWrites).toFixed(1)}:1` : '–', 'Wiederverwendung des Kontexts', '')}
    ${tile('1h-Cache-Anteil', `${Math.round(share1h * 100)}%`, 'der Cache-Writes', '')}
    ${tile('Mehrpreis 1h vs 5m', usd(extra1h), 'hypothetische Ersparnis bei 5m-Cache', '')}
    ${tile('Compactions', String(cache.compactions), 'Kontext-Neuaufbauten (nur Cowork erfasst)', '')}
  </div>
  <div class="table-wrap">
    <table>
      <thead><tr><th>Modell</th><th class="num">Cache-Read</th><th class="num">Cache-Write</th><th class="num">Read:Write</th><th class="num">1h-Anteil</th><th class="num">Kosten</th></tr></thead>
      <tbody>${modelRows}</tbody>
    </table>
  </div>
</section>

<section>
  <h2>Top-Sessions</h2>
  <div class="table-wrap">
    <table>
      <thead><tr><th class="num">Kosten</th><th>Titel</th><th>Oberfläche</th><th>Herkunft</th><th class="num">Req</th><th class="num">Tokens</th><th class="num">Zuletzt</th></tr></thead>
      <tbody>${sessionRows}</tbody>
    </table>
  </div>
</section>

<section class="method">
  <h2>Wie diese Zahlen entstehen</h2>
  <ul>
    <li><strong>Deduplizierung:</strong> Transkripte hängen dieselbe Assistant-Message mehrfach an.
        Ohne Dedup über <code>requestId + messageId</code> wären die Output-Tokens über 100 % zu hoch.</li>
    <li><strong>Preise:</strong> gegen Anthropics eigene <code>total_cost_usd</code>-Angaben aus den
        Cowork-Audit-Logs verifiziert – exakt 0,00 % Abweichung für
        ${esc(verifiedModels.join(', '))}. Records vor dem
        ${esc(pricing._groundTruthFrom || '–')} nutzen eine andere Preisbasis der damaligen CLI und
        sind vom Abgleich ausgenommen; ihre Kosten werden mit heutigen Preisen gerechnet.</li>
    <li><strong>Cache:</strong> 1h- und 5m-Writes werden getrennt bepreist (2,0× bzw. 1,25× Basispreis).</li>
    <li><strong>Kosten sind API-Äquivalent</strong>, keine Rechnung – im Abo zahlst du die Pauschale.</li>
    <li><strong>Chat/Design</strong> liefern clientseitig keine Token-Daten. Sie erscheinen nur als
        Quota-Residual; Verbrauch über Mobile oder einen zweiten Rechner fällt in dieselbe Spur.</li>
  </ul>
</section>

`;
}

export const DASHBOARD_CSS = `
:root{
  color-scheme: light;
  --page:#f9f9f7; --surface:#fcfcfb;
  --ink:#0b0b0b; --ink-2:#52514e; --muted:#898781;
  --grid:#e1e0d9; --axis:#c3c2b7; --border:rgba(11,11,11,0.10);
  --series-1:#2a78d6; --series-2:#eb6834; --series-3:#1baf7a;
  --muted-fill:#c3c2b7;
  --seq-100:#cde2fb; --seq-200:#9ec5f4; --seq-300:#6da7ec; --seq-400:#3987e5;
  --seq-500:#256abf; --seq-600:#184f95; --seq-700:#0d366b;
  --good:#0ca30c; --warning:#fab219; --critical:#d03b3b;
}
@media (prefers-color-scheme: dark){
  :root:where(:not([data-theme="light"])){
    color-scheme: dark;
    --page:#0d0d0d; --surface:#1a1a19;
    --ink:#ffffff; --ink-2:#c3c2b7; --muted:#898781;
    --grid:#2c2c2a; --axis:#383835; --border:rgba(255,255,255,0.10);
    --series-1:#3987e5; --series-2:#d95926; --series-3:#199e70;
    --muted-fill:#383835;
    --seq-100:#184f95; --seq-200:#256abf; --seq-300:#2a78d6; --seq-400:#3987e5;
    --seq-500:#5598e7; --seq-600:#86b6ef; --seq-700:#cde2fb;
  }
}
:root[data-theme="dark"]{
  color-scheme: dark;
  --page:#0d0d0d; --surface:#1a1a19;
  --ink:#ffffff; --ink-2:#c3c2b7; --muted:#898781;
  --grid:#2c2c2a; --axis:#383835; --border:rgba(255,255,255,0.10);
  --series-1:#3987e5; --series-2:#d95926; --series-3:#199e70;
  --muted-fill:#383835;
  --seq-100:#184f95; --seq-200:#256abf; --seq-300:#2a78d6; --seq-400:#3987e5;
  --seq-500:#5598e7; --seq-600:#86b6ef; --seq-700:#cde2fb;
}

*{box-sizing:border-box}
body{
  margin:0; padding:28px 20px 64px;
  background:var(--page); color:var(--ink);
  font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;
  overflow-x:hidden;
}
h1{font-size:26px; margin:0 0 4px; letter-spacing:-0.01em}
h2{font-size:17px; margin:0 0 6px; letter-spacing:-0.005em}
.sub{color:var(--ink-2); margin:0 0 24px; font-size:13px}
.live{display:inline-flex; align-items:center; gap:6px}
.dot{
  width:7px; height:7px; border-radius:50%; background:var(--good);
  box-shadow:0 0 0 3px color-mix(in srgb, var(--good) 22%, transparent);
}
.dot.stale{background:var(--warning); box-shadow:0 0 0 3px color-mix(in srgb, var(--warning) 22%, transparent)}
@media (prefers-reduced-motion: no-preference){
  .dot{animation:pulse 2.4s ease-in-out infinite}
  @keyframes pulse{0%,100%{opacity:1}50%{opacity:.45}}
}
section{
  max-width:1000px; margin:0 auto 26px; padding:18px 20px 20px;
  background:var(--surface); border:1px solid var(--border); border-radius:12px;
}
.note{color:var(--ink-2); font-size:13px; margin:0 0 12px; max-width:78ch}
.note em{font-style:italic}
.warn{
  color:var(--ink-2); font-size:13px; margin:10px 0 0; padding:8px 10px;
  border-left:3px solid var(--warning); background:color-mix(in srgb, var(--warning) 8%, transparent);
  border-radius:0 6px 6px 0;
}
.method{max-width:1000px}
.method ul{margin:0; padding-left:20px; color:var(--ink-2); font-size:13px}
.method li{margin-bottom:7px}
code{font-family:ui-monospace,Consolas,monospace; font-size:0.92em; background:var(--grid); padding:1px 4px; border-radius:3px}
h3{font-size:13px; margin:18px 0 6px; color:var(--ink-2); font-weight:600}
pre.cmd{
  font-family:ui-monospace,Consolas,monospace; font-size:12.5px; margin:0 0 12px;
  background:var(--page); border:1px solid var(--border); border-radius:8px;
  padding:10px 12px; overflow-x:auto; color:var(--ink-2);
}

.tiles{
  max-width:1000px; margin:0 auto 26px;
  display:grid; grid-template-columns:repeat(auto-fit,minmax(190px,1fr)); gap:12px;
}
.tiles.small{margin-bottom:16px}
.tile{
  background:var(--surface); border:1px solid var(--border); border-radius:12px; padding:14px 16px;
}
.tile-label{font-size:12px; color:var(--muted); text-transform:uppercase; letter-spacing:.04em}
.tile-value{font-size:30px; font-weight:600; line-height:1.15; margin-top:4px}
.tile-value .unit{font-size:17px; font-weight:500; color:var(--ink-2); margin-left:2px}
.tile-extra{font-size:12px; color:var(--ink-2); min-height:16px}
.tile-hint{font-size:12px; color:var(--muted); margin-top:6px}
.meter{height:6px; background:var(--grid); border-radius:3px; overflow:hidden; margin:8px 0 4px}
.meter-fill{height:100%; border-radius:3px; background:var(--series-1)}
.meter-fill.warning{background:var(--warning)}
.meter-fill.critical{background:var(--critical)}

.legend{display:flex; flex-wrap:wrap; gap:14px; margin:0 0 10px; font-size:12px; color:var(--ink-2)}
.lg{display:inline-flex; align-items:center; gap:6px}
.sw{width:10px; height:10px; border-radius:3px; display:inline-block}

.chart{width:100%; height:auto; display:block; overflow:visible}
.grid{stroke:var(--grid); stroke-width:1}
.axis{stroke:var(--axis); stroke-width:1}
.tick{fill:var(--muted); font-size:11px; font-variant-numeric:tabular-nums}
.axis-label{fill:var(--muted); font-size:11px}
.row-label{fill:var(--ink); font-size:12.5px}
.row-value{fill:var(--ink-2); font-size:12.5px; font-variant-numeric:tabular-nums}
.row-sub{fill:var(--muted); font-size:12px; font-variant-numeric:tabular-nums}
.seg{transition:opacity .1s}
.seg:hover{opacity:.75}
.cell-empty{fill:var(--grid); opacity:.5}

.table-wrap{overflow-x:auto; margin-top:12px}
table{border-collapse:collapse; width:100%; font-size:13px; min-width:560px}
th{
  text-align:left; font-weight:600; color:var(--ink-2); font-size:12px;
  padding:6px 10px 6px 0; border-bottom:1px solid var(--axis); white-space:nowrap;
}
td{padding:6px 10px 6px 0; border-bottom:1px solid var(--grid)}
td.num,th.num{text-align:right; font-variant-numeric:tabular-nums; white-space:nowrap}
tbody tr:hover{background:color-mix(in srgb, var(--series-1) 6%, transparent)}
.pill{
  display:inline-block; font-size:11px; padding:1px 7px; border-radius:9px;
  border:1px solid var(--border); color:var(--ink-2); white-space:nowrap;
}
.pill.cowork{border-color:var(--series-2); color:var(--series-2)}
.pill.claude_code{border-color:var(--series-1); color:var(--series-1)}

#tip{
  position:fixed; left:0; top:0; z-index:50; pointer-events:none; opacity:0;
  background:var(--ink); color:var(--page); font-size:12px; padding:5px 8px;
  border-radius:6px; white-space:nowrap; transition:opacity .1s;
  font-variant-numeric:tabular-nums;
}
#tip.on{opacity:1}

@media (max-width:600px){
  body{padding:18px 12px 48px}
  section{padding:14px 12px 16px; border-radius:10px}
  .tile-value{font-size:25px}
}
`;

/**
 * Vollstaendige HTML-Seite.
 *
 * Der Inhalt liegt in #app, der Tooltip-Knoten bewusst DANEBEN: beim
 * Live-Austausch wird nur #app ersetzt, damit die einmal registrierten
 * Handler nicht auf entfernte Knoten zeigen.
 */
export function buildDashboardPage(db, opts = {}) {
  const { live = false, version = 0, intervalMs = 300000 } = opts;
  const body = buildDashboard(db, opts);

  // Der Browser fragt oefter nach als der Server nachlaedt, damit neue Daten
  // nicht bis zu zwei Serverzyklen liegenbleiben. Die Antwort ist ein paar
  // Byte JSON - das faellt nicht ins Gewicht.
  const pollMs = Math.min(180000, Math.max(30000, Math.round(intervalMs / 2)));

  const liveScript = live
    ? `
  var VERSION = ${JSON.stringify(String(version))};
  var app = document.getElementById('app');
  var dot = document.getElementById('livedot');

  function stamp(){
    var el = document.getElementById('livestamp');
    if(el) el.textContent = new Date().toLocaleTimeString('de-DE',{hour:'2-digit',minute:'2-digit'});
  }
  stamp();

  async function poll(){
    try {
      var st = await (await fetch('/api/state',{cache:'no-store'})).json();
      if(String(st.version) === VERSION){ if(dot) dot.classList.remove('stale'); return; }
      var html = await (await fetch('/',{cache:'no-store'})).text();
      var doc = new DOMParser().parseFromString(html,'text/html');
      var fresh = doc.getElementById('app');
      if(!fresh) return;
      // Scrollposition bleibt erhalten, weil nur der Inhalt getauscht wird.
      app.innerHTML = fresh.innerHTML;
      VERSION = fresh.getAttribute('data-version') || String(st.version);
      if(dot) dot.classList.remove('stale');
      stamp();
    } catch(e){
      if(dot) dot.classList.add('stale');
    }
  }
  setInterval(function(){ if(!document.hidden) poll(); }, ${pollMs});
  document.addEventListener('visibilitychange', function(){ if(!document.hidden) poll(); });
`
    : '';

  return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Claude Token Monitor</title>
<style>${DASHBOARD_CSS}</style>
</head>
<body>
<div id="app" data-version="${esc(String(version))}">
${body}
</div>
<div id="tip" role="tooltip"></div>
<script>
(function(){
  function tipEl(){ return document.getElementById('tip'); }
  document.addEventListener('mouseover', function(e){
    var tip = tipEl(); if(!tip) return;
    var t = e.target.closest && e.target.closest('[data-tip]');
    if(!t){ tip.classList.remove('on'); return; }
    tip.textContent = t.getAttribute('data-tip');
    tip.classList.add('on');
  });
  document.addEventListener('mousemove', function(e){
    var tip = tipEl();
    if(!tip || !tip.classList.contains('on')) return;
    var pad = 14;
    var x = e.clientX + pad, y = e.clientY + pad;
    var r = tip.getBoundingClientRect();
    if(x + r.width > window.innerWidth) x = e.clientX - r.width - pad;
    if(y + r.height > window.innerHeight) y = e.clientY - r.height - pad;
    tip.style.left = x + 'px';
    tip.style.top = y + 'px';
  });
  document.addEventListener('mouseleave', function(){
    var tip = tipEl(); if(tip) tip.classList.remove('on');
  });
${liveScript}
})();
</script>
</body>
</html>
`;
}
