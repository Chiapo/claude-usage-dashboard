#!/usr/bin/env node
// ctm - Claude Usage Dashboard. Local usage monitoring, zero dependencies.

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
 * Logger for background operation: without --log it behaves like console.log,
 * with --log it writes timestamped lines to a file. The file rotates at 2 MB so
 * it cannot grow without bound.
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
      /* logging must never be the reason for a crash */
    }
  };
}

function cmdIngest() {
  const t0 = Date.now();
  console.log('Ingesting ...');
  const res = runIngest({ log: console.log });
  console.log(`Done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  const unpriced = res.transcripts?.unpricedModels;
  if (unpriced && unpriced.size) {
    console.log('\nModels without a price (counted as $0):');
    for (const [m, n] of unpriced) console.log(`  ${m}  (${n} requests)`);
    console.log('  -> "ctm calibrate" tries to fit them from ground-truth data.');
  }
}

function cmdVerify() {
  const db = openDb(flag('db', DEFAULT_DB));
  const { results, pass, multiModel, preCutoff, cutoff, totalTurns, tolerance, minSamples } =
    verifyPricing(db);

  console.log("Price calibration against Anthropic's own cost figures");
  console.log(`Basis: ${totalTurns} turn records from Cowork audit logs`);
  console.log(`  - ${multiModel} multi-model turns skipped (cache split not attributable)`);
  if (preCutoff) {
    const d = new Date(cutoff).toISOString().slice(0, 10);
    console.log(`  - ${preCutoff} records before ${d} skipped (older CLI, different price basis)`);
  }
  console.log('');

  const pad = (s, n) => String(s).padEnd(n);
  console.log(
    `${pad('Model', 30)} ${pad('n', 5)} ${pad('reported', 11)} ${pad('computed', 11)} ${pad('delta', 9)} Status`
  );
  console.log('-'.repeat(84));
  for (const r of results) {
    const delta = r.deltaPct === null ? '-' : pct(r.deltaPct);
    const gate = r.gated ? '' : ' (below gate)';
    console.log(
      `${pad(r.model, 30)} ${pad(r.n, 5)} ${pad(usd(r.reportedUsd), 11)} ${pad(usd(r.computedUsd), 11)} ` +
        `${pad(delta, 9)} ${r.status}${gate}`
    );
  }
  console.log('-'.repeat(84));
  console.log(`\nGate: deviation <= ${pct(tolerance)} for every model with >= ${minSamples} records`);
  console.log(pass ? 'GATE PASSED' : 'GATE FAILED');
  db.close();
  if (!pass) process.exitCode = 1;
}

function cmdCalibrate() {
  const db = openDb(flag('db', DEFAULT_DB));
  const { changes } = calibratePricing(db, { force: has('force') });
  if (!changes.length) {
    console.log('No calibration needed - every model with ground truth already matches.');
  } else {
    console.log('Calibrated (least squares against total_cost_usd):');
    for (const c of changes) {
      const from = c.from ? `${c.from.input}/${c.from.output}` : 'unknown';
      console.log(
        `  ${c.model}: ${from}  ->  ${c.to.input}/${c.to.output} $/M  ` +
          `(n=${c.n}, error ${usd(c.errOld === Infinity ? 0 : c.errOld)} -> ${usd(c.errFit)})`
      );
    }
    console.log('\nNote: run "ctm recost" so existing rows are repriced.');
  }
  db.close();
}

function cmdRecost() {
  const db = openDb(flag('db', DEFAULT_DB));
  console.log('Recomputing costs with the current price table ...');
  const res = recost(db, { log: console.log });
  if (res.unpriced.size) {
    console.log('\nModels without a price (counted as $0):');
    for (const [m, n] of res.unpriced) console.log(`  ${m}  (${n} requests)`);
  }
  db.close();
}

function printSummary(db, since) {
  const s = summary(db, { since });
  if (!s || !s.requests) {
    console.log('No data in the selected time range.');
    return null;
  }
  const cacheHit = s.tok_cache_read / Math.max(1, s.tok_cache_read + s.tok_w1h + s.tok_w5m);
  console.log(
    `Range ${F.dt(s.first_ts)} - ${F.dt(s.last_ts)}   ` +
      `${s.requests} requests / ${s.sessions} sessions`
  );
  console.log(
    `Tokens  in ${F.toks(s.tok_in)}  out ${F.toks(s.tok_out)}  ` +
      `cache-read ${F.toks(s.tok_cache_read)}  cache-write ${F.toks(s.tok_w1h + s.tok_w5m)} ` +
      `(${F.pct(s.tok_w1h / Math.max(1, s.tok_w1h + s.tok_w5m), 0)} of it 1h)`
  );
  console.log(
    `Cost    ${F.usd(s.usd)} API-equivalent` +
      (s.usd_sub > 0 ? `  (${F.usd(s.usd_sub)} of it subagents)` : '') +
      `   cache hit rate ${F.pct(cacheHit, 0)}`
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
    console.log(`ctm report [options]

  --by <dim>       ${dimensionNames().join(', ')}
  --tokens         full token breakdown instead of just the total
  --cache          cache efficiency and waste
  --tools          tool usage
  --sessions       top sessions with titles
  --since <n>      24h, 7d, 30d, all (default: all)
  --surface <s>    claude_code | cowork
  --limit <n>      limit rows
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
    console.log('Cache efficiency per model');
    console.log(
      F.table(
        [
          { key: 'model', label: 'Model' },
          { key: 'read', label: 'Cache read', align: 'r' },
          { key: 'write', label: 'Cache write', align: 'r' },
          { key: 'ratio', label: 'Read:Write', align: 'r' },
          { key: 'h1', label: '1h share', align: 'r' },
          { key: 'usd', label: 'Cost', align: 'r' },
        ],
        out
      )
    );
    const tot = rows.reduce(
      (a, r) => ({ w1h: a.w1h + r.w1h, w5m: a.w5m + r.w5m, cr: a.cr + r.cr }),
      { w1h: 0, w5m: 0, cr: 0 }
    );
    console.log('');
    console.log('A high read-to-write ratio is good - context is reused instead of rebuilt.');
    console.log(
      `1h cache costs 2x the base price, 5m only 1.25x. Currently ` +
        `${F.pct(tot.w1h / Math.max(1, tot.w1h + tot.w5m), 0)} of writes are 1h cache.`
    );
    console.log(`Compaction events: ${compactions}   thinking tokens: ${F.toks(thinkingTokens)}`);
    db.close();
    return;
  }

  if (has('tools')) {
    const rows = byTool(db, { since, limit: limit || 25 });
    console.log('Tool usage  (cost/tokens = of the requests containing the call)');
    console.log(
      F.table(
        [
          { key: 'key', label: 'Tool' },
          { key: 'calls', label: 'Calls', align: 'r' },
          { key: 'usd', label: 'Cost', align: 'r' },
          { key: 'toks', label: 'Tokens', align: 'r' },
          { key: 'out', label: 'of it output', align: 'r' },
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
      '\nNote: this is an approximation. Exact per-skill/MCP attribution needs the OTEL layer.'
    );
    db.close();
    return;
  }

  if (has('sessions')) {
    const rows = topSessions(db, { since, limit: limit || 20 });
    const max = Math.max(...rows.map((r) => r.usd), 0);
    console.log('Top sessions');
    console.log(
      F.table(
        [
          { key: 'usd', label: 'Cost', align: 'r' },
          { key: 'bar', label: '' },
          { key: 'req', label: 'Req', align: 'r' },
          { key: 'surface', label: 'Surface' },
          { key: 'origin', label: 'Origin' },
          { key: 'title', label: 'Title' },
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
    console.error(`Available: ${dimensionNames().join(', ')}`);
    db.close();
    process.exitCode = 1;
    return;
  }

  // OTEL dimensions are only as good as their coverage - saying so matters,
  // otherwise "(no skill) 100%" reads like a finding instead of missing data.
  if (dimensionNeedsOtel(dim)) {
    const cov = otelCoverage(db, { since });
    if (cov.matched === 0) {
      console.log(
        `No OTEL data. This breakdown needs the receiver:\n` +
          `  ctm otel-setup    (set up the env block)\n` +
          `  ctm otel          (start the receiver)\n` +
          `Capture starts from activation onward; there is no retroactive data.\n`
      );
    } else {
      console.log(
        `OTEL coverage: ${cov.matched} of ${cov.total} requests ` +
          `(${F.pct(cov.share, 0)}). Uncovered requests fall into the placeholder.\n`
      );
    }
  }

  const isTimeDim = ['day', 'week', 'hour'].includes(dim);

  // Bundle the long tail into one row rather than hiding it.
  let tail = null;
  const cap = limit || (isTimeDim ? 0 : 15);
  if (cap && rows.length > cap) {
    const rest = rows.slice(cap);
    const sumOf = (k) => rest.reduce((a, r) => a + (r[k] || 0), 0);
    tail = {
      key: `(${rest.length} more)`,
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

  // Time dimensions sort chronologically, everything else by cost.
  if (isTimeDim) rows.sort((a, b) => String(a.key).localeCompare(String(b.key)));

  const max = Math.max(...rows.map((r) => r.usd), 0);
  const all = [...rows, ...(tail ? [tail] : [])];
  console.log(`Breakdown by ${dim}`);

  // With --tokens the full breakdown instead of just the total.
  const cols = has('tokens')
    ? [
        { key: 'key', label: dim },
        { key: 'usd', label: 'Cost', align: 'r' },
        { key: 'share', label: 'Share', align: 'r' },
        { key: 'tin', label: 'Input', align: 'r' },
        { key: 'tout', label: 'Output', align: 'r' },
        { key: 'tcr', label: 'Cache read', align: 'r' },
        { key: 'tcw', label: 'Cache write', align: 'r' },
        { key: 'toks', label: 'Tokens total', align: 'r' },
      ]
    : [
        { key: 'key', label: dim },
        { key: 'usd', label: 'Cost', align: 'r' },
        { key: 'bar', label: '' },
        { key: 'share', label: 'Share', align: 'r' },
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
    console.log('No quota data. Is the Claude desktop app running on this machine?');
    db.close();
    return;
  }

  const ageMin = Math.round((Date.now() - q.latest.ts) / 60000);
  console.log('Plan quota');
  console.log(
    `  5-hour window : ${String(q.latest.five_hour_pct).padStart(3)}%  ${F.bar(q.latest.five_hour_pct, 100, 30)}`
  );
  console.log(
    `  7-day window  : ${String(q.latest.seven_day_pct).padStart(3)}%  ${F.bar(q.latest.seven_day_pct, 100, 30)}`
  );
  console.log(`  As of ${ageMin} min ago (${F.dt(q.latest.ts)})`);

  if (q.rateLimit) {
    const resets = q.rateLimit.resetsAt ? new Date(q.rateLimit.resetsAt * 1000) : null;
    if (resets) {
      console.log(
        `  Reset ${q.rateLimit.rateLimitType || ''}: ${F.dt(resets.getTime())} ` +
          `(in ${F.dur(resets.getTime() - Date.now())})`
      );
    }
    if (q.rateLimit.isUsingOverage) console.log('  Warning: overage is being used.');
    if (q.rateLimit.overageStatus && q.rateLimit.overageStatus !== 'allowed') {
      console.log(`  Overage status: ${q.rateLimit.overageStatus}`);
    }
  }

  if (q.burn && q.burn.n > 1) {
    const delta = q.burn.hi - q.burn.lo;
    console.log(`  Burn rate (last hour): ${delta} percentage points`);
  }

  console.log(`\n  Archive: ${q.range.n} samples, ${F.dt(q.range.first_ts)} - ${F.dt(q.range.last_ts)}`);

  if (has('split')) {
    console.log('\nQuota breakdown (percentage points, positive deltas only)');
    const LABEL = {
      claude_code: 'Claude Code',
      cowork: 'Cowork',
      mixed: 'Code + Cowork concurrently',
      chat_design: 'claude.ai chat / Design (residual)',
      idle: 'no consumption',
      reset: 'window reset',
      unknown: 'no data (app was closed)',
    };
    const rel = q.split.filter((r) => r.key !== 'idle' && r.key !== 'reset');
    const totalPp = rel.reduce((a, r) => a + r.pp, 0);
    console.log(
      F.table(
        [
          { key: 'label', label: 'Attribution' },
          { key: 'pp', label: 'pp', align: 'r' },
          { key: 'bar', label: '' },
          { key: 'share', label: 'Share', align: 'r' },
          { key: 'usd', label: 'Cost', align: 'r' },
          { key: 'toks', label: 'Tokens', align: 'r' },
          { key: 'iv', label: 'Intervals', align: 'r' },
        ],
        q.split.map((r) => {
          const meta = r.key === 'idle' || r.key === 'reset' || r.key === 'unknown';
          const residual = r.key === 'chat_design';
          return {
            label: LABEL[r.key] || r.key,
            pp: meta ? '-' : r.pp.toFixed(0),
            bar: meta ? '' : F.bar(r.pp, Math.max(...rel.map((x) => x.pp), 1), 18),
            share: meta ? '-' : F.pct(r.pp / Math.max(1e-9, totalPp), 0),
            // The residual has no measured tokens or cost - only the
            // extrapolation printed below.
            usd: meta ? '-' : residual ? '(estimated)' : F.usd(r.usd),
            toks: meta || residual ? '-' : F.toks(r.toks),
            iv: r.intervals,
          };
        })
      )
    );
    const chat = q.split.find((r) => r.key === 'chat_design');
    if (chat && q.ppPerUsd > 0) {
      console.log(
        `\n  Estimate: ${chat.pp.toFixed(0)} pp of chat/Design correspond to roughly ` +
          `${F.usd(chat.pp / q.ppPerUsd)} API-equivalent (factor ${q.ppPerUsd.toFixed(2)} pp/$).`
      );
      console.log('  This is an extrapolation, not a measurement - quota % is not linear in tokens.');
    }
    const unk = q.split.find((r) => r.key === 'unknown');
    if (unk && unk.intervals) {
      console.log(`\n  ${unk.intervals} intervals without data: the desktop app was closed then,`);
      console.log('  so nothing can be said about those windows (neither local nor chat).');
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
  console.log(`Dashboard written: ${out}  (${kb} kB, self-contained)`);
  db.close();
}

async function cmdWatch() {
  const everyS = Math.max(10, Number(flag('every', 30)) || 30);
  console.log(`Live monitor, refreshing every ${everyS}s. Stop with Ctrl+C.\n`);

  const render = () => {
    // Incremental reload - reads only newly appended bytes.
    runIngest({ log: () => {} });
    const db = openDb(flag('db', DEFAULT_DB));
    const q = quotaReport(db, { since: 'all' });
    const today = summary(db, { since: '24h' });
    const now = new Date().toLocaleTimeString();

    const lines = [];
    lines.push(`  ${now}`);
    if (q.latest) {
      const fh = q.latest.five_hour_pct;
      const sd = q.latest.seven_day_pct;
      const mark = (v) => (v >= 90 ? '  !!' : v >= 75 ? '  !' : '');
      lines.push(`  5h window  ${String(fh).padStart(3)}%  ${F.bar(fh, 100, 28)}${mark(fh)}`);
      lines.push(`  7d window  ${String(sd).padStart(3)}%  ${F.bar(sd, 100, 28)}${mark(sd)}`);
      if (q.rateLimit?.resetsAt) {
        const reset = q.rateLimit.resetsAt * 1000;
        lines.push(`  Reset in ${F.dur(reset - Date.now())}`);
      }
      const age = Math.round((Date.now() - q.latest.ts) / 60000);
      if (age > 15) lines.push(`  (quota reading is ${age} min old - the app may not be running)`);
    } else {
      lines.push('  No quota data.');
    }
    if (today?.requests) {
      lines.push(
        `  Last 24h   ${F.usd(today.usd)}  ${today.requests} requests  ${F.toks(today.tok_total)} tokens`
      );
    }
    db.close();

    // Clear the screen and redraw (without a third-party library).
    process.stdout.write('\x1b[2J\x1b[H');
    console.log('Claude Usage Dashboard - live\n');
    console.log(lines.join('\n'));
  };

  render();
  const timer = setInterval(render, everyS * 1000);
  process.on('SIGINT', () => {
    clearInterval(timer);
    console.log('\nStopped.');
    process.exit(0);
  });
}

function cmdServe() {
  const port = Number(flag('port', 8791)) || 8791;
  // Default 5 minutes: usage does not change second by second, and the process
  // runs continuously in the background.
  const every = Math.max(10, Number(flag('every', 300)) || 300);
  const srv = startDashboardServer({
    port,
    dbFile: flag('db', DEFAULT_DB),
    since: String(flag('since', 'all')),
    intervalMs: every * 1000,
    ingest: !has('no-ingest'),
    log: makeLog(flag('log', null)),
  });
  if (!flag('log', null)) srv.server.on('listening', () => console.log('  Stop with Ctrl+C.'));
  process.on('SIGINT', () => {
    srv.close();
    console.log('\nStopped.');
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
    log('Note: telemetry is not yet enabled in ~/.claude/settings.json.');
    if (!background) console.log('      "ctm otel-setup" shows the required env block.\n');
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

  // Only start the status display once the port is actually bound - otherwise
  // it keeps ticking while the server isn't even running.
  server.on('listening', () => {
    if (background) {
      // In the background only a summary when something changed - a status line
      // every second would fill up the log file.
      let last = -1;
      timer = setInterval(() => {
        const total = stats.apiRequests + stats.events;
        if (total !== last) {
          log(
            `received: ${stats.apiRequests} api_request, ${stats.events} events, ${stats.errors} errors`
          );
          last = total;
        }
      }, 300000);
      if (timer.unref) timer.unref();
      return;
    }
    console.log('  Stop with Ctrl+C.\n');
    timer = setInterval(() => {
      process.stdout.write(
        `\r  api_request: ${stats.apiRequests}   other events: ${stats.events}   ` +
          `errors: ${stats.errors}   `
      );
    }, 2000);
  });

  process.on('SIGINT', () => {
    if (timer) clearInterval(timer);
    log(`stopped. Received: ${JSON.stringify(stats)}`);
    process.exit(0);
  });
}

function cmdOtelSetup() {
  const port = Number(flag('port', 4318)) || 4318;
  const env = otelEnv({ port });
  const st = currentStatus();

  if (has('status')) {
    console.log(`settings.json: ${SETTINGS_FILE}`);
    console.log(`  exists   : ${st.exists ? 'yes' : 'no'}`);
    console.log(`  telemetry: ${st.enabled ? 'enabled' : 'not enabled'}`);
    if (st.endpoint) console.log(`  endpoint : ${st.endpoint}`);
    for (const m of st.mismatches) console.log(`  differs  : ${m.key} = ${m.is} (expected ${m.soll})`);
    return;
  }

  if (has('remove')) {
    const r = removeSettings();
    console.log(r.changed ? `Telemetry variables removed. Backup: ${r.backup}` : 'Nothing to remove.');
    console.log('Restart Claude Code for the change to take effect.');
    return;
  }

  if (has('write')) {
    const r = applySettings({ port });
    console.log(`env block written to ${r.file}.`);
    if (r.backup) console.log(`Backup of the previous file: ${r.backup}`);
    console.log('\nTo make it take effect:');
    console.log('  1. start "ctm otel" (the receiver must run before sessions send data)');
    console.log('  2. restart Claude Code / the desktop app');
    console.log('\nUndo with: ctm otel-setup --remove');
    return;
  }

  console.log('For Claude Code to send telemetry, this block must be in');
  console.log(`${SETTINGS_FILE}:\n`);
  console.log(JSON.stringify({ env }, null, 2));
  console.log('\nShell variables are not enough - the desktop app inherits no shell environment.');
  console.log('\n  ctm otel-setup --write    write the block automatically (with backup)');
  console.log('  ctm otel-setup --status   check the current state');
  console.log('  ctm otel-setup --remove   remove it again');
  console.log('\nWhat this buys you: the events carry skill.name, agent.name, mcp_server.name');
  console.log('and query_source - attribution that the transcripts do not contain.');
  console.log('Capture starts from activation onward and covers Claude Code only, not Cowork.');
}

function cmdAutostart() {
  if (process.platform !== 'win32') {
    console.error('Autostart is currently implemented for Windows only.');
    process.exitCode = 1;
    return;
  }

  // The receiver is the default; the dashboard only when asked for explicitly.
  const keys = has('with-dashboard') ? ['otel', 'dashboard'] : has('dashboard-only') ? ['dashboard'] : ['otel'];
  const opts = {
    otelPort: Number(flag('port', 4318)) || 4318,
    dashboardPort: Number(flag('dashboard-port', 8791)) || 8791,
    every: Number(flag('every', 300)) || 300,
  };

  if (has('remove')) {
    for (const k of ['otel', 'dashboard']) {
      const r = removeTask(k);
      console.log(r.removed ? `Removed: ${r.name}` : `Not present: ${r.name}`);
    }
    return;
  }

  if (has('status') || (!has('install') && !has('run'))) {
    for (const k of ['otel', 'dashboard']) {
      const s = taskStatus(k);
      if (!s.exists) {
        console.log(`${s.name}: not installed`);
        continue;
      }
      console.log(`${s.name}: ${s.status || 'present'}`);
      if (s.lastRun) console.log(`  last run: ${s.lastRun} (result ${s.lastResult ?? '?'})`);
    }
    console.log('\n  ctm autostart --install [--with-dashboard]   install');
    console.log('  ctm autostart --run                          start now');
    console.log('  ctm autostart --remove                       remove');
    console.log(`\n  Log files: ${LOG_DIR}`);
    return;
  }

  if (has('run')) {
    for (const k of keys) {
      const r = runTaskNow(k);
      console.log(r.started ? `Started: ${r.name}` : `Failed to start: ${r.name}\n${r.out}`);
    }
    return;
  }

  for (const k of keys) {
    try {
      const r = installTask(k, opts);
      console.log(`Installed: ${r.name}`);
      console.log(`  Log: ${r.log}`);
    } catch (e) {
      console.error(`Error for ${TASKS[k].name}: ${e.message}`);
      process.exitCode = 1;
      return;
    }
  }
  console.log('\nStarts 20 seconds after every login from now on, with no visible window.');
  console.log('Priority below normal, restart on crash (3 attempts, one minute apart).');
  console.log('\n  Start right now:  ctm autostart --run');
  console.log('  Check state:      ctm autostart --status');
}

function cmdHelp() {
  console.log(`ctm - Claude Usage Dashboard

  ctm ingest              Read all sources (incremental)
  ctm verify              Check the price table against Anthropic's cost figures
  ctm calibrate [--force] Fit unknown model prices from ground truth
  ctm recost              Recompute costs with the current price table
  ctm report [...]        Breakdowns (see ctm report --help)
  ctm quota [--split]     Plan quota, reset, burn rate, attribution
  ctm dashboard           Write a static HTML file (out/dashboard.html)
  ctm serve [--every s]   Live dashboard: reloads and refreshes itself
  ctm watch [--every s]   Live monitor in the terminal
  ctm otel [--port n]     OTLP receiver for skill/MCP attribution
  ctm otel-setup          env block for settings.json (--write/--status/--remove)
  ctm autostart           Start at login (--install/--run/--status/--remove)

Time range everywhere with --since 24h | 7d | 30d | all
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
