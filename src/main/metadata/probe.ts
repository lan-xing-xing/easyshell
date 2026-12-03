/**
 * System probing.
 *
 * Every session gets a side channel that runs a small script and returns
 * `key=value` lines. Nothing is injected into the user's shell unless the
 * caller explicitly asks for that, and the script never touches the terminal
 * the user is looking at.
 */

import { stripVTControlCharacters } from 'node:util';
import type { OsInfo, OsInfoField, OsInfoUnavailable } from '../../shared/types';
import { OS_INFO_FIELDS, withAvailability } from '../../shared/os-info';

/**
 * Script for any POSIX shell (local Linux/macOS, WSL, remote SSH).
 * Deliberately plain: no awk, no GNU-only flags, quoted for the JS literal.
 */
const POSIX_SCRIPT = [
  'echo "hostname=$(hostname 2>/dev/null || cat /proc/sys/kernel/hostname 2>/dev/null)"',
  'echo "fqdn=$(hostname -f 2>/dev/null)"',
  'echo "user=$(id -un 2>/dev/null || whoami)"',
  'echo "os=$( (. /etc/os-release 2>/dev/null && printf "%s" "$PRETTY_NAME") || uname -s )"',
  'echo "osVersion=$( (. /etc/os-release 2>/dev/null && printf "%s" "$VERSION_ID") )"',
  'echo "kernel=$(uname -sr 2>/dev/null)"',
  'echo "arch=$(uname -m 2>/dev/null)"',
  'echo "shell=$SHELL"',
  'echo "uptimeSeconds=$(cut -d. -f1 /proc/uptime 2>/dev/null)"',
  'echo "cpuCount=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null)"',
  'echo "memoryKb=$(grep MemTotal /proc/meminfo 2>/dev/null | tr -dc \'0-9\')"',
  'echo "timezone=$( (cat /etc/timezone 2>/dev/null) || date +%Z 2>/dev/null)"',
  'echo "ips=$( (hostname -I 2>/dev/null || ipconfig getifaddr en0 2>/dev/null) | tr " " "\\n" | cut -d/ -f1 | grep -v "^$" | grep -v "^127\\." | sort -u | paste -sd, -)"',
].join('; ');

export function posixProbeScript(): string {
  return POSIX_SCRIPT;
}

/** Script for Windows, run through PowerShell. */
const POWERSHELL_SCRIPT = String.raw`
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
function Read-ProbeField($key, [scriptblock]$read) {
  try {
    $value = & $read
    if ($null -ne $value -and "$value" -ne '') { "$key=$value" }
  } catch {
    $reason = 'unavailable'
    if ($_.CategoryInfo.Category -eq 'PermissionDenied' -or $_.Exception -is [System.UnauthorizedAccessException]) { $reason = 'permission-denied' }
    if ($key -eq 'memoryKb') { $key = 'memoryMb'; if ($systemReason -eq 'permission-denied') { $reason = $systemReason } }
    "unavailable.$key=$reason"
  }
}
$system = $null
$systemReason = 'unavailable'
try { $system = Get-CimInstance Win32_OperatingSystem -OperationTimeoutSec 3 } catch {
  if ($_.CategoryInfo.Category -eq 'PermissionDenied') { $systemReason = 'permission-denied' }
  try { $system = Get-WmiObject Win32_OperatingSystem } catch {}
}
Read-ProbeField 'hostname' { [Environment]::MachineName }
Read-ProbeField 'fqdn' {
  $network = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties()
  if ($network.DomainName) { "$($network.HostName).$($network.DomainName)" } else {
    $name = [Net.Dns]::GetHostEntry([string]::Empty).HostName
    if ($name.Contains('.')) { $name }
  }
}
Read-ProbeField 'user' { [Environment]::UserName }
Read-ProbeField 'os' {
  if ($system.Caption) { $system.Caption } else {
    try { (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').ProductName } catch { 'Microsoft Windows' }
  }
}
Read-ProbeField 'osVersion' { if ($system.Version) { $system.Version } else { [Environment]::OSVersion.Version.ToString() } }
Read-ProbeField 'kernel' { [Environment]::OSVersion.VersionString }
Read-ProbeField 'arch' { if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE } }
Read-ProbeField 'cpuCount' { [Environment]::ProcessorCount }
Read-ProbeField 'memoryKb' {
  if ($system.TotalVisibleMemorySize) { [long]$system.TotalVisibleMemorySize } else {
    try {
      Add-Type -AssemblyName Microsoft.VisualBasic
      [long]((New-Object Microsoft.VisualBasic.Devices.ComputerInfo).TotalPhysicalMemory / 1024)
    } catch { throw }
  }
}
Read-ProbeField 'uptimeSeconds' {
  if ($system.LastBootUpTime) {
    $boot = $system.LastBootUpTime
    if ($boot -isnot [datetime]) { $boot = [Management.ManagementDateTimeConverter]::ToDateTime($boot) }
    [long]((Get-Date) - $boot).TotalSeconds
  } elseif ([Environment]::TickCount64 -gt 0) { [long]([Environment]::TickCount64 / 1000) }
}
Read-ProbeField 'timezone' { [TimeZoneInfo]::Local.Id }
Read-ProbeField 'shell' { (Get-Process -Id $PID).Path }
Read-ProbeField 'ips' {
  $addresses = [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() |
    Where-Object { $_.OperationalStatus -eq 'Up' -and $_.NetworkInterfaceType -ne 'Loopback' } |
    ForEach-Object { $_.GetIPProperties().UnicastAddresses } |
    ForEach-Object { $_.Address.IPAddressToString } | Sort-Object -Unique
  $addresses -join ','
}
`.trim();

export function windowsProbeScript(): string {
  return POWERSHELL_SCRIPT;
}

/** Wraps a PowerShell script so it can be passed without any quoting games. */
export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

const STRING_FIELDS = new Set([
  'hostname',
  'fqdn',
  'os',
  'osVersion',
  'kernel',
  'arch',
  'user',
  'shell',
  'timezone',
]);

/** Parses `key=value` lines into `OsInfo`. Unknown keys are dropped. */
export function parseProbeOutput(text: string): OsInfo {
  const info: OsInfo = {};
  let memoryKb: number | undefined;

  // ConPTY may colour every field and clear the rest of each row. Those bytes
  // describe the display, never the value (especially CPU/memory numbers).
  const plain = stripVTControlCharacters(text.replace(/\x1b\[(?:\d+;)?1[Hf]/g, '\n'));
  for (const rawLine of plain.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const index = line.indexOf('=');
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    if (!value) continue;

    if (key.startsWith('unavailable.')) {
      const field = (key.slice(12) === 'memoryKb' ? 'memoryMb' : key.slice(12)) as OsInfoField;
      if (OS_INFO_FIELDS.includes(field) && ['unavailable', 'permission-denied', 'external-terminal', 'no-address'].includes(value)) {
        (info.unavailable ??= {})[field] = value as OsInfoUnavailable;
      }
      continue;
    }
    if (key === 'ips') {
      info.ips = [...new Set(value
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0 && !/^127\./.test(item) && item !== '::1'))];
      continue;
    }
    if (key === 'memoryKb') {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed > 0) memoryKb = parsed;
      continue;
    }
    if (key === 'uptimeSeconds' || key === 'cpuCount') {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed >= 0 && (key !== 'cpuCount' || Number.isInteger(parsed) && parsed > 0)) {
        (info as Record<string, unknown>)[key] = Math.floor(parsed);
      }
      continue;
    }
    if (STRING_FIELDS.has(key) && !(key in info)) {
      (info as Record<string, unknown>)[key] = value;
    }
  }

  if (memoryKb) info.memoryMb = Math.round(memoryKb / 1024);
  info.probedAt = Date.now();
  return withAvailability(info);
}

export function probeLooksValid(info: OsInfo): boolean {
  return Boolean(info.hostname || info.os || info.kernel);
}
