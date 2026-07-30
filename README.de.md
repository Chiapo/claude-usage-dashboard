# Claude Usage Dashboard (`ctm`)

Lokales Usage-Monitoring für **Claude Code** und **Cowork**, plus Plan-Quota mit
Residual-Spur für claude.ai-Chat und Design. Keine Dependencies, keine Cloud,
läuft komplett offline.

*[English version](README.md)*

```bash
node bin/ctm.mjs serve       # Live-Dashboard auf http://localhost:8791
```

Das ist der Normalfall: einmal starten, Browser offen lassen. Der Server prüft
alle 5 Minuten auf neue Daten, die Seite aktualisiert sich selbst — ohne Reload,
ohne Verlust der Scrollposition. Kein manuelles `ctm dashboard` mehr.

**Ressourcenverbrauch:** ein Leerlauf-Zyklus kostet ~98 ms CPU, bei 5 Minuten
Intervall also **1,2 Sekunden CPU pro Stunde** (0,03 % eines Kerns). Der Prozess
läuft mit Priorität *BelowNormal* und ruht komplett, solange kein Browser
zuschaut — der nächste Seitenaufruf holt das nach. Intervall anpassen mit
`--every <Sekunden>`.

```bash
node bin/ctm.mjs verify      # Preise gegen Anthropics Kostenangaben prüfen
node bin/ctm.mjs dashboard   # statische HTML-Datei (zum Verschicken/Archivieren)
```

Voraussetzung: Node ≥ 22.5 (nutzt das eingebaute `node:sqlite`). Getestet mit Node 24.16.

## Wie es aussieht

![Überblick: Plan-Quota, API-Äquivalent, Token-Aufschlüsselung und Kosten pro Tag](docs/dashboard-overview.png)

Der Kopf beantwortet zwei verschiedene Fragen nebeneinander: *kann ich weiterarbeiten*
(die beiden Quota-Fenster) und *was hat das gekostet* (API-Äquivalent). Das Token-Panel
zeigt, warum die Antworten auseinandergehen — Cache-Read ist 96 % der Menge, aber nur
ein Bruchteil der Kosten, während Output mengenmäßig kaum auffällt und der teuerste
Posten ist.

![Quota-Aufteilung inklusive Residual-Spur für claude.ai-Chat und Design](docs/quota-attribution.png)

Die Quota zählt org-weit, also lief alles, was sich zeitlich nicht auf lokale Code-
oder Cowork-Requests zurückführen lässt, in claude.ai-Chat oder Design — die grüne
Spur. Tage, an denen die Desktop-App zu war, erscheinen als Messlücke statt still
als Null.

## Befehle

| Befehl | Zweck |
|---|---|
| `ctm ingest` | Alle Quellen einlesen. Ein Verzeichnisdurchlauf, dann nur neu angehängte Bytes; unveränderte Dateien werden nicht einmal geöffnet. |
| `ctm report --by <dim>` | `project`, `session`, `model`, `surface`, `day`, `week`, `hour`, `effort`, `origin`, `branch` — mit OTEL zusätzlich `skill`, `agent`, `mcp`, `mcptool`, `plugin`, `source` |
| `ctm report --by <dim> --tokens` | volle Token-Aufschlüsselung: Input / Output / Cache-Read / Cache-Write |
| `ctm report --cache` | Cache-Effizienz: Read:Write, 1h/5m-Anteil, Compactions |
| `ctm report --sessions` | Top-Sessions mit lesbaren Titeln |
| `ctm report --tools` | Tool-Nutzung mit Kosten und Tokens (Näherung, siehe unten) |
| `ctm quota` | 5h-/Wochen-Fenster, Reset-Zeit, Burn-Rate |
| `ctm quota --split` | Aufteilung: Code / Cowork / Chat+Design / Messlücken |
| `ctm serve [--every s]` | **Live-Dashboard**: lädt nach und aktualisiert sich selbst (Standard alle 300 s) |
| `ctm serve --no-ingest` | Live-Ansicht ohne Nachladen (nur Änderungen an der DB) |
| `ctm dashboard` | Statische, self-contained HTML-Datei |
| `ctm watch --every 30` | Live-Monitor im Terminal |
| `ctm otel` | OTLP-Receiver für Skill-/Agent-/MCP-Attribution |
| `ctm otel-setup` | env-Block für `settings.json` (`--write`, `--status`, `--remove`) |
| `ctm autostart` | Beim Windows-Login starten (`--install`, `--run`, `--status`, `--remove`) |
| `ctm verify` | Kalibrierungs-Gate gegen Ground Truth |
| `ctm calibrate` | Unbekannte Modellpreise per Least-Squares fitten |
| `ctm recost` | Kosten nach Preisänderung neu rechnen (ohne Neuparsen) |
| `npm test` | Tests des OTLP-Receivers (protobuf, JSON, gzip) |

Zeitraum überall: `--since 24h | 7d | 30d | all`

## Datenquellen

Alle lokal, alle verifiziert. `<app-data>` steht für das Datenverzeichnis der
Claude-Desktop-App; es liegt je nach Installationsart an unterschiedlichen
Stellen und wird zur Laufzeit gesucht (`src/paths.mjs`), nie hart verdrahtet.

| Quelle | Pfad | Liefert |
|---|---|---|
| Claude-Code-Transkripte | `~/.claude/projects/**/*.jsonl` | Tokens, Modell, Effort, cwd, Branch, Tools |
| Code-Session-Meta | `<app-data>/<code-sessions>/**/*.json` | Titel, `cliSessionId` (Join-Key) |
| Cowork-Transkripte | `<app-data>/<agent-sessions>/**/.claude/projects/**/*.jsonl` | wie oben |
| Cowork-Audit | `<app-data>/<agent-sessions>/**/audit.jsonl` | **`total_cost_usd`** (Ground Truth), Rate-Limits, Compactions, Thinking-Tokens |
| Cowork-Session-Meta | `<app-data>/<agent-sessions>/**/*.json` | Titel, `scheduledTaskId`, Space |
| Plan-Quota | `<app-data>/<quota-history>.json` | 5-Min-Samples: 5h-Fenster (`fh`) und 7-Tage-Fenster (`sd`) in % |

Die konkreten Verzeichnis- und Dateinamen stehen in `src/paths.mjs`. Sie sind
nicht dokumentiert, sondern abgeleitet — bei einem App-Update können sie sich
ändern. `ctm ingest` sagt, wenn es eine Quelle nicht findet.

Die Quota-Datei wird von der App nach ~10 Tagen gekürzt. `ctm ingest` merged sie
idempotent ins Archiv — **je öfter du ingestest, desto länger deine Historie.**

## Warum die Zahlen stimmen

Fünf Fallen, die alle abgesichert sind:

1. **Deduplizierung.** Transkripte hängen dieselbe Assistant-Message mehrfach an.
   Gemessen: 2 855 Zeilen → 1 484 eindeutige. Ohne Dedup über
   `requestId + messageId` sind die Output-Tokens **+139 %** zu hoch.
2. **`<synthetic>` ausgeschlossen** — lokale Fehlermeldungen, keine echten Kosten.
3. **Cache-Writes nach Laufzeit getrennt.** `ephemeral_1h` kostet 2× Basispreis,
   `ephemeral_5m` nur 1,25×. In der Praxis sind ~95 % der Writes 1h-Cache;
   wer das zusammenwirft, rechnet deutlich falsch.
4. **Transkripte und Audit-Logs werden nicht addiert.** Die Transkripte sind die
   atomare Faktentabelle; die `result`-Records aus den Audit-Logs beschreiben
   dieselben Requests als Turn-Aggregat und dienen ausschließlich als Ground
   Truth und für Turn-Metadaten.
5. **Preise kalibriert, nicht geraten.** `ctm verify` rechnet die Preistabelle
   gegen Anthropics eigene `total_cost_usd`-Angaben. Aktueller Stand: **0,00 %
   Abweichung** für Opus 5, Opus 4.8, Sonnet 5, Sonnet 4.6 und Fable 5.

### Der Preis-Stichtag

`costUSD` wird clientseitig von der CLI berechnet. Vor dem **27.06.2026** nutzte
die damalige Version (2.1.170) eine andere Preisbasis — dort weichen die
gemeldeten Werte um 20–30 % ab, und *kein* runder Preis passt. Ab dem 27.06.
stimmen alle Modelle exakt. Diese Records sind daher vom Gate ausgenommen; ihre
Kosten werden mit heutigen Preisen gerechnet. Semantik der $-Werte ist durchweg:
**was würde dieser Verbrauch heute über die API kosten.**

## Chat und Design: was geht und was nicht

claude.ai-Chat und Claude Design liefern dem Client **keine Token-Daten** — das
ist strukturell, nicht ein Suchfehler (die IndexedDB der Web-App enthält null
Treffer für `input_tokens`, `five_hour`, `usage_limit`). Erfasst werden sie
indirekt:

Die Plan-Quota zählt org-weit über alle Oberflächen. Was zeitlich nicht auf
lokale Code-/Cowork-Requests zurückführbar ist, lief woanders. Regeln:

- Nur **positive** Quota-Deltas zählen; Fenster-Resets werden übersprungen.
- Messlücken (App war zu) werden als `unknown` markiert, **nicht** als Null.
- Einheit sind **Quota-Prozentpunkte, keine Tokens** — Quota-% ist nicht linear
  in Tokens. Die $-Hochrechnung im Dashboard ist als Schätzwert gekennzeichnet.

Grenzen, ehrlich: Verbrauch über Mobile oder einen zweiten Rechner landet in
derselben Spur. Chat, der *gleichzeitig* mit lokaler Arbeit läuft, ist nicht
abtrennbar und fehlt im Residual. Die Spur ist eine Näherung, kein Messwert.

## OpenTelemetry: Skill-, Agent- und MCP-Attribution

Die Transkripte sagen nicht, *welcher Skill* oder *welcher MCP-Server* einen
Request verursacht hat. Diese Zuordnung gibt es nur über das Event
`claude_code.api_request`, das neben Tokens und Kosten auch `skill.name`,
`agent.name`, `plugin.name`, `mcp_server.name`, `mcp_tool.name` und
`query_source` trägt.

Claude Code hat **keinen File-Exporter** (nur `otlp`, `prometheus`, `console`,
`none`), deshalb nimmt `ctm otel` die Events als OTLP/HTTP-Server selbst
entgegen — protobuf und JSON, jeweils optional gzip-komprimiert, ohne
Fremdbibliothek.

```bash
ctm otel-setup            # zeigt den env-Block
ctm otel-setup --write    # trägt ihn in ~/.claude/settings.json ein (mit Backup)
ctm otel                  # Receiver starten (Port 4318)
# danach Claude Code neu starten
ctm report --by skill
ctm report --by mcp
```

Shell-Variablen reichen nicht: die Desktop-App erbt keine Shell-Umgebung, der
`env`-Block in `settings.json` ist der Weg, der die Sessions erreicht.
Rückgängig mit `ctm otel-setup --remove`.

### Autostart beim Login

Damit der Receiver nicht vergessen wird — läuft er nicht, versucht Claude Code
den Export trotzdem alle 5 Sekunden und scheitert still:

```bash
ctm autostart --install            # nur der Receiver
ctm autostart --install --with-dashboard   # zusätzlich das Live-Dashboard
ctm autostart --run                # sofort starten, ohne Neuanmeldung
ctm autostart --status
ctm autostart --remove
```

Registriert eine Aufgabe in der Windows-Aufgabenplanung: Start 20 Sekunden nach
dem Login, **ohne sichtbares Fenster** (ein VBS-Shim startet node.exe versteckt —
die `Hidden`-Einstellung der Aufgabenplanung allein reicht bei Konsolenanwendungen
nicht), Priorität *BelowNormal*, kein Zeitlimit, Neustart bei Absturz (3× im
Minutenabstand). Die Ausgabe landet in `logs/otel.log`, rotiert bei 2 MB.

**Grenzen, die bleiben:** Erfasst wird erst ab Aktivierung — rückwirkend geht
nichts. Und nur Claude Code: Cowork läuft in einer VM, die diese Konfiguration
nicht erbt.

Der Join an die Faktentabelle läuft über `request_id` (Anthropics Request-ID aus
dem Response-Header). `ctm report --by skill` weist die Abdeckungsquote aus, damit
ein `(kein Skill) 100 %` nicht wie ein Befund aussieht, wenn es fehlende Daten sind.

## Weitere Grenzen

- **Kosten sind API-Äquivalent, keine Rechnung.** Im Abo zahlst du die Pauschale.
- **Cowork in der Cloud** (rein im Browser auf claude.ai) schreibt nichts lokal
  und landet im Residual. Abgedeckt ist Cowork über die Desktop-App/lokale VM.
- **`report --tools` ist eine Näherung.** Aus Transkripten lässt sich ein
  Tool-Aufruf nur der Message zurechnen, in der er steht — die Kosten gelten für
  den ganzen Request, nicht für das einzelne Tool. Die exakte Zuordnung liefert
  der OTEL-Layer über `--by mcp` / `--by skill`.
- **Quota-Historie beginnt beim ersten Ingest**; Token-Historie reicht weiter zurück.

## Aufbau

```
bin/ctm.mjs            CLI
src/paths.mjs          Quellpfade auflösen (+ Entdopplung des Store-Redirects)
src/jsonl.mjs          inkrementelles JSONL-Lesen mit Byte-Offset
src/normalize.mjs      Dedup-Key, Faktentabellen-Zeilen
src/pricing.mjs        Preislogik, Least-Squares-Fit
src/store.mjs          SQLite-Schema (node:sqlite)
src/sources/*.mjs      je Quelle ein Reader
src/report.mjs         Aggregationen für CLI und Dashboard
src/dashboard.mjs      HTML/SVG-Renderer
src/dashboardServer.mjs Live-Server: Ingest-Timer, Versionszähler, /api/state
src/verify.mjs         Kalibrierungs-Gate, recost
src/protobuf.mjs       minimaler Protobuf-Wire-Reader (für OTLP)
src/otlp.mjs           OTLP-Logs dekodieren (protobuf + JSON)
src/otelReceiver.mjs   OTLP/HTTP-Server
src/otelSetup.mjs      env-Block für settings.json
src/autostart.mjs      Windows-Aufgabenplanung (Login-Autostart)
scripts/run-hidden.vbs Shim, der node.exe ohne Konsolenfenster startet
test/otel.test.mjs     Receiver-Tests
logs/                  Ausgabe der Hintergrundprozesse
pricing.json           Preise mit Herkunftsangabe je Modell
data/ctm.db            SQLite-Archiv
```

## Mitwirken

Siehe [CONTRIBUTING.md](CONTRIBUTING.md) — die Korrektheits-Invarianten, wie man
eine Aenderung prueft, und die Fallstricke, die schon zugeschlagen haben. Lohnt
sich, bevor man an der Preis- oder Dedup-Logik etwas aendert.

## Lizenz

MIT — siehe [LICENSE](LICENSE).
