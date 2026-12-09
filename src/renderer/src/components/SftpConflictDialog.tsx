import { useRef } from 'react';
import { keepBothName } from '@shared/file-names';
import type { SftpConflictDecision, SftpConflictRequest } from '@shared/types';
import { useT } from '../i18n';
import { formatDateTime } from '../lib/format';
import { IconAlert } from './Icons';
import { Modal } from './Overlay';

/** How many names fit before the list becomes a wall; the rest are counted. */
const SHOWN = 5;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit] ?? 'KB'}`;
}

/**
 * The question a batch upload asks before it writes anything.
 *
 * One dialog for the whole batch, because a folder upload can collide in a
 * dozen directories and a dozen dialogs is not a confirmation — it is a reflex
 * the user learns to click through. The destructive answer is the only danger
 * button; "skip" is what Enter does, so a stray keypress never overwrites.
 */
export function SftpConflictDialog({
  conflict,
  onResolve,
}: {
  conflict: SftpConflictRequest | null;
  onResolve: (decision: SftpConflictDecision) => void;
}) {
  const t = useT();
  // Keep the last question while the dialog fades out, so the list does not
  // blank under the closing animation.
  const shown = useRef<SftpConflictRequest | null>(null);
  if (conflict) shown.current = conflict;
  const current = conflict ?? shown.current;
  if (!current) return null;

  const items = current.items.slice(0, SHOWN);
  const rest = current.items.length - items.length;
  const first = current.items[0]?.name;
  // The example is what the button would actually produce: the newcomer keeps
  // its name only when it is free, so the set has to contain the clash itself.
  const example = first ? keepBothName(first, new Set([first])) : '';

  return (
    <Modal
      open={conflict !== null}
      onClose={() => onResolve('cancel')}
      labelledBy="sftp-conflict-title"
      className="modal-conflict"
      testId="sftp-conflict"
    >
      <header className="modal-header">
        <h2 className="modal-title" id="sftp-conflict-title">
          {t('sftp.conflict.title')}
        </h2>
      </header>

      <div className="modal-body">
        <p className="modal-note conflict-target">{current.targetDir}</p>

        <ul className="conflict-list">
          {items.map((item) => (
            <li key={item.path} className="conflict-item">
              <IconAlert size={13} />
              <span className="conflict-name" title={item.path}>
                {item.name}
              </span>
              <span className="conflict-meta">
                {t('sftp.conflict.sizes', {
                  local: formatBytes(item.localSize),
                  remote: formatBytes(item.remoteSize),
                })}
              </span>
              {item.remoteModifiedAt ? (
                <span className="conflict-meta">{formatDateTime(item.remoteModifiedAt)}</span>
              ) : null}
            </li>
          ))}
        </ul>

        {rest > 0 ? <p className="modal-note">{t('sftp.conflict.more', { count: rest })}</p> : null}

        <p className="modal-note">
          {t('sftp.conflict.keepBothHint', { name: example })}
        </p>
      </div>

      <footer className="modal-footer">
        <button type="button" className="button" onClick={() => onResolve('cancel')}>
          {t('sftp.conflict.cancel')}
        </button>
        <button type="button" className="button" data-autofocus onClick={() => onResolve('skip')}>
          {t('sftp.conflict.skip')}
        </button>
        <button type="button" className="button" onClick={() => onResolve('keep-both')}>
          {t('sftp.conflict.keepBoth')}
        </button>
        <button
          type="button"
          className="button button-danger"
          onClick={() => onResolve('overwrite')}
        >
          {t('sftp.conflict.overwrite')}
        </button>
      </footer>
    </Modal>
  );
}
