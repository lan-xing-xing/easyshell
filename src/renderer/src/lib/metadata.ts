import type { OsInfo, OsInfoField, SessionInfo } from '@shared/types';

/** The renderer's translator, taken by shape: this module stays jsx-free. */
type Translate = (key: string, params?: Record<string, string | number>) => string;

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

/**
 * A probe failure is either ours (stored as a catalog key) or text from the
 * machine itself - a shell's stderr, a native API error. Ours is translated;
 * theirs is shown as it came, because it is not ours to rewrite.
 */
export function probeReasonText(reason: string | undefined, t: Translate): string | undefined {
  if (!reason) return undefined;
  if (!reason.startsWith('sessionInfo.reason.')) return reason;
  const text = t(reason);
  return text === reason ? reason : text;
}
