import type { OsInfo, OsInfoField, SessionInfo } from '@shared/types';

/** Availability messages stay separate from values so copied metadata remains usable. */
export function missingMetadataKey(
  info: OsInfo | undefined,
  field: OsInfoField,
  probing = false,
): string {
  if (probing) return 'sessionInfo.missing.pending';
  const reason = info?.unavailable?.[field];
  if (reason) return `sessionInfo.missing.${reason}`;
  if (info?.probedAt || info?.probeError) return 'sessionInfo.missing.unavailable';
  return 'sessionInfo.missing.not-probed';
}

export function distributionNotApplicable(info: OsInfo): boolean {
  return /windows|darwin|mac ?os|freebsd|openbsd|netbsd|sunos|solaris/i.test(`${info.os ?? ''} ${info.kernel ?? ''}`);
}

export function accessNotApplicable(session: SessionInfo): boolean {
  const current = session.metadata.endpoint.chain.at(-1);
  const method = current?.access?.method ?? (session.metadata.endpoint.chain.length <= 1 ? session.kind : 'unknown');
  return ['local', 'wsl', 'su', 'sudo'].includes(method);
}
