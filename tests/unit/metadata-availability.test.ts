import { describe, expect, it } from 'vitest';
import { accessNotApplicable, distributionNotApplicable, missingMetadataKey } from '../../src/renderer/src/lib/metadata';
import { formatUptime } from '../../src/renderer/src/lib/format';
import type { SessionInfo } from '../../src/shared/types';

describe('metadata availability messages', () => {
  it('distinguishes pending, unprobed, unsupported and denied fields', () => {
    expect(missingMetadataKey({}, 'memoryMb', true)).toBe('sessionInfo.missing.pending');
    expect(missingMetadataKey({}, 'memoryMb')).toBe('sessionInfo.missing.not-probed');
    expect(missingMetadataKey({ probedAt: 100 }, 'memoryMb')).toBe('sessionInfo.missing.unavailable');
    expect(missingMetadataKey({ probeError: 'failed' }, 'memoryMb')).toBe('sessionInfo.missing.unavailable');
    expect(missingMetadataKey({ unavailable: { memoryMb: 'permission-denied' } }, 'memoryMb')).toBe('sessionInfo.missing.permission-denied');
  });

  it('does not describe Windows as a Linux distribution', () => {
    expect(distributionNotApplicable({ os: 'Windows 11 Pro' })).toBe(true);
    expect(distributionNotApplicable({ os: 'Ubuntu 24.04' })).toBe(false);
  });

  it('uses the active hop when deciding whether connection fields apply', () => {
    const session = { kind: 'local', metadata: { endpoint: { chain: [{ access: { method: 'local' } }] } } } as SessionInfo;
    expect(accessNotApplicable(session)).toBe(true);
    session.metadata.endpoint.chain.push({ access: { method: 'ssh' } } as never);
    expect(accessNotApplicable(session)).toBe(false);
  });

  it('formats uptime as a duration and preserves zero', () => {
    expect(formatUptime(0)).toBe('00:00:00');
    expect(formatUptime(90061)).toBe('1d 01:01:01');
    expect(formatUptime(-1)).toBeNull();
    expect(formatUptime()).toBeNull();
  });
});
