/**
 * The question-and-answer half of an overwrite confirmation.
 *
 * The main process cannot draw a dialog, so a conflict is a request with an id
 * that the renderer answers, exactly like the credential prompt in a terminal.
 * Nobody answering has to resolve too: a panel that closed while the question
 * was open must not leave an upload hanging, and it must not fall back to
 * overwriting either — cancelling is the only answer that cannot destroy a file.
 */

import type { SftpConflictDecision, SftpConflictRequest, SftpEvent } from '../../shared/types';

/** How long a question may hold a batch before it is treated as unanswered. */
const ANSWER_TIMEOUT_MS = 60_000;

interface Pending {
  sessionId: string;
  resolve: (decision: SftpConflictDecision) => void;
  timer: NodeJS.Timeout;
}

export class SftpConflictDesk {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly emit: (event: SftpEvent) => void) {}

  /** Asks the renderer; resolves with `cancel` if nothing answers. */
  ask(request: SftpConflictRequest): Promise<SftpConflictDecision> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settle(request.requestId, 'cancel'), ANSWER_TIMEOUT_MS);
      this.pending.set(request.requestId, { sessionId: request.sessionId, resolve, timer });
      this.emit({ type: 'sftp-conflict', conflict: request });
    });
  }

  /** The dialog's answer. Unknown ids are ignored: the batch already moved on. */
  resolve(requestId: string, decision: SftpConflictDecision): void {
    this.settle(requestId, decision);
  }

  /** The tab is gone; every question it opened is answered with "cancel". */
  cancelSession(sessionId: string): void {
    for (const [requestId, entry] of this.pending) {
      if (entry.sessionId !== sessionId) continue;
      this.settle(requestId, 'cancel');
    }
  }

  dispose(): void {
    for (const requestId of [...this.pending.keys()]) this.settle(requestId, 'cancel');
  }

  private settle(requestId: string, decision: SftpConflictDecision): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(decision);
  }
}
