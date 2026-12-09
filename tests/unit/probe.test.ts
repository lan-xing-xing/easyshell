import { describe, expect, it } from 'vitest';
import { parseProbeOutput, probeLooksValid } from '../../src/main/metadata/probe';

const POSIX_OUTPUT = [
  'hostname=dev-box',
  'fqdn=dev-box.internal',
  'user=alice',
  'os=Ubuntu 24.04.1 LTS',
  'osVersion=24.04',
  'kernel=Linux 6.8.0-45-generic',
  'arch=x86_64',
  'shell=/bin/bash',
  'uptimeSeconds=123456',
  'cpuCount=8',
  'memoryKb=16318156',
  'timezone=Asia/Shanghai',
  'ips=198.18.0.5,198.18.1.5,',
].join('\n');

describe('parseProbeOutput', () => {
  it('maps every documented key', () => {
    const info = parseProbeOutput(POSIX_OUTPUT);
    expect(info).toMatchObject({
      hostname: 'dev-box',
      fqdn: 'dev-box.internal',
      user: 'alice',
      os: 'Ubuntu 24.04.1 LTS',
      osVersion: '24.04',
      kernel: 'Linux 6.8.0-45-generic',
      arch: 'x86_64',
      shell: '/bin/bash',
      uptimeSeconds: 123456,
      cpuCount: 8,
      timezone: 'Asia/Shanghai',
      memoryMb: 15936,
    });
    expect(info.ips).toEqual(['198.18.0.5', '198.18.1.5']);
    expect(typeof info.probedAt).toBe('number');
  });

  it('survives CRLF output and stray lines', () => {
    const info = parseProbeOutput('garbage\r\nhostname=win-box\r\n\r\nuser=alice\r\n');
    expect(info.hostname).toBe('win-box');
    expect(info.user).toBe('alice');
  });

  it('reads ConPTY colours, erase-line and row-positioning sequences as display controls', () => {
    const info = parseProbeOutput('\x1b[38;5;9mhostname=first\r\x1b[m\n\x1b[38;5;9muser=root\r\x1b[m\n' +
      '\x1b[38;5;9mcpuCount=4\x1b[K\r\n\x1b[22;1HmemoryKb=2097152\x1b[K\r\n');
    expect(info).toMatchObject({ hostname: 'first', user: 'root', cpuCount: 4, memoryMb: 2048 });
  });

  it('ignores unusable numbers', () => {
    const info = parseProbeOutput('hostname=h\ncpuCount=many\nuptimeSeconds=');
    expect(info.cpuCount).toBeUndefined();
    expect(info.uptimeSeconds).toBeUndefined();
  });

  it('reports validity', () => {
    expect(probeLooksValid(parseProbeOutput('hostname=h'))).toBe(true);
    expect(probeLooksValid(parseProbeOutput('nothing here'))).toBe(false);
  });

  it('distinguishes missing, denied and available fields without fabricating zeros', () => {
    const info = parseProbeOutput('hostname=win-box\nmemoryKb=\ncpuCount=0\nuptimeSeconds=-1\nunavailable.memoryMb=permission-denied');
    expect(info.cpuCount).toBeUndefined();
    expect(info.memoryMb).toBeUndefined();
    expect(info.uptimeSeconds).toBeUndefined();
    expect(info.unavailable).toMatchObject({ cpuCount: 'unavailable', memoryMb: 'permission-denied', uptimeSeconds: 'unavailable' });
    expect(info.unavailable?.hostname).toBeUndefined();
    expect(parseProbeOutput('unavailable.memoryMb=permission-denied\nmemoryKb=1048576').unavailable?.memoryMb).toBeUndefined();
  });

  it('keeps IPv6 and removes duplicate and loopback addresses', () => {
    expect(parseProbeOutput('ips=127.0.0.2,::1,10.0.0.5,10.0.0.5,2001:db8::5').ips).toEqual(['10.0.0.5', '2001:db8::5']);
  });
});
