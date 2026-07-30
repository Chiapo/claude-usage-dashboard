// Autostart ueber die Windows-Aufgabenplanung.
//
// Registriert wird per XML statt per schtasks-Flags, weil nur so alle
// noetigen Eigenschaften gesetzt werden koennen: verstecktes Fenster,
// kein Zeitlimit, Neustart nach Absturz, Prioritaet unter normal.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.join(HERE, '..');
const VBS = path.join(ROOT, 'scripts', 'run-hidden.vbs');
const CLI = path.join(ROOT, 'bin', 'ctm.mjs');
export const LOG_DIR = path.join(ROOT, 'logs');

export const TASKS = {
  otel: {
    name: 'ClaudeTokenMonitor-OtelReceiver',
    description:
      'Nimmt die OpenTelemetry-Events von Claude Code entgegen (Skill-, Agent- und MCP-Zuordnung).',
    args: (opts) => ['otel', '--port', String(opts.otelPort ?? 4318), '--log', path.join(LOG_DIR, 'otel.log')],
  },
  dashboard: {
    name: 'ClaudeTokenMonitor-Dashboard',
    description: 'Live-Dashboard des Claude Token Monitor auf localhost.',
    args: (opts) => [
      'serve',
      '--port',
      String(opts.dashboardPort ?? 8791),
      '--every',
      String(opts.every ?? 300),
      '--log',
      path.join(LOG_DIR, 'dashboard.log'),
    ],
  },
};

const esc = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function currentUser() {
  const domain = process.env.USERDOMAIN || os.hostname();
  const user = process.env.USERNAME || os.userInfo().username;
  return `${domain}\\${user}`;
}

function buildXml({ description, argv }) {
  const user = currentUser();
  // wscript.exe startet den VBS-Shim, der wiederum node.exe versteckt startet.
  const args = [VBS, process.execPath, CLI, ...argv].map((a) => `"${a}"`).join(' ');

  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${esc(description)}</Description>
    <URI>\\${esc('ClaudeTokenMonitor')}</URI>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${esc(user)}</UserId>
      <Delay>PT20S</Delay>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${esc(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>wscript.exe</Command>
      <Arguments>${esc(args)}</Arguments>
      <WorkingDirectory>${esc(ROOT)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

function schtasks(args, { allowFail = false } = {}) {
  try {
    return {
      ok: true,
      out: execFileSync('schtasks.exe', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    };
  } catch (e) {
    if (!allowFail) throw e;
    return { ok: false, out: String(e.stdout || '') + String(e.stderr || e.message) };
  }
}

export function installTask(key, opts = {}) {
  const def = TASKS[key];
  if (!def) throw new Error(`Unbekannte Aufgabe: ${key}`);
  if (process.platform !== 'win32') throw new Error('Autostart ist derzeit nur fuer Windows umgesetzt.');
  if (!fs.existsSync(VBS)) throw new Error(`Fehlt: ${VBS}`);

  fs.mkdirSync(LOG_DIR, { recursive: true });

  const xml = buildXml({ description: def.description, argv: def.args(opts) });
  const tmp = path.join(os.tmpdir(), `ctm-task-${key}-${Date.now()}.xml`);
  // schtasks /xml erwartet UTF-16 mit BOM.
  fs.writeFileSync(tmp, '﻿' + xml, 'utf16le');

  try {
    schtasks(['/Create', '/TN', def.name, '/XML', tmp, '/F']);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* egal */
    }
  }
  return { name: def.name, log: path.join(LOG_DIR, key === 'otel' ? 'otel.log' : 'dashboard.log') };
}

export function removeTask(key) {
  const def = TASKS[key];
  const r = schtasks(['/Delete', '/TN', def.name, '/F'], { allowFail: true });
  return { name: def.name, removed: r.ok };
}

export function runTaskNow(key) {
  const def = TASKS[key];
  const r = schtasks(['/Run', '/TN', def.name], { allowFail: true });
  return { name: def.name, started: r.ok, out: r.out };
}

export function taskStatus(key) {
  const def = TASKS[key];
  const r = schtasks(['/Query', '/TN', def.name, '/FO', 'LIST'], { allowFail: true });
  if (!r.ok) return { name: def.name, exists: false };
  const field = (label) => {
    const m = new RegExp(`^${label}:\\s*(.+)$`, 'mi').exec(r.out);
    return m ? m[1].trim() : null;
  };
  return {
    name: def.name,
    exists: true,
    status: field('Status') || field('Statys') || field('Status'),
    nextRun: field('Next Run Time') || field('Nächste Laufzeit'),
    lastRun: field('Last Run Time') || field('Letzte Laufzeit'),
    lastResult: field('Last Result') || field('Letztes Ergebnis'),
  };
}
