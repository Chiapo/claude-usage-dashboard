# CLAUDE.md

Arbeitsanweisungen für dieses Repository. Die README erklärt die Benutzung —
diese Datei erklärt, was beim Ändern schiefgehen kann.

## Worum es geht

`ctm` liest lokale Claude-Nutzungsdaten (Claude Code, Cowork, Plan-Quota,
optional OpenTelemetry), normalisiert sie in SQLite und wertet sie als CLI und
HTML-Dashboard aus. Alles offline, alles lokal.

## Harte Regeln

**Keine Dependencies.** `package.json` hat und bekommt keine `dependencies`.
Alles läuft auf Node-Bordmitteln: `node:sqlite` für die Datenbank, ein
selbstgeschriebener Protobuf-Reader für OTLP, handgeschriebenes SVG für Charts.
Wer eine Bibliothek einführt, bricht die Installationsfreiheit des Tools.

**Deutsch.** Kommentare, CLI-Ausgaben und Dashboard-Texte sind deutsch,
Bezeichner englisch. Keine Emoji in der Ausgabe. Umlaute in CLI-Ausgaben
vermeiden (`ae`/`oe`/`ue`) — Windows-Konsolen zeigen sie je nach Codepage falsch;
im Dashboard sind sie erwünscht.

**Kommentare erklären das Warum.** Jede nicht offensichtliche Stelle hat einen
Satz dazu, welches Problem sie löst. Das ist hier keine Kosmetik: fast jede
Zeile mit einer Sonderbehandlung geht auf einen echten Messbefund zurück.

## Die fünf Korrektheits-Invarianten

Werden diese verletzt, sind alle Zahlen falsch — meist ohne dass etwas abstürzt.

1. **Dedup über `requestId + messageId`.** Transkripte hängen dieselbe
   Assistant-Message mehrfach an. Gemessen: 2 855 Zeilen für 1 484 echte
   Requests. Ohne Dedup sind die Output-Tokens **+139 %** zu hoch.
   Umgesetzt in `normalize.mjs:dedupKey` und als Primärschlüssel in `requests`.

2. **`model === '<synthetic>'` ausschließen.** Lokale Fehlermeldungen ohne
   echte Kosten. Siehe `normalize.mjs:isBillableAssistantLine`.

3. **Cache-Writes nach Laufzeit trennen.** `ephemeral_1h` kostet 2× Basispreis,
   `ephemeral_5m` 1,25×. In der Praxis sind ~95 % der Writes 1h-Cache — wer die
   Felder zusammenwirft, rechnet zweistellig falsch.

4. **Transkripte und Audit-Logs nie addieren.** `requests` ist die atomare
   Faktentabelle (eine Zeile pro API-Request). Die `turns`-Tabelle aus den
   Cowork-Audit-Logs beschreibt *dieselben* Requests als Turn-Aggregat und dient
   ausschließlich als Ground Truth und für Turn-Metadaten. Niemals in
   Kostensummen einbeziehen.

5. **Preise werden kalibriert, nicht angenommen.** `ctm verify` rechnet die
   Preistabelle gegen Anthropics eigene `total_cost_usd`-Werte. Aktuell: 0,00 %
   Abweichung für Opus 5, Opus 4.8, Sonnet 5, Sonnet 4.6 und Fable 5.
   **Dieses Gate muss nach jeder Änderung an `pricing.mjs`, `pricing.json` oder
   `normalize.mjs` grün bleiben.**

### Der Preis-Stichtag

`costUSD` in den Audit-Logs wird clientseitig von der CLI berechnet. Vor dem
**27.06.2026** nutzte die damalige CLI-Version eine andere Preisbasis; dort
weichen die Werte um 20–30 % ab und *kein* runder Preis passt. Diese Records
sind über `_groundTruthFrom` in `pricing.json` vom Gate ausgenommen. Ihre Kosten
werden mit heutigen Preisen gerechnet — die Semantik der $-Werte ist durchweg
„was würde dieser Verbrauch heute über die API kosten", nicht „was wurde
abgerechnet".

## Prüfen nach Änderungen

```bash
npm test                      # OTLP-Receiver: protobuf, JSON, gzip
node bin/ctm.mjs verify       # Preis-Gate gegen Ground Truth
node bin/ctm.mjs ingest       # muss idempotent sein: zweimal = gleiche Summen
node bin/ctm.mjs report --by surface
```

Bei Änderungen am Dashboard **immer im Browser nachmessen**, nicht nur
generieren. Der Validator prüft Farben, nicht Layout. Konkret zu prüfen:
Text-Kollisionen in Charts (Bounding-Boxen vergleichen), horizontaler Overflow,
Light- **und** Dark-Mode, und ob der Theme-Toggle in beide Richtungen gewinnt.

## Datenquellen und Join-Schlüssel

`<app-data>` = Datenverzeichnis der Claude-Desktop-App, zur Laufzeit gesucht
(`paths.mjs`), nie hart verdrahtet. Die konkreten Verzeichnisnamen stehen
ausschließlich dort — sie sind abgeleitet, nicht dokumentiert, und können sich
mit einem App-Update ändern. Wer sie anpassen muss, tut das an genau einer Stelle.

| Tabelle | Quelle | Join |
|---|---|---|
| `requests` | Transkripte aus `~/.claude/projects` und den Agent-Session-Verzeichnissen unter `<app-data>` | PK `requestId\|messageId` |
| `sessions` | Session-Metadateien beider Stores | `cliSessionId` = Dateiname der Transkripte |
| `turns`, `events` | `audit.jsonl` je Cowork-Session | `session_id` |
| `quota_samples` | Quota-Historie unter `<app-data>` | — |
| `otel_requests` | OTLP-Receiver | `request_id` = `requests.request_id` |

## Fallstricke, die schon zugeschlagen haben

**`TOK_SUM` muss `r.`-qualifiziert sein.** `otel_requests` hat gleichnamige
Token-Spalten wie `requests`. Jede Abfrage, die `TOK_SUM` benutzt, muss die
Faktentabelle als `r` aliasen — sonst „ambiguous column name" zur Laufzeit.

**Der Windows-Store-Redirect verdoppelt die Wurzeln.** Bei der Store-Variante
zeigen zwei verschiedene Pfade auf dieselben Dateien.
`paths.mjs:dedupeRoots` erkennt das über einen Marker-Fingerabdruck. Ohne das
wird alles doppelt geparst (Ergebnis bleibt korrekt, Laufzeit verdoppelt sich).

**Ein Verzeichnisdurchlauf für alle Quellen.** `scanSources()` sammelt
Transkripte, Audit-Logs und Session-Metadaten in einem Durchgang. Das
Cowork-Verzeichnis hat über tausend Dateien; drei separate Durchläufe waren der
größte Posten im Leerlauf. Neue Quellen dort einhängen, nicht separat walken.

**Leerlauf-Budget: ~90 ms pro Zyklus.** Der Live-Server läuft dauerhaft.
Alles, was sich nicht geändert hat, wird über `ingest_state` (Größe + mtime)
übersprungen — Quota-Datei, Session-Metadaten, Transkript-Bytes. Der
Intervall-Neuaufbau in `planUsage.mjs` läuft nur bei geänderter Signatur.
Wer eine Quelle hinzufügt, baut die Überspringen-Prüfung mit ein.

**`schtasks /xml` braucht UTF-16 mit BOM.** Sonst schlägt der Import
kommentarlos fehl. Siehe `autostart.mjs`.

**Versteckte Konsole braucht den VBS-Shim.** Die `Hidden`-Einstellung der
Aufgabenplanung reicht bei Konsolenanwendungen nicht; `node.exe` bekommt
trotzdem ein Fenster. Deshalb `scripts/run-hidden.vbs`.

**Der Tooltip-Knoten liegt außerhalb von `#app`.** Der Live-Server tauscht beim
Aktualisieren nur `#app` aus. Läge `#tip` darin, zeigten die einmal
registrierten Handler nach dem ersten Austausch auf entfernte Knoten.

## Dashboard-Farben

Die Palette ist gegen Light- und Dark-Surface validiert (Kontrast, Chroma,
Farbfehlsichtigkeit). Kategoriale Slots werden in fester Reihenfolge vergeben,
nie zyklisch: Slot 1 blau, 2 orange, 3 aqua. Wer Serien hinzufügt, validiert die
Palette neu und ergänzt Legende plus direkte Labels — Aqua liegt im Light-Mode
unter 3:1 Kontrast und trägt Bedeutung deshalb nie über Farbe allein.

Kein Dual-Axis-Chart. Werte in Tabellen und Achsen mit
`font-variant-numeric: tabular-nums`.

## Was das Tool nicht kann

Diese Grenzen sind gemessen, nicht vermutet — nicht versuchen, sie zu
„beheben", ohne die Datenlage neu zu prüfen:

- **claude.ai-Chat und Design liefern clientseitig keine Token-Daten.** Die
  IndexedDB der Web-App enthält null Treffer für `input_tokens`, `five_hour`
  oder `usage_limit`. Sie erscheinen ausschließlich als Quota-Residual, in
  Prozentpunkten, nie in Tokens.
- **OTEL erfasst nur ab Aktivierung und nur Claude Code.** Cowork läuft in einer
  VM, die den `env`-Block aus `settings.json` nicht erbt.
- **Kosten sind API-Äquivalent, keine Rechnung.**
- **`report --tools` ist eine Näherung**: die Kosten gelten für den ganzen
  Request, nicht für das einzelne Tool. Exakt geht nur über `--by skill`/`--by mcp`.
