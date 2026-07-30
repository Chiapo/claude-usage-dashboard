# Claude Usage Dashboard (`ctm`)

Local usage monitoring for **Claude Code** and **Cowork**, plus plan quota with a
residual trace for claude.ai chat and Design. Zero dependencies, no cloud,
works entirely offline.

*[Deutsche Fassung](README.de.md)*

```bash
node bin/ctm.mjs serve       # live dashboard at http://localhost:8791
```

That's the normal case: start it once, leave the browser open. The server checks
for new data every 5 minutes and the page refreshes itself — no reload, no lost
scroll position.

```bash
node bin/ctm.mjs verify      # check prices against Anthropic's own cost figures
node bin/ctm.mjs dashboard   # static HTML file (to archive or send)
```

**Resource usage:** an idle cycle costs ~98 ms of CPU, so at a 5-minute interval
that's **1.2 seconds of CPU per hour** (0.03 % of one core). The process runs at
*BelowNormal* priority and sleeps entirely while no browser is watching — the
next page load catches up. Adjust with `--every <seconds>`.

Requires Node ≥ 22.5 (uses the built-in `node:sqlite`). Tested on Node 24.16.
Windows is the primary target; the readers are platform-neutral, but autostart
is Windows-only for now.

## What it looks like

![Overview: plan quota, API-equivalent cost, token breakdown and cost per day](docs/dashboard-overview.png)

The header answers two different questions side by side: *can I keep working* (the
two quota windows) and *what did this cost* (API-equivalent). The token panel shows
why those answers diverge — cache read is 96 % of the volume but a fraction of the
bill, while output barely registers by volume and is the most expensive line item.

![Plan quota attribution including the residual trace for claude.ai chat and Design](docs/quota-attribution.png)

Quota is counted org-wide, so whatever cannot be traced in time to a local Code or
Cowork request ran in claude.ai chat or Design — the green trace. Days on which the
desktop app was closed are reported as measurement gaps instead of being silently
counted as zero.

## Commands

| Command | Purpose |
|---|---|
| `ctm ingest` | Read all sources. One directory pass, then only newly appended bytes; unchanged files are never opened. |
| `ctm report --by <dim>` | `project`, `session`, `model`, `surface`, `day`, `week`, `hour`, `effort`, `origin`, `branch` — with OTEL also `skill`, `agent`, `mcp`, `mcptool`, `plugin`, `source` |
| `ctm report --by <dim> --tokens` | Full token breakdown: input / output / cache read / cache write |
| `ctm report --cache` | Cache efficiency: read-to-write ratio, 1h/5m share, compactions |
| `ctm report --sessions` | Top sessions with readable titles |
| `ctm report --tools` | Tool usage with cost and tokens (approximate, see below) |
| `ctm quota` | 5-hour and weekly windows, reset time, burn rate |
| `ctm quota --split` | Breakdown: Code / Cowork / chat+Design / measurement gaps |
| `ctm serve [--every s]` | **Live dashboard**: reloads and refreshes itself (default every 300 s) |
| `ctm serve --no-ingest` | Live view without re-reading sources (database changes only) |
| `ctm dashboard` | Static, self-contained HTML file |
| `ctm watch [--every s]` | Live monitor in the terminal |
| `ctm otel` | OTLP receiver for skill / agent / MCP attribution |
| `ctm otel-setup` | env block for `settings.json` (`--write`, `--status`, `--remove`) |
| `ctm autostart` | Start at Windows login (`--install`, `--run`, `--status`, `--remove`) |
| `ctm verify` | Calibration gate against ground truth |
| `ctm calibrate` | Fit unknown model prices by least squares |
| `ctm recost` | Recompute costs after a price change (without re-parsing) |
| `npm test` | OTLP receiver tests (protobuf, JSON, gzip) |

Time range everywhere: `--since 24h | 7d | 30d | all`

## Data sources

All local, all verified. `<app-data>` stands for the Claude desktop app's data
directory; it lives in different places depending on how the app was installed
and is located at runtime (`src/paths.mjs`), never hard-coded.

| Source | Path | Provides |
|---|---|---|
| Claude Code transcripts | `~/.claude/projects/**/*.jsonl` | tokens, model, effort, cwd, branch, tools |
| Code session metadata | `<app-data>/<code-sessions>/**/*.json` | title, `cliSessionId` (join key) |
| Cowork transcripts | `<app-data>/<agent-sessions>/**/.claude/projects/**/*.jsonl` | same as above |
| Cowork audit logs | `<app-data>/<agent-sessions>/**/audit.jsonl` | **`total_cost_usd`** (ground truth), rate limits, compactions, thinking tokens |
| Cowork session metadata | `<app-data>/<agent-sessions>/**/*.json` | title, `scheduledTaskId`, space |
| Plan quota | `<app-data>/<quota-history>.json` | 5-minute samples: 5-hour window (`fh`) and 7-day window (`sd`) in % |

The concrete directory and file names live in `src/paths.mjs`. They are derived,
not documented — an app update may change them. `ctm ingest` tells you when a
source is missing.

The quota file is pruned by the app after roughly 10 days. `ctm ingest` merges it
into the archive idempotently — **the more often you ingest, the longer your
history.**

## Why the numbers are right

Five traps, all of them guarded:

1. **Deduplication.** Transcripts append the same assistant message more than
   once. Measured: 2,855 lines for 1,484 actual requests. Without deduplicating
   on `requestId + messageId`, output tokens come out **139 % too high**.
2. **`<synthetic>` excluded** — those are local error messages, not real cost.
3. **Cache writes separated by lifetime.** `ephemeral_1h` costs 2× the base
   price, `ephemeral_5m` only 1.25×. In practice ~95 % of writes are 1h cache;
   lumping them together is off by a double-digit percentage.
4. **Transcripts and audit logs are never summed.** Transcripts are the atomic
   fact table; the `result` records in the audit logs describe the *same*
   requests as a per-turn aggregate and serve only as ground truth and for
   turn-level metadata.
5. **Prices are calibrated, not guessed.** `ctm verify` checks the price table
   against Anthropic's own `total_cost_usd` figures. Current state: **0.00 %
   deviation** for Opus 5, Opus 4.8, Sonnet 5, Sonnet 4.6 and Fable 5.

### The pricing cutoff

`costUSD` is computed client-side by the CLI. Before **2026-06-27** the CLI
version in use applied a different price basis — reported values deviate by
20–30 % there and *no* round price fits. From 2026-06-27 onward every model
matches exactly. Those earlier records are therefore excluded from the gate;
their cost is computed at today's prices. The semantics of every dollar figure
is: **what this usage would cost through the API today.**

## Chat and Design: what works and what doesn't

claude.ai chat and Claude Design provide **no token data** to the client — this
is structural, not a failed search (the web app's IndexedDB contains zero hits
for `input_tokens`, `five_hour` or `usage_limit`). They are captured indirectly:

Plan quota counts org-wide across all surfaces. Whatever cannot be traced in time
to local Code or Cowork requests happened somewhere else. The rules:

- Only **positive** quota deltas count; window resets are skipped.
- Measurement gaps (app was closed) are marked `unknown`, **not** zero.
- The unit is **quota percentage points, not tokens** — quota percent is not
  linear in tokens. The dollar extrapolation in the dashboard is labelled as an
  estimate.

Honest limits: usage from mobile or a second machine lands in the same trace.
Chat that runs *concurrently* with local work cannot be separated out and is
missing from the residual. The trace is an approximation, not a measurement.

## OpenTelemetry: skill, agent and MCP attribution

Transcripts don't say *which skill* or *which MCP server* caused a request. That
attribution exists only in the `claude_code.api_request` event, which carries
`skill.name`, `agent.name`, `plugin.name`, `mcp_server.name`, `mcp_tool.name` and
`query_source` alongside tokens and cost.

Claude Code has **no file exporter** (only `otlp`, `prometheus`, `console`,
`none`), so `ctm otel` accepts the events itself as an OTLP/HTTP server —
protobuf and JSON, each optionally gzip-compressed, without any third-party
library.

```bash
ctm otel-setup            # show the env block
ctm otel-setup --write    # write it to ~/.claude/settings.json (with backup)
ctm otel                  # start the receiver (port 4318)
# then restart Claude Code
ctm report --by skill
ctm report --by mcp
```

Shell variables are not enough: the desktop app does not inherit a shell
environment, so the `env` block in `settings.json` is the path that actually
reaches sessions. Undo with `ctm otel-setup --remove`.

### Autostart at login

So the receiver doesn't get forgotten — if it isn't running, Claude Code still
attempts the export every 5 seconds and fails silently:

```bash
ctm autostart --install                    # receiver only
ctm autostart --install --with-dashboard   # plus the live dashboard
ctm autostart --run                        # start now, without logging out
ctm autostart --status
ctm autostart --remove
```

Registers a Windows scheduled task: starts 20 seconds after login, **with no
visible window** (a VBS shim launches node.exe hidden — the scheduler's own
`Hidden` setting is not enough for console applications), *BelowNormal* priority,
no time limit, restart on crash (3 attempts, one minute apart). Output goes to
`logs/otel.log`, rotated at 2 MB.

**Remaining limits:** capture starts only once enabled — there is no
retroactive data. And Claude Code only: Cowork runs in a VM that does not inherit
this configuration.

The join to the fact table runs over `request_id` (Anthropic's request ID from
the response header). `ctm report --by skill` reports the coverage ratio, so that
`(no skill) 100 %` doesn't read like a finding when it's actually missing data.

## Further limits

- **Costs are API-equivalent, not a bill.** On a subscription you pay the flat
  rate; these figures show what the usage would have cost through the API —
  useful for spotting cost drivers and judging the subscription, not for
  accounting.
- **Cowork in the cloud** (purely in the browser on claude.ai) writes nothing
  locally and lands in the residual. What's covered is Cowork via the desktop
  app and its local VM.
- **`report --tools` is an approximation.** From transcripts a tool call can only
  be attributed to the message it appears in — the cost applies to the whole
  request, not to the individual tool. Exact attribution comes from the OTEL
  layer via `--by mcp` / `--by skill`.
- **Quota history starts at first ingest**; token history reaches further back.

## Layout

```
bin/ctm.mjs             CLI
src/paths.mjs           resolve source paths (+ de-duplicate the store redirect)
src/jsonl.mjs           incremental JSONL reading with byte offsets
src/normalize.mjs       dedup key, fact table rows
src/pricing.mjs         pricing logic, least-squares fit
src/store.mjs           SQLite schema (node:sqlite)
src/sources/*.mjs       one reader per source
src/report.mjs          aggregations for CLI and dashboard
src/dashboard.mjs       HTML/SVG renderer
src/dashboardServer.mjs live server: ingest timer, version counter, /api/state
src/verify.mjs          calibration gate, recost
src/protobuf.mjs        minimal protobuf wire reader (for OTLP)
src/otlp.mjs            decode OTLP logs (protobuf + JSON)
src/otelReceiver.mjs    OTLP/HTTP server
src/otelSetup.mjs       env block for settings.json
src/autostart.mjs       Windows scheduled task (login autostart)
scripts/run-hidden.vbs  shim that starts node.exe without a console window
test/otel.test.mjs      receiver tests
logs/                   output of background processes
pricing.json            prices with provenance per model
data/ctm.db             SQLite archive
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) — the correctness invariants, how to verify a
change, and the traps that have already bitten. Worth reading before touching
the pricing or deduplication logic.

## License

MIT — see [LICENSE](LICENSE).
