import * as os from 'node:os';
import { lookupService } from 'node:dns/promises';
import { win32 } from 'node:path';
import { withAvailability } from '../../shared/os-info';
import type { OsInfo, OsInfoField } from '../../shared/types';

/** Windows host facts do not depend on PowerShell, CIM/WMI or a working DNS server. */
export function readLocalWindowsInfo(command: string): OsInfo {
  const info: OsInfo = { probedAt: Date.now(), unavailable: {} };
  const read = <K extends OsInfoField>(field: K, get: () => OsInfo[K]) => {
    try {
      info[field] = get();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      info.unavailable![field] = code === 'EACCES' || code === 'EPERM' ? 'permission-denied' : 'unavailable';
    }
  };
  read('hostname', () => os.hostname());
  read('user', () => os.userInfo().username);
  read('os', () => os.version());
  read('osVersion', () => os.release());
  read('kernel', () => `${os.type()} ${os.release()}`);
  read('arch', () => os.machine());
  read('cpuCount', () => os.cpus().length || undefined);
  read('memoryMb', () => Math.round(os.totalmem() / 1024 / 1024));
  read('uptimeSeconds', () => Math.floor(os.uptime()));
  read('timezone', () => Intl.DateTimeFormat().resolvedOptions().timeZone);
  read('ips', () => [...new Set(Object.values(os.networkInterfaces()).flatMap((items) =>
    (items ?? []).filter((item) => !item.internal).map((item) => item.address),
  ))]);
  if (info.ips?.length === 0) info.unavailable!.ips = 'no-address';
  // A hostname without a DNS suffix is not a fully qualified name.
  if (info.hostname?.includes('.')) info.fqdn = info.hostname;
  if (/^(?:wt|windowsterminal)(?:\.exe)?$/i.test(win32.basename(command))) {
    info.unavailable!.shell = 'external-terminal';
  } else {
    // This is the session's configured executable, not the helper used to probe.
    info.shell = command;
  }
  return withAvailability(info);
}

/** Reverse DNS is optional and bounded; a broken resolver must not hide host facts. */
export async function probeLocalWindowsInfo(command: string): Promise<OsInfo> {
  const info = readLocalWindowsInfo(command);
  const address = info.ips?.find((ip) => !ip.includes(':')) ?? info.ips?.[0];
  if (!info.fqdn && address) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const answer = await Promise.race([
        lookupService(address, 0).catch(() => null),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 750); }),
      ]);
      if (answer?.hostname.includes('.') && answer.hostname !== address) info.fqdn = answer.hostname;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return withAvailability(info);
}
