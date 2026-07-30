# Contributing

The README explains how to use the tool — this file explains what breaks when
you change it. It applies to every change, whether a person or an agent makes
it; Claude Code picks it up through `CLAUDE.md`, which imports this file.

Little of what follows is style preference. Nearly every rule traces back to a
measurement that showed the obvious approach was wrong.

## What this is

`ctm` reads local Claude usage data (Claude Code, Cowork, plan quota, optionally
OpenTelemetry), normalises it into SQLite and reports on it via a CLI and an HTML
dashboard. Everything offline, everything local.

## Hard rules

**No dependencies.** `package.json` has no `dependencies` and must not gain any.
Everything runs on Node built-ins: `node:sqlite` for storage, a hand-written
protobuf reader for OTLP, hand-written SVG for charts. Introducing a library
breaks the tool's install-anywhere property.

**English.** Comments, CLI output and dashboard text are English. Avoid
non-ASCII characters in CLI output — Windows consoles mangle them depending on
the active code page. The dashboard is HTML and may use them freely. No emoji in
output.

**Comments explain the why.** Every non-obvious spot carries one sentence about
which problem it solves. That is not decoration here: nearly every special case
traces back to a measured finding.

## The five correctness invariants

Violate these and every number is wrong — usually without anything crashing.

1. **Deduplicate on `requestId + messageId`.** Transcripts append the same
   assistant message more than once. Measured: 2,855 lines for 1,484 actual
   requests. Without dedup, output tokens are **139 % too high**. Implemented in
   `normalize.mjs:dedupKey` and as the primary key of `requests`.

2. **Exclude `model === '<synthetic>'`.** Local error messages with no real
   cost. See `normalize.mjs:isBillableAssistantLine`.

3. **Separate cache writes by lifetime.** `ephemeral_1h` costs 2× the base
   price, `ephemeral_5m` only 1.25×. In practice ~95 % of writes are 1h cache —
   merging the fields is off by a double-digit percentage.

4. **Never sum transcripts and audit logs.** `requests` is the atomic fact table
   (one row per API request). The `turns` table from the Cowork audit logs
   describes *the same* requests as a per-turn aggregate and exists only as
   ground truth and for turn metadata. Never include it in cost sums.

5. **Prices are calibrated, not assumed.** `ctm verify` checks the price table
   against Anthropic's own `total_cost_usd` values. Currently 0.00 % deviation
   for Opus 5, Opus 4.8, Sonnet 5, Sonnet 4.6 and Fable 5.
   **This gate must stay green after any change to `pricing.mjs`,
   `pricing.json` or `normalize.mjs`.**

### The pricing cutoff

`costUSD` in the audit logs is computed client-side by the CLI. Before
**2026-06-27** the CLI version in use applied a different price basis; values
there deviate by 20–30 % and *no* round price fits. Those records are excluded
from the gate via `_groundTruthFrom` in `pricing.json`. Their cost is computed at
today's prices — the semantics of every dollar figure is "what this usage would
cost through the API today", not "what was billed".

## Verifying changes

```bash
npm test                      # OTLP receiver: protobuf, JSON, gzip
node bin/ctm.mjs verify       # price gate against ground truth
node bin/ctm.mjs ingest       # must be idempotent: twice = same totals
node bin/ctm.mjs report --by surface
```

For dashboard changes **always measure in the browser**, don't just regenerate.
The palette validator checks colour, not layout. Specifically: text collisions
inside charts (compare bounding boxes), horizontal overflow, light **and** dark
mode, and whether the theme toggle wins in both directions.

## Data sources and join keys

`<app-data>` is the Claude desktop app's data directory, located at runtime
(`paths.mjs`), never hard-coded. The concrete directory names live there and
nowhere else — they are derived, not documented, and may change with an app
update. Anyone who needs to adjust them does so in exactly one place.

| Table | Source | Join |
|---|---|---|
| `requests` | transcripts from `~/.claude/projects` and the agent-session directories under `<app-data>` | PK `requestId\|messageId` |
| `sessions` | session metadata files of both stores | `cliSessionId` = transcript filename |
| `turns`, `events` | `audit.jsonl` per Cowork session | `session_id` |
| `quota_samples` | quota history under `<app-data>` | — |
| `otel_requests` | OTLP receiver | `request_id` = `requests.request_id` |

## Traps that have already bitten

**`TOK_SUM` must be `r.`-qualified.** `otel_requests` has token columns with the
same names as `requests`. Every query using `TOK_SUM` must alias the fact table
as `r` — otherwise "ambiguous column name" at runtime.

**The Windows store redirect duplicates the roots.** On the store variant two
different paths point at the same files. `paths.mjs:dedupeRoots` detects this via
a marker fingerprint. Without it everything is parsed twice (results stay
correct, runtime doubles).

**One directory pass for all sources.** `scanSources()` collects transcripts,
audit logs and session metadata in a single traversal. The Cowork directory holds
over a thousand files; three separate passes were the biggest idle-time cost.
Hook new sources in there rather than walking separately.

**Idle budget: ~90 ms per cycle.** The live server runs continuously. Anything
unchanged is skipped via `ingest_state` (size + mtime) — quota file, session
metadata, transcript bytes. The interval rebuild in `planUsage.mjs` only runs when
its signature changed. Whoever adds a source builds in the skip check.

**`schtasks /xml` requires UTF-16 with BOM.** Otherwise the import fails
silently. See `autostart.mjs`.

**A hidden console needs the VBS shim.** The scheduler's `Hidden` setting is not
enough for console applications; `node.exe` gets a window anyway. Hence
`scripts/run-hidden.vbs`.

**The tooltip node lives outside `#app`.** The live server swaps only `#app` on
refresh. If `#tip` were inside it, the once-registered handlers would point at
removed nodes after the first swap.

## Dashboard colours

The palette is validated against both light and dark surfaces (contrast, chroma,
colour-vision deficiency). Categorical slots are assigned in fixed order, never
cycled: slot 1 blue, 2 orange, 3 aqua. Anyone adding series re-validates the
palette and ships a legend plus direct labels — aqua sits below 3:1 contrast in
light mode and therefore never carries meaning through colour alone.

No dual-axis charts. Values in tables and axes use
`font-variant-numeric: tabular-nums`.

## What the tool cannot do

These limits are measured, not assumed — don't try to "fix" them without
re-checking the data situation:

- **claude.ai chat and Design expose no token data to the client.** The web app's
  IndexedDB contains zero hits for `input_tokens`, `five_hour` or `usage_limit`.
  They appear solely as a quota residual, in percentage points, never in tokens.
- **OTEL captures only from activation onward, and only Claude Code.** Cowork
  runs in a VM that does not inherit the `env` block from `settings.json`.
- **Costs are API-equivalent, not a bill.**
- **`report --tools` is an approximation**: the cost applies to the whole
  request, not the individual tool. Exact attribution only via
  `--by skill` / `--by mcp`.

## Translations

The German README (`README.de.md`) is a translation of `README.md` and needs to
be updated alongside it. Everything else — code, comments, output — is English
only.
