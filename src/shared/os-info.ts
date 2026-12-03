import type { OsInfo, OsInfoField } from './types';

export const OS_INFO_FIELDS: readonly OsInfoField[] = [
  'hostname', 'fqdn', 'os', 'osVersion', 'kernel', 'arch', 'user', 'shell',
  'uptimeSeconds', 'ips', 'cpuCount', 'memoryMb', 'timezone',
];

/** Every absent field in a completed probe has an explicit availability reason. */
export function withAvailability(info: OsInfo): OsInfo {
  const unavailable = { ...info.unavailable };
  for (const field of OS_INFO_FIELDS) {
    const value = info[field];
    if (value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) {
      unavailable[field] ??= 'unavailable';
    } else {
      delete unavailable[field];
    }
  }
  return { ...info, unavailable };
}
