#!/usr/bin/env node
// CTM - Claude Token Monitor. Lokales Usage-Monitoring ohne Dependencies.

import { runIngest } from '../src/ingest.mjs';
import { openDb, DEFAULT_DB } from '../src/store.mjs';
import { verifyPricing, calibratePricing, recost } from '../src/verify.mjs';
import {
  byDimension,
  byTool,
  summary,
  cacheReport,
  quotaReport,
  topSessions,
  dimensionNames,
  dimensionNeedsOtel,
  otelCoverage,
} from '../src/report.mjs';
import { startOtelReceiver } from '../src/otelReceiver.mjs';
import { otelEnv, applySettings, removeSettings, currentStatus, SETTINGS_FILE } from '../src/otelSetup.mjs';
import { installTask, removeTask, runTaskNow, taskStatus, TASKS, LOG_DIR } from '../src/autostart.mjs';
import * as F from '../src/fmt.mjs';
import { buildDashboardPage } from '../src/dashboard.mjs';
import { startDashboardServer } from '../src/dashboardServer.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const cmd = argv[0] || 'help';

function flag(name, fallback = undefined) {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = argv[i + 1];
  if (next === undefined || next.startsWith('--')) return true;
  return next;
}
const has = (name) => argv.includes(`--${name}`);

const usd = (n) => `$${n.toFixed(2)}`;
const pct = (n) => `${(n * 100).toFixed(2)}%`;

/**
 * Logger fuer den Hintergrundbetrieb: ohne --log wie bisher auf die Konsole,
 * mit --log in eine Datei mit Zeitstempel. Die Datei wird bei 2 MB rotiert,
 * damit sie nicht unbegrenzt waechst.
 */
function makeLog(file) {
  if (!file || file === true) return console.log;
  const target = String(file);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  } catch {
    return console.log;
  }
  return (...args) => {
    const line = `[${new Date().toISOString().replace('T', ' ').slice(0, 19)}] ${args.join(' ')}\n`;
    try {
      if (fs.existsSync(target) && fs.statSync(target).size > 2 * 1024 * 1024) {
        fs.renameSync(target, `${target}.1`);
      }
      fs.appendFileSync(target, line);
    } catch {
      /* Logging darf nie der Grund fuer einen Absturz sein */
    }
  };
}

function cmdIngest() {
  const t0 = Date.now();
  console.log('Ingest laeuft ...');
  const res = runIngest({ log: console.log });
  console.log(`Fertig in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  const unpriced = res.transcripts?.unpricedModels;
  if (unpriced && unpriced.size) {
    console.log('\nModelle ohne Preis (fallen mit $0 in die Bilanz):');
    for (const [m, n] of unpriced) console.log(`  ${m}  (${n} Requests)`);
    console.log('  -> "ctm calibrate" versucht, sie aus Ground-Truth-Daten zu fitten.');
  }
}

function cmdVerify() {
  const db = openDb(flag('db', DEFAULT_DB));
  const { results, pass, multiModel, preCutoff, cutoff, totalTurns, tolerance, minSamples } =
    verifyPricing(db);

  console.log('Preis-Kalibrierung gegen Anthropics eigene Kostenangaben');
  console.log(`Grundlage: ${totalTurns} Turn-Records aus Cowork-Audit-Logs`);
  console.log(`  - ${multiModel} Mehr-Modell-Turns ausgelassen (Cache-Split nicht zuordenbar)`);
  if (preCutoff) {
    const d = new Date(cutoff).toISOString().slice(0, 10);
    console.log(`  - ${preCutoff} Records vor ${d} ausgelassen (aeltere CLI, andere Preisbasis)`);
  }
  console.log('');

  const pad = (s, n) => String(s).padEnd(n);
  console.log(
    `${pad('Modell', 30)} ${pad('n', 5)} ${pad('gemeldet', 11)} ${pad('berechnet', 11)} ${pad('Delta', 9)} Status`
  );
  console.log('-'.repeat(84));
  for (const r of results) {
    const delta = r.deltaPct === null ? '-' : pct(r.deltaPct);
    const gate = r.gated ? '' : ' (unter Gate)';
    console.log(
      `${pad(r.model, 30)} ${pad(r.n, 5)} ${pad(usd(r.reportedUsd), 11)} ${pad(usd(r.computedUsd), 11)} ` +
        `${pad(delta, 9)} ${r.status}${gate}`
    );
  }
  console.log('-'.repeat(84));
  console.log(
    `\nGate: Abweichung <= ${pct(tolerance)} fuer jedes Modell mit >= ${minSamples} Records`
  );
  console.log(pass ? 'GATE BESTANDEN' : 'GATE NICHT BESTANDEN');
  db.close();
  if (!pass) process.exitCode = 1;
}

function cmdCalibrate() {
  const db = openDb(flag('db', DEFAULT_DB));
  const { changes } = calibratePricing(db, { force: has('force') });
  if (!changes.length) {
    console.log('Keine Kalibrierung noetig - alle Modelle mit Ground Truth passen bereits.');
  } else {
    console.log('Kalibriert (Least-Squares gegen total_cost_usd):');
    for (const c of changes) {
      const from = c.from ? `${c.from.input}/${c.from.output}` : 'unbekannt';
      console.log(
        `  ${c.model}: ${from}  ->  ${c.to.input}/${c.to.output} $/M  ` +
          `(n=${c.n}, Fehler ${usd(c.errOld === Infinity ? 0 : c.errOld)} -> ${usd(c.errFit)})`
      );
    }
    console.log('\nHinweis: "ctm ingest" erneut laufen lassen, damit die Kosten neu gerechnet werden.');
  }
  db.close();
}

function cmdRecost() {
  const db = openDb(flag('db', DEFAULT_DB));
  console.log('Kosten mit aktueller Preistabelle neu rechnen ...');
  const res = recost(db, { log: console.log });
  if (res.unpriced.size) {
    console.log('\nModelle ohne Preis (mit $0 bilanziert):');
    for (const [m, n] of res.unpriced) console.log(`  ${m}  (${n} Requests)`);
  }
  db.close();
}

function printSummary(db, since) {
  const s = summary(db, { since });
  if (!s || !s.requests) {
    console.log('Keine Daten im gewaehlten Zeitraum.');
    return null;
  }
  const cacheHit = s.tok_cache_read / Math.max(1, s.tok_cache_read + s.tok_w1h + s.tok_w5m);
  console.log(
    `Zeitraum ${F.dt(s.first_ts)} - ${F.dt(s.last_ts)}   ` +
      `${s.requests} Requests / ${s.sessions} Sessions`
  );
  console.log(
    `Tokens  in ${F.toks(s.tok_in)}  out ${F.toks(s.tok_out)}  ` +
      `cache-read ${F.toks(s.tok_cache_read)}  cache-write ${F.toks(s.tok_w1h + s.tok_w5m)} ` +
      `(${F.pct(s.tok_w1h / Math.max(1, s.tok_w1h + s.tok_w5m), 0)} davon 1h)`
  );
  console.log(
    `Kosten  ${F.usd(s.usd)} API-Aequivalent` +
      (s.usd_sub > 0 ? `  (davon ${F.usd(s.usd_sub)} Subagenten)` : '') +
      `   Cache-Trefferquote ${F.pct(cacheHit, 0)}`
  );
  console.log('');
  return s;
}

function cmdReport() {
  const db = openDb(flag('db', DEFAULT_DB));
  const since = String(flag('since', 'all'));
  const surface = flag('surface', null);
  const limit = Number(flag('limit', 0)) || 0;

  if (has('help')) {
    console.log(`ctm report [Optionen]

  --by <dim>       ${dimensionNames().join(', ')}
  --tokens         volle Token-Aufschluesselung statt nur der Summe
  --cache          Cache-Effizienz und Verschwendung
  --tools          Tool-Nutzung
  --sessions       Top-Sessions mit Titel
  --since <n>      24h, 7d, 30d, all (Standard: all)
  --surface <s>    claude_code | cowork
  --limit <n>      Zeilen begrenzen
`);
    db.close();
    return;
  }

  const s = printSummary(db, since);
  if (!s) {
    db.close();
    return;
  }

  if (has('cache')) {
    const { rows, compactions, thinkingTokens } = cacheReport(db, { since });
    const out = rows.map((r) => {
      const writes = r.w1h + r.w5m;
      return {
        model: F.ellipsize(r.model, 26),
        read: F.toks(r.cr),
        write: F.toks(writes),
        ratio: writes > 0 ? `${(r.cr / writes).toFixed(1)}:1` : '-',
        h1: F.pct(r.w1h / Math.max(1, writes), 0),
        usd: F.usd(r.usd),
      };
    });
    console.log('Cache-Effizienz je Modell');
    console.log(
      F.table(
        [
          { key: 'model', label: 'Modell' },
          { key: 'read', label: 'Cache-Read', align: 'r' },
          { key: 'write', label: 'Cache-Write', align: 'r' },
          { key: 'ratio', label: 'Read:Write', align: 'r' },
          { key: 'h1', label: '1h-Anteil', align: 'r' },
          { key: 'usd', label: 'Kosten', align: 'r' },
        ],
        out
      )
    );
    const tot = rows.reduce(
      (a, r) => ({ w1h: a.w1h + r.w1h, w5m: a.w5m + r.w5m, cr: a.cr + r.cr }),
      { w1h: 0, w5m: 0, cr: 0 }
    );
    console.log('');
    console.log(
      `Ein hoher Read:Write-Wert ist gut - der Kontext wird wiederverwendet statt neu aufgebaut.`
    );
    console.log(
      `1h-Cache kostet 2x den Basispreis, 5m nur 1.25x. Aktuell sind ` +
        `${F.pct(tot.w1h / Math.max(1, tot.w1h + tot.w5m), 0)} der Writes 1h-Cache.`
    );
    console.log(`Compaction-Ereignisse: ${compactions}   Thinking-Tokens: ${F.toks(thinkingTokens)}`);
    db.close();
    return;
  }

  if (has('tools')) {
    const rows = byTool(db, { since, limit: limit || 25 });
    console.log('Tool-Nutzung  (Kosten/Tokens = der Requests, die den Aufruf enthalten)');
    console.log(
      F.table(
        [
          { key: 'key', label: 'Tool' },
          { key: 'calls', label: 'Aufrufe', align: 'r' },
          { key: 'usd', label: 'Kosten', align: 'r' },
          { key: 'toks', label: 'Tokens', align: 'r' },
          { key: 'out', label: 'davon out', align: 'r' },
        ],
        rows.map((r) => ({
          key: F.ellipsize(r.key, 40),
          calls: r.calls,
          usd: F.usd(r.usd),
          toks: F.toks(r.tok_total),
          out: F.toks(r.tok_out),
        }))
      )
    );
    console.log(
      '\nHinweis: Das ist eine Naeherung. Exakte Zuordnung pro Skill/MCP braucht den OTEL-Layer.'
    );
    db.close();
    return;
  }

  if (has('sessions')) {
    const rows = topSessions(db, { since, limit: limit || 20 });
    const max = Math.max(...rows.map((r) => r.usd), 0);
    console.log('Top-Sessions');
    console.log(
      F.table(
        [
          { key: 'usd', label: 'Kosten', align: 'r' },
          { key: 'bar', label: '' },
          { key: 'req', label: 'Req', align: 'r' },
          { key: 'surface', label: 'Oberflaeche' },
          { key: 'origin', label: 'Herkunft' },
          { key: 'title', label: 'Titel' },
        ],
        rows.map((r) => ({
          usd: F.usd(r.usd),
          bar: F.bar(r.usd, max, 14),
          req: r.requests,
          surface: r.surface,
          origin: r.origin,
          title: F.ellipsize(r.title, 44),
        }))
      )
    );
    db.close();
    return;
  }

  const dim = String(flag('by', 'project'));
  let rows;
  try {
    rows = byDimension(db, dim, { since, surface, limit });
  } catch (e) {
    console.error(e.message);
    console.error(`Verfuegbar: ${dimensionNames().join(', ')}`);
    db.close();
    process.exitCode = 1;
    return;
  }

  // OTEL-Dimensionen sind nur so gut wie die Abdeckung - das muss dranstehen,
  // sonst liest sich "(kein Skill) 100%" wie ein Befund statt wie fehlende Daten.
  if (dimensionNeedsOtel(dim)) {
    const cov = otelCoverage(db, { since });
    if (cov.matched === 0) {
      console.log(
        `Keine OTEL-Daten. Diese Auswertung braucht den Receiver:\n` +
          `  ctm otel-setup    (env-Block einrichten)\n` +
          `  ctm otel          (Receiver starten)\n` +
          `Erfasst wird ab Aktivierung, rueckwirkend geht nicht.\n`
      );
    } else {
      console.log(
        `OTEL-Abdeckung: ${cov.matched} von ${cov.total} Requests ` +
          `(${F.pct(cov.share, 0)}). Nicht abgedeckte Requests landen im Platzhalter.\n`
      );
    }
  }

  const isTimeDim = ['day', 'week', 'hour'].includes(dim);

  // Langen Schwanz zu einer Sammelzeile buendeln, statt ihn zu verschweigen.
  let tail = null;
  const cap = limit || (isTimeDim ? 0 : 15);
  if (cap && rows.length > cap) {
    const rest = rows.slice(cap);
    const sumOf = (k) => rest.reduce((a, r) => a + (r[k] || 0), 0);
    tail = {
      key: `(weitere ${rest.length})`,
      usd: sumOf('usd'),
      requests: sumOf('requests'),
      tok_total: sumOf('tok_total'),
      tok_in: sumOf('tok_in'),
      tok_out: sumOf('tok_out'),
      tok_cache_read: sumOf('tok_cache_read'),
      tok_w1h: sumOf('tok_w1h'),
      tok_w5m: sumOf('tok_w5m'),
    };
    rows = rows.slice(0, cap);
  }

  // Bei Zeit-Dimensionen chronologisch sortieren, sonst nach Kosten.
  if (isTimeDim) rows.sort((a, b) => String(a.key).localeCompare(String(b.key)));

  const max = Math.max(...rows.map((r) => r.usd), 0);
  const all = [...rows, ...(tail ? [tail] : [])];
  console.log(`Aufschluesselung nach ${dim}`);

  // Mit --tokens die volle Token-Aufschluesselung statt nur der Summe.
  const cols = has('tokens')
    ? [
        { key: 'key', label: dim },
        { key: 'usd', label: 'Kosten', align: 'r' },
        { key: 'share', label: 'Anteil', align: 'r' },
        { key: 'tin', label: 'Input', align: 'r' },
        { key: 'tout', label: 'Output', align: 'r' },
        { key: 'tcr', label: 'Cache-Read', align: 'r' },
        { key: 'tcw', label: 'Cache-Write', align: 'r' },
        { key: 'toks', label: 'Tokens ges.', align: 'r' },
      ]
    : [
        { key: 'key', label: dim },
        { key: 'usd', label: 'Kosten', align: 'r' },
        { key: 'bar', label: '' },
        { key: 'share', label: 'Anteil', align: 'r' },
        { key: 'req', label: 'Req', align: 'r' },
        { key: 'toks', label: 'Tokens', align: 'r' },
      ];

  console.log(
    F.table(
      cols,
      all.map((r) => ({
        key: F.ellipsize(r.key, 46),
        usd: F.usd(r.usd),
        bar: F.bar(r.usd, max, 16),
        share: F.pct(r.usd / Math.max(1e-9, s.usd), 0),
        req: r.requests,
        toks: F.toks(r.tok_total),
        tin: F.toks(r.tok_in),
        tout: F.toks(r.tok_out),
        tcr: F.toks(r.tok_cache_read),
        tcw: F.toks((r.tok_w1h || 0) + (r.tok_w5m || 0)),
      }))
    )
  );
  db.close();
}

function cmdQuota() {
  const db = openDb(flag('db', DEFAULT_DB));
  const q = quotaReport(db, { since: String(flag('since', 'all')) });

  if (!q.latest) {
    console.log('Keine Quota-Daten. Laeuft die Claude-Desktop-App auf diesem Rechner?');
    db.close();
    return;
  }

  const ageMin = Math.round((Date.now() - q.latest.ts) / 60000);
  console.log('Plan-Quota');
  console.log(
    `  5-Stunden-Fenster : ${String(q.latest.five_hour_pct).padStart(3)}%  ${F.bar(q.latest.five_hour_pct, 100, 30)}`
  );
  console.log(
    `  7-Tage-Fenster    : ${String(q.latest.seven_day_pct).padStart(3)}%  ${F.bar(q.latest.seven_day_pct, 100, 30)}`
  );
  console.log(`  Stand: vor ${ageMin} min (${F.dt(q.latest.ts)})`);

  if (q.rateLimit) {
    const resets = q.rateLimit.resetsAt ? new Date(q.rateLimit.resetsAt * 1000) : null;
    if (resets) {
      console.log(
        `  Reset ${q.rateLimit.rateLimitType || ''}: ${F.dt(resets.getTime())} ` +
          `(in ${F.dur(resets.getTime() - Date.now())})`
      );
    }
    if (q.rateLimit.isUsingOverage) console.log('  Achtung: Overage wird genutzt.');
    if (q.rateLimit.overageStatus && q.rateLimit.overageStatus !== 'allowed') {
      console.log(`  Overage-Status: ${q.rateLimit.overageStatus}`);
    }
  }

  if (q.burn && q.burn.n > 1) {
    const delta = q.burn.hi - q.burn.lo;
    console.log(`  Burn-Rate (letzte Stunde): ${delta} Prozentpunkte`);
  }

  console.log(`\n  Archiv: ${q.range.n} Samples, ${F.dt(q.range.first_ts)} - ${F.dt(q.range.last_ts)}`);

  if (has('split')) {
    console.log('\nQuota-Aufteilung (Prozentpunkte, nur positive Deltas)');
    const LABEL = {
      claude_code: 'Claude Code',
      cowork: 'Cowork',
      mixed: 'Code + Cowork gleichzeitig',
      chat_design: 'claude.ai Chat / Design (Residual)',
      idle: 'kein Verbrauch',
      reset: 'Fenster-Reset',
      unknown: 'keine Daten (App war zu)',
    };
    const rel = q.split.filter((r) => r.key !== 'idle' && r.key !== 'reset');
    const totalPp = rel.reduce((a, r) => a + r.pp, 0);
    console.log(
      F.table(
        [
          { key: 'label', label: 'Zuordnung' },
          { key: 'pp', label: 'pp', align: 'r' },
          { key: 'bar', label: '' },
          { key: 'share', label: 'Anteil', align: 'r' },
          { key: 'usd', label: 'Kosten', align: 'r' },
          { key: 'toks', label: 'Tokens', align: 'r' },
          { key: 'iv', label: 'Intervalle', align: 'r' },
        ],
        q.split.map((r) => {
          const meta = r.key === 'idle' || r.key === 'reset' || r.key === 'unknown';
          const residual = r.key === 'chat_design';
          return {
            label: LABEL[r.key] || r.key,
            pp: meta ? '-' : r.pp.toFixed(0),
            bar: meta ? '' : F.bar(r.pp, Math.max(...rel.map((x) => x.pp), 1), 18),
            share: meta ? '-' : F.pct(r.pp / Math.max(1e-9, totalPp), 0),
            // Fuer das Residual gibt es keine gemessenen Tokens/Kosten - nur
            // die Hochrechnung weiter unten.
            usd: meta ? '-' : residual ? '(geschaetzt)' : F.usd(r.usd),
            toks: meta || residual ? '-' : F.toks(r.toks),
            iv: r.intervals,
          };
        })
      )
    );
    const chat = q.split.find((r) => r.key === 'chat_design');
    if (chat && q.ppPerUsd > 0) {
      console.log(
        `\n  Schaetzung: ${chat.pp.toFixed(0)} pp Chat/Design entsprechen grob ` +
          `${F.usd(chat.pp / q.ppPerUsd)} API-Aequivalent (Faktor ${q.ppPerUsd.toFixed(2)} pp/$).`
      );
      console.log('  Das ist eine Hochrechnung, kein Messwert - Quota-% ist nicht linear in Tokens.');
    }
    const unk = q.split.find((r) => r.key === 'unknown');
    if (unk && unk.intervals) {
      console.log(
        `\n  ${unk.intervals} Intervalle ohne Daten: in diesen Fenstern war die Desktop-App zu,`
      );
      console.log('  dort ist keine Aussage moeglich (weder lokal noch Chat).');
    }
  }

  db.close();
}

function cmdDashboard() {
  const db = openDb(flag('db', DEFAULT_DB));
  const since = String(flag('since', 'all'));
  const here = path.dirname(fileURLToPath(import.meta.url));
  const out = String(flag('out', path.join(here, '..', 'out', 'dashboard.html')));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, buildDashboardPage(db, { since }), 'utf8');
  const kb = (fs.statSync(out).size / 1024).toFixed(0);
  console.log(`Dashboard geschrieben: ${out}  (${kb} kB, self-contained)`);
  db.close();
}

async function cmdWatch() {
  const everyS = Math.max(10, Number(flag('every', 30)) || 30);
  console.log(`Live-Monitor, Aktualisierung alle ${everyS}s. Abbruch mit Ctrl+C.\n`);

  const render = () => {
    // Inkrementell nachladen - liest nur neu angehaengte Bytes.
    runIngest({ log: () => {} });
    const db = openDb(flag('db', DEFAULT_DB));
    const q = quotaReport(db, { since: 'all' });
    const today = summary(db, { since: '24h' });
    const now = new Date().toLocaleTimeString('de-DE');

    const lines = [];
    lines.push(`  ${now}`);
    if (q.latest) {
      const fh = q.latest.five_hour_pct;
      const sd = q.latest.seven_day_pct;
      const mark = (v) => (v >= 90 ? '  !!' : v >= 75 ? '  !' : '');
      lines.push(`  5h-Fenster  ${String(fh).padStart(3)}%  ${F.bar(fh, 100, 28)}${mark(fh)}`);
      lines.push(`  7d-Fenster  ${String(sd).padStart(3)}%  ${F.bar(sd, 100, 28)}${mark(sd)}`);
      if (q.rateLimit?.resetsAt) {
        const reset = q.rateLimit.resetsAt * 1000;
        lines.push(`  Reset in ${F.dur(reset - Date.now())}`);
      }
      const age = Math.round((Date.now() - q.latest.ts) / 60000);
      if (age > 15) lines.push(`  (Quota-Stand ist ${age} min alt - App laeuft moeglicherweise nicht)`);
    } else {
      lines.push('  Keine Quota-Daten.');
    }
    if (today?.requests) {
      lines.push(
        `  Letzte 24h   ${F.usd(today.usd)}  ${today.requests} Requests  ${F.toks(today.tok_total)} Tokens`
      );
    }
    db.close();

    // Bildschirm loeschen und neu zeichnen (ohne Fremdbibliothek).
    process.stdout.write('\x1b[2J\x1b[H');
    console.log('Claude Token Monitor - live\n');
    console.log(lines.join('\n'));
  };

  render();
  const timer = setInterval(render, everyS * 1000);
  process.on('SIGINT', () => {
    clearInterval(timer);
    console.log('\nBeendet.');
    process.exit(0);
  });
}

function cmdServe() {
  const port = Number(flag('port', 8791)) || 8791;
  // Standard 5 Minuten: der Verbrauch aendert sich nicht sekundenweise, und
  // der Prozess laeuft dauerhaft im Hintergrund.
  const every = Math.max(10, Number(flag('every', 300)) || 300);
  const srv = startDashboardServer({
    port,
    dbFile: flag('db', DEFAULT_DB),
    since: String(flag('since', 'all')),
    intervalMs: every * 1000,
    ingest: !has('no-ingest'),
    log: makeLog(flag('log', null)),
  });
  if (!flag('log', null)) srv.server.on('listening', () => console.log('  Beenden mit Ctrl+C.'));
  process.on('SIGINT', () => {
    srv.close();
    console.log('\nBeendet.');
    process.exit(0);
  });
}

function cmdOtel() {
  const port = Number(flag('port', 4318)) || 4318;
  const logFile = flag('log', null);
  const log = makeLog(logFile);
  const background = !!logFile && logFile !== true;

  const st = currentStatus();
  if (!st.enabled) {
    log('Hinweis: Telemetrie ist in ~/.claude/settings.json noch nicht aktiv.');
    if (!background) console.log('         "ctm otel-setup" zeigt den noetigen env-Block.\n');
  }

  let timer = null;
  const { server, stats } = startOtelReceiver({
    port,
    dbFile: flag('db', DEFAULT_DB),
    log,
    onError: () => {
      if (timer) clearInterval(timer);
      process.exit(1);
    },
  });

  // Statusanzeige erst starten, wenn der Port wirklich gebunden ist - sonst
  // tickt sie weiter, obwohl der Server gar nicht laeuft.
  server.on('listening', () => {
    if (background) {
      // Im Hintergrund nur eine Zusammenfassung, wenn sich etwas getan hat -
      // eine Statuszeile im Sekundentakt wuerde das Logfile vollschreiben.
      let last = -1;
      timer = setInterval(() => {
        const total = stats.apiRequests + stats.events;
        if (total !== last) {
          log(
            `empfangen: ${stats.apiRequests} api_request, ${stats.events} Events, ${stats.errors} Fehler`
          );
          last = total;
        }
      }, 300000);
      if (timer.unref) timer.unref();
      return;
    }
    console.log('  Beenden mit Ctrl+C.\n');
    timer = setInterval(() => {
      process.stdout.write(
        `\r  api_request: ${stats.apiRequests}   sonstige Events: ${stats.events}   ` +
          `Fehler: ${stats.errors}   `
      );
    }, 2000);
  });

  process.on('SIGINT', () => {
    if (timer) clearInterval(timer);
    log(`beendet. Empfangen: ${JSON.stringify(stats)}`);
    process.exit(0);
  });
}

function cmdOtelSetup() {
  const port = Number(flag('port', 4318)) || 4318;
  const env = otelEnv({ port });
  const st = currentStatus();

  if (has('status')) {
    console.log(`settings.json: ${SETTINGS_FILE}`);
    console.log(`  vorhanden : ${st.exists ? 'ja' : 'nein'}`);
    console.log(`  Telemetrie: ${st.enabled ? 'aktiv' : 'nicht aktiv'}`);
    if (st.endpoint) console.log(`  Endpunkt  : ${st.endpoint}`);
    for (const m of st.mismatches) console.log(`  abweichend: ${m.key} = ${m.is} (erwartet ${m.soll})`);
    return;
  }

  if (has('remove')) {
    const r = removeSettings();
    console.log(
      r.changed
        ? `Telemetrie-Variablen entfernt. Backup: ${r.backup}`
        : 'Nichts zu entfernen.'
    );
    console.log('Claude Code neu starten, damit die Aenderung greift.');
    return;
  }

  if (has('write')) {
    const r = applySettings({ port });
    console.log(`env-Block in ${r.file} geschrieben.`);
    if (r.backup) console.log(`Backup der vorherigen Datei: ${r.backup}`);
    console.log('\nDamit es greift:');
    console.log('  1. "ctm otel" starten (Receiver muss laufen, bevor Sessions Daten senden)');
    console.log('  2. Claude Code / die Desktop-App neu starten');
    console.log('\nRueckgaengig mit: ctm otel-setup --remove');
    return;
  }

  console.log('Damit Claude Code Telemetrie sendet, muss dieser Block in');
  console.log(`${SETTINGS_FILE} stehen:\n`);
  console.log(JSON.stringify({ env }, null, 2));
  console.log('\nShell-Variablen reichen nicht - die Desktop-App erbt keine Shell-Umgebung.');
  console.log('\n  ctm otel-setup --write    Block automatisch eintragen (mit Backup)');
  console.log('  ctm otel-setup --status   aktuellen Zustand pruefen');
  console.log('  ctm otel-setup --remove   wieder entfernen');
  console.log('\nWas das bringt: die Events tragen skill.name, agent.name, mcp_server.name');
  console.log('und query_source - eine Zuordnung, die in den Transkripten fehlt.');
  console.log('Erfasst wird nur ab Aktivierung und nur Claude Code, nicht Cowork.');
}

function cmdAutostart() {
  if (process.platform !== 'win32') {
    console.error('Autostart ist derzeit nur fuer Windows umgesetzt.');
    process.exitCode = 1;
    return;
  }

  // Standard ist der Receiver; das Dashboard nur auf ausdrueckliche Ansage.
  const keys = has('with-dashboard') ? ['otel', 'dashboard'] : has('dashboard-only') ? ['dashboard'] : ['otel'];
  const opts = {
    otelPort: Number(flag('port', 4318)) || 4318,
    dashboardPort: Number(flag('dashboard-port', 8791)) || 8791,
    every: Number(flag('every', 300)) || 300,
  };

  if (has('remove')) {
    for (const k of ['otel', 'dashboard']) {
      const r = removeTask(k);
      console.log(r.removed ? `Entfernt: ${r.name}` : `Nicht vorhanden: ${r.name}`);
    }
    return;
  }

  if (has('status') || (!has('install') && !has('run'))) {
    for (const k of ['otel', 'dashboard']) {
      const s = taskStatus(k);
      if (!s.exists) {
        console.log(`${s.name}: nicht eingerichtet`);
        continue;
      }
      console.log(`${s.name}: ${s.status || 'vorhanden'}`);
      if (s.lastRun) console.log(`  zuletzt gelaufen: ${s.lastRun} (Ergebnis ${s.lastResult ?? '?'})`);
    }
    console.log('\n  ctm autostart --install [--with-dashboard]   einrichten');
    console.log('  ctm autostart --run                          jetzt starten');
    console.log('  ctm autostart --remove                       entfernen');
    console.log(`\n  Logdateien: ${LOG_DIR}`);
    return;
  }

  if (has('run')) {
    for (const k of keys) {
      const r = runTaskNow(k);
      console.log(r.started ? `Gestartet: ${r.name}` : `Start fehlgeschlagen: ${r.name}\n${r.out}`);
    }
    return;
  }

  for (const k of keys) {
    try {
      const r = installTask(k, opts);
      console.log(`Eingerichtet: ${r.name}`);
      console.log(`  Log: ${r.log}`);
    } catch (e) {
      console.error(`Fehler bei ${TASKS[k].name}: ${e.message}`);
      process.exitCode = 1;
      return;
    }
  }
  console.log('\nStartet ab jetzt 20 Sekunden nach jedem Login, ohne sichtbares Fenster.');
  console.log('Prioritaet unter normal, Neustart bei Absturz (3 Versuche im Minutenabstand).');
  console.log('\n  Jetzt sofort starten:  ctm autostart --run');
  console.log('  Zustand pruefen:       ctm autostart --status');
}

function cmdHelp() {
  console.log(`ctm - Claude Token Monitor

  ctm ingest              Alle Quellen einlesen (inkrementell)
  ctm verify              Preistabelle gegen Anthropics Kostenangaben pruefen
  ctm calibrate [--force] Unbekannte Modellpreise aus Ground Truth fitten
  ctm recost              Kosten mit aktueller Preistabelle neu rechnen
  ctm report [...]        Auswertungen (siehe ctm report --help)
  ctm quota [--split]     Plan-Quota, Reset, Burn-Rate, Aufteilung
  ctm dashboard           HTML-Datei erzeugen (statisch, out/dashboard.html)
  ctm serve [--every s]   Live-Dashboard: laedt nach und aktualisiert sich selbst
  ctm watch [--every s]   Live-Monitor im Terminal
  ctm otel [--port n]     OTLP-Receiver fuer Skill-/MCP-Attribution
  ctm otel-setup          env-Block fuer settings.json (--write/--status/--remove)
  ctm autostart           Beim Login starten (--install/--run/--status/--remove)

Zeitraum ueberall mit --since 24h | 7d | 30d | all
`);
}

switch (cmd) {
  case 'ingest':
    cmdIngest();
    break;
  case 'verify':
    cmdVerify();
    break;
  case 'calibrate':
    cmdCalibrate();
    break;
  case 'recost':
    cmdRecost();
    break;
  case 'report':
    cmdReport();
    break;
  case 'quota':
    cmdQuota();
    break;
  case 'dashboard':
    cmdDashboard();
    break;
  case 'watch':
    await cmdWatch();
    break;
  case 'serve':
    cmdServe();
    break;
  case 'otel':
    cmdOtel();
    break;
  case 'otel-setup':
    cmdOtelSetup();
    break;
  case 'autostart':
    cmdAutostart();
    break;
  default:
    cmdHelp();
}
