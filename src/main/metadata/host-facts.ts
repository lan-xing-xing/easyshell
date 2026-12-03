import { recordHostFacts } from '../../shared/profiles';
import type { SessionMetadata, SshProfile } from '../../shared/types';
import { readHostPlatform } from './platform';

/** Records only the initial SSH host, using the address the connection dialed. */
export function recordInitialHostFacts(
  profiles: readonly SshProfile[],
  metadata: SessionMetadata,
  at: number,
): SshProfile[] | null {
  const { endpoint } = metadata;
  if (endpoint.kind !== 'ssh' || endpoint.chain.length !== 1) return null;
  const initial = endpoint.chain[0];
  if (initial?.access?.method !== 'ssh' || !initial.identity) return null;
  // The endpoint and metadata.os follow the current shell. Even the first
  // hop's display address can become an internal IP learned from a probe.
  const facts = readHostPlatform(initial.identity);
  return facts ? recordHostFacts(profiles, initial.access, facts, at) : null;
}
