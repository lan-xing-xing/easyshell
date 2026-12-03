import { afterEach, describe, expect, it, vi } from 'vitest';
import * as os from 'node:os';
import { lookupService } from 'node:dns/promises';
import { probeLocalWindowsInfo, readLocalWindowsInfo } from '../../src/main/metadata/local-windows';

vi.mock('node:dns/promises', () => ({ lookupService: vi.fn().mockRejectedValue(new Error('no DNS')) }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, userInfo: vi.fn(actual.userInfo), networkInterfaces: vi.fn(actual.networkInterfaces), hostname: vi.fn(actual.hostname) };
});
afterEach(() => { vi.clearAllMocks(); });

describe('native Windows host facts', () => {
  it.each(['powershell.exe', 'pwsh', 'pwsh.exe', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'cmd.exe'])(
    'gets host data for %s without depending on CIM or the helper shell', async (command) => {
      const info = await probeLocalWindowsInfo(command);
      expect(info.hostname).toBe(os.hostname());
      expect(info.user).toBe(os.userInfo().username);
      expect(info.os).toBe(os.version());
      expect(info.osVersion).toBe(os.release());
      expect(info.arch).toBe(os.machine());
      expect(info.cpuCount).toBeGreaterThan(0);
      expect(info.memoryMb).toBeGreaterThan(0);
      expect(info.uptimeSeconds).toBeGreaterThanOrEqual(0);
      expect(info.shell).toBe(command);
      expect(info.unavailable?.shell).toBeUndefined();
      expect(info.timezone).toBeTruthy();
    },
  );

  it('explains that Windows Terminal manages the actual shell externally', () => {
    const info = readLocalWindowsInfo('C:\\WindowsApps\\wt.exe');
    expect(info.shell).toBeUndefined();
    expect(info.unavailable?.shell).toBe('external-terminal');
    expect(info.hostname).toBeTruthy();
  });

  it('preserves the other fields when an OS API denies permission', () => {
    vi.mocked(os.userInfo).mockImplementationOnce(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
    const info = readLocalWindowsInfo('cmd.exe');
    expect(info.user).toBeUndefined();
    expect(info.unavailable?.user).toBe('permission-denied');
    expect(info.os).toBeTruthy();
    expect(info.memoryMb).toBeGreaterThan(0);
  });

  it('distinguishes an offline host from a failed network query', () => {
    vi.mocked(os.networkInterfaces).mockReturnValueOnce({});
    expect(readLocalWindowsInfo('cmd.exe').unavailable?.ips).toBe('no-address');
  });

  it('adds a fully qualified name when reverse DNS provides one', async () => {
    vi.mocked(os.hostname).mockReturnValueOnce('workstation');
    vi.mocked(os.networkInterfaces).mockReturnValueOnce({ ethernet: [{ address: '192.0.2.5', internal: false } as never] });
    vi.mocked(lookupService).mockResolvedValueOnce({ hostname: 'workstation.example.test', service: '0' });
    const info = await probeLocalWindowsInfo('cmd.exe');
    expect(info.fqdn).toBe('workstation.example.test');
    expect(info.unavailable?.fqdn).toBeUndefined();
  });
});
