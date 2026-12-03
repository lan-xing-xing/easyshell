import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { encodePowerShellCommand, parseProbeOutput, windowsProbeScript } from '../../src/main/metadata/probe';

const execute = promisify(execFile);
const shells = process.platform === 'win32'
  ? ['powershell.exe', 'pwsh.exe'].filter((shell) => spawnSync('where.exe', [shell], { windowsHide: true }).status === 0)
  : [];

describe('PowerShell system probe compatibility', () => {
  it.skipIf(shells.length === 0).each(shells)('returns partial data in %s when CIM and WMI are unavailable', async (shell) => {
    const script = `
function Get-CimInstance { throw [UnauthorizedAccessException]::new('denied') }
function Get-WmiObject { throw [UnauthorizedAccessException]::new('denied') }
${windowsProbeScript()}
`;
    const { stdout, stderr } = await execute(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(script)], {
      encoding: 'utf8', windowsHide: true, timeout: 20000,
    });
    const info = parseProbeOutput(stdout);
    expect(stderr).toBe('');
    expect(info.hostname).toBeTruthy();
    expect(info.user).toBeTruthy();
    expect(info.os).toContain('Windows');
    expect(info.osVersion).toBeTruthy();
    expect(info.cpuCount).toBeGreaterThan(0);
    expect(info.arch).toBeTruthy();
    expect(info.timezone).toBeTruthy();
    expect(info.shell).toMatch(/(?:pwsh|powershell)\.exe$/i);
    expect(info.memoryMb || info.unavailable?.memoryMb).toBeTruthy();
    expect(info.uptimeSeconds || info.unavailable?.uptimeSeconds).toBeTruthy();
  }, 25000);
});
