// Erzeugt den env-Block fuer ~/.claude/settings.json.
//
// Shell-Variablen reichen nicht: Claude Code laeuft hier ueber die Desktop-App
// (und Cowork zusaetzlich in einer VM), die keine Shell-Umgebung erbt. Der
// env-Block in settings.json ist der Weg, der die Sessions tatsaechlich erreicht.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const SETTINGS_FILE = path.join(os.homedir(), '.claude', 'settings.json');

export function otelEnv({ port = 4318 } = {}) {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_LOGS_EXPORTER: 'otlp',
    // Metriken sind Aggregate ohne Request-Bezug - die Attribution steckt in
    // den Log-Events. Aus lassen spart Overhead.
    OTEL_METRICS_EXPORTER: 'none',
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://localhost:${port}`,
    OTEL_LOGS_EXPORT_INTERVAL: '5000',
  };
}

export function readSettings(file = SETTINGS_FILE) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Fuegt den env-Block ein, ohne bestehende Schluessel zu verlieren. */
export function applySettings({ port = 4318, file = SETTINGS_FILE } = {}) {
  const existing = readSettings(file) || {};
  const before = JSON.stringify(existing, null, 2);

  const backup = `${file}.backup.${Date.now()}`;
  if (fs.existsSync(file)) fs.copyFileSync(file, backup);

  const next = { ...existing, env: { ...(existing.env || {}), ...otelEnv({ port }) } };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');

  return { file, backup: fs.existsSync(backup) ? backup : null, before, after: JSON.stringify(next, null, 2) };
}

/** Entfernt die von uns gesetzten Variablen wieder. */
export function removeSettings({ file = SETTINGS_FILE } = {}) {
  const existing = readSettings(file);
  if (!existing || !existing.env) return { file, changed: false };
  const backup = `${file}.backup.${Date.now()}`;
  fs.copyFileSync(file, backup);

  const env = { ...existing.env };
  for (const k of Object.keys(otelEnv())) delete env[k];
  const next = { ...existing };
  if (Object.keys(env).length) next.env = env;
  else delete next.env;

  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return { file, backup, changed: true };
}

export function currentStatus({ file = SETTINGS_FILE } = {}) {
  const s = readSettings(file);
  const env = s?.env || {};
  const want = otelEnv();
  const enabled = env.CLAUDE_CODE_ENABLE_TELEMETRY === '1';
  const mismatches = Object.entries(want)
    .filter(([k, v]) => k !== 'OTEL_EXPORTER_OTLP_ENDPOINT' && env[k] !== undefined && env[k] !== v)
    .map(([k, v]) => ({ key: k, is: env[k], soll: v }));
  return { exists: !!s, enabled, env, mismatches, endpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT || null };
}
