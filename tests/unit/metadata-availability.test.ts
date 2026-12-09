import { describe, expect, it } from 'vitest';
import { accessNotApplicable, distributionNotApplicable, missingMetadataKey, probeReasonText } from '../../src/renderer/src/lib/metadata';
import { splitUptime } from '../../src/renderer/src/lib/format';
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

  it('splits uptime into days and a clock, and preserves zero', () => {
    expect(splitUptime(0)).toEqual({ days: 0, clock: '00:00:00' });
    expect(splitUptime(90061)).toEqual({ days: 1, clock: '01:01:01' });
    expect(splitUptime(-1)).toBeNull();
    expect(splitUptime()).toBeNull();
  });

  it('translates a reason we produced and leaves the machine’s own words alone', () => {
    const t = (key: string) => (key === 'sessionInfo.reason.shellNotProbed' ? 'Shell not probed' : key);
    expect(probeReasonText('sessionInfo.reason.shellNotProbed', t)).toBe('Shell not probed');
    expect(probeReasonText('/bin/sh: command not found', t)).toBe('/bin/sh: command not found');
    expect(probeReasonText(undefined, t)).toBeUndefined();
  });
});
